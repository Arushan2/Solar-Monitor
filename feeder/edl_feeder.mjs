#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const envFile = join(process.cwd(), '.env')
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
  }
}

const EDL_ACCT_NO = process.env.EDL_ACCT_NO || '1601237006'
const EDL_COOKIE = process.env.EDL_COOKIE || ''
const TARGET_URL = (process.env.SOLAR_MONITOR_URL || 'https://solar-monitor-flax.vercel.app').replace(/\/+$/, '')
const CRON_SECRET = process.env.CRON_SECRET || process.env.MIGRATOR_SECRET || ''

async function runOnce() {
  if (!EDL_COOKIE) {
    console.error('[edl_feeder] Set EDL_COOKIE in .env to push outages from local browser cookies.')
    process.exit(1)
  }
  const now = new Date()
  const from = new Date(now.getTime() - 2 * 86_400_000).toISOString().slice(0, 10)
  const to = new Date(now.getTime() + 14 * 86_400_000).toISOString().slice(0, 10)
  const calUrl = `https://edlcare.edl.lk/api/outages/calendar?acctNo=${encodeURIComponent(EDL_ACCT_NO)}&from=${from}&to=${to}`
  const res = await fetch(calUrl, {
    headers: { Accept: 'application/json', Cookie: EDL_COOKIE },
  })
  if (!res.ok) {
    console.error(`[edl_feeder] EDL calendar fetch failed (${res.status})`)
    process.exit(1)
  }
  const data = await res.json()
  const interruptions = data?.interruptions || []
  const headers = { 'Content-Type': 'application/json' }
  if (CRON_SECRET) {
    headers['x-cron-secret'] = CRON_SECRET
    headers.Authorization = `Bearer ${CRON_SECRET}`
  }
  const syncRes = await fetch(`${TARGET_URL}/api/edl/sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ interruptions }),
  })
  const out = await syncRes.json().catch(() => ({}))
  console.log('[edl_feeder] Synced:', JSON.stringify(out))
}

runOnce().catch((err) => {
  console.error('[edl_feeder]', err.message)
  process.exit(1)
})
