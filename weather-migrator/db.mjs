import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_VERCEL = Boolean(process.env.VERCEL)

export const DB_PATH = IS_VERCEL
  ? '/tmp/weather_manipay.sqlite'
  : join(__dirname, 'data', 'weather_manipay.sqlite')

export const SCHEMA_PATH = join(__dirname, 'migrations', '0001_init.sql')

export function openDb() {
  mkdirSync(dirname(DB_PATH), { recursive: true })
  const db = new DatabaseSync(DB_PATH)
  const schemaSql = readFileSync(SCHEMA_PATH, 'utf8')
  db.exec(schemaSql)
  return db
}

export function loadLocalEnv() {
  for (const envPath of [join(__dirname, '.env'), join(__dirname, '..', '.env')]) {
    if (!existsSync(envPath)) continue
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
  }
}
