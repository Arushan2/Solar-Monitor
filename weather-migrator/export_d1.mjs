import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCHEMA_PATH, loadLocalEnv, openDb } from './db.mjs'

loadLocalEnv()
const __dirname = dirname(fileURLToPath(import.meta.url))
export const DUMP_PATH = join(__dirname, 'migrations', '0002_data_dump.sql')

function sqlVal(v) {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL'
  return `'${String(v).replace(/'/g, "''")}'`
}

export function buildD1Sql({ includeSchema = true } = {}) {
  const db = openDb()
  const lines = []
  if (includeSchema) lines.push(readFileSync(SCHEMA_PATH, 'utf8').trim())

  const dailyRows = db.prepare('SELECT * FROM weather_daily ORDER BY date').all()
  for (const row of dailyRows) {
    const cols = Object.keys(row)
    const vals = cols.map((c) => sqlVal(row[c]))
    lines.push(`INSERT OR REPLACE INTO weather_daily (${cols.join(', ')}) VALUES (${vals.join(', ')});`)
  }

  const hourlyRows = db.prepare('SELECT * FROM weather_hourly ORDER BY date_hour').all()
  for (const row of hourlyRows) {
    const cols = Object.keys(row)
    const vals = cols.map((c) => sqlVal(row[c]))
    lines.push(`INSERT OR REPLACE INTO weather_hourly (${cols.join(', ')}) VALUES (${vals.join(', ')});`)
  }

  const omRows = db.prepare('SELECT * FROM weather_openmeteo_hourly ORDER BY date_hour').all()
  for (const row of omRows) {
    const cols = Object.keys(row)
    const vals = cols.map((c) => sqlVal(row[c]))
    lines.push(`INSERT OR REPLACE INTO weather_openmeteo_hourly (${cols.join(', ')}) VALUES (${vals.join(', ')});`)
  }

  return {
    sql: lines.join('\n'),
    dailyCount: dailyRows.length,
    hourlyCount: hourlyRows.length,
    openmeteoCount: omRows.length,
  }
}

export async function pushToCloudflareD1() {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || ''
  const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID || ''
  const apiToken = process.env.CLOUDFLARE_API_TOKEN || ''
  if (!accountId || !databaseId || !apiToken) {
    throw new Error('Set CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID, and CLOUDFLARE_API_TOKEN to push to D1.')
  }

  const { sql, dailyCount, hourlyCount } = buildD1Sql({ includeSchema: true })
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql }),
    },
  )
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data?.success) {
    throw new Error(data?.errors?.[0]?.message || `Cloudflare D1 API error (${res.status})`)
  }
  return { ok: true, dailyCount, hourlyCount, result: data.result }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { sql, dailyCount, hourlyCount, openmeteoCount } = buildD1Sql({ includeSchema: true })
  if (!process.env.VERCEL) writeFileSync(DUMP_PATH, sql, 'utf8')
  console.log(`Exported ${dailyCount} daily + ${hourlyCount} weatherapi hourly + ${openmeteoCount} openmeteo hourly rows to ${DUMP_PATH}`)
  if (process.argv.includes('--push')) {
    const res = await pushToCloudflareD1()
    console.log('Pushed to Cloudflare D1:', JSON.stringify(res))
  }
}
