import { createServer } from 'node:http'
import { loadLocalEnv, openDb } from './db.mjs'
import { buildD1Sql, pushToCloudflareD1 } from './export_d1.mjs'
import { fetchAndStoreRange, getFinishedDayDetailedWeather } from './fetch_weather.mjs'

loadLocalEnv()
const IS_VERCEL = Boolean(process.env.VERCEL)
const port = Number(process.env.WEATHER_MIGRATOR_PORT || process.env.PORT || 8790)

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body, null, 2))
}

export default async function handler(req, res) {
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    const rawPath = url.searchParams.get('__path')
    const pathname = rawPath ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : url.pathname

    if (pathname === '/' && req.method === 'GET') {
      const db = openDb()
      const daily = db.prepare('SELECT COUNT(*) AS c FROM weather_daily').get().c
      const hourly = db.prepare('SELECT COUNT(*) AS c FROM weather_hourly').get().c
      const openmeteo = db.prepare('SELECT COUNT(*) AS c FROM weather_openmeteo_hourly').get().c
      return json(res, 200, {
        service: 'Manipay Weather History SQLite & Cloudflare D1 Migrator',
        dailyCount: daily,
        hourlyCount: hourly,
        openmeteoCount: openmeteo,
        endpoints: [
          'GET /api/fetch?from=2026-11-23',
          'GET /api/finished-day?startHour=12&endHour=23',
          'GET /api/weather?date=2026-11-23',
          'GET /api/export-d1',
          'POST /api/migrate-d1',
        ],
      })
    }

    if (pathname === '/api/finished-day' && req.method === 'GET') {
      const secret = process.env.MIGRATOR_SECRET || ''
      if (secret) {
        const provided = req.headers['x-cron-secret'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
        if (provided !== secret) return json(res, 401, { message: 'Unauthorized' })
      }
      const date = url.searchParams.get('date') || undefined
      const startHour = Number(url.searchParams.get('startHour') ?? 12)
      const endHour = Number(url.searchParams.get('endHour') ?? 23)
      const data = await getFinishedDayDetailedWeather({ date, startHour, endHour })
      return json(res, 200, data)
    }

    if (pathname === '/api/fetch' && req.method === 'GET') {
      const from = url.searchParams.get('from') || '2026-11-23'
      const to = url.searchParams.get('to') || undefined
      const result = await fetchAndStoreRange(from, to)
      return json(res, 200, result)
    }

    if (pathname === '/api/weather' && req.method === 'GET') {
      const db = openDb()
      const date = url.searchParams.get('date')
      if (date) {
        const daily = db.prepare('SELECT * FROM weather_daily WHERE date = ?').get(date) || null
        const hourly = db.prepare('SELECT * FROM weather_hourly WHERE date = ? ORDER BY hour').all(date)
        const openmeteo = db.prepare('SELECT * FROM weather_openmeteo_hourly WHERE date = ? ORDER BY hour').all(date)
        return json(res, 200, { date, daily, hourly, openmeteo })
      }
      const daily = db.prepare('SELECT date, maxtemp_c, mintemp_c, avgtemp_c, totalprecip_mm, avghumidity, condition_text, sunrise, sunset FROM weather_daily ORDER BY date DESC').all()
      return json(res, 200, { daily })
    }

    if (pathname === '/api/export-d1' && req.method === 'GET') {
      const { sql } = buildD1Sql({ includeSchema: true })
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(sql)
      return
    }

    if (pathname === '/api/migrate-d1' && req.method === 'POST') {
      const result = await pushToCloudflareD1()
      return json(res, 200, result)
    }

    json(res, 404, { message: 'Not found' })
  } catch (err) {
    json(res, 500, { message: err instanceof Error ? err.message : 'Migrator error' })
  }
}

if (!IS_VERCEL) {
  createServer(handler).listen(port, '127.0.0.1', () => {
    console.log(`Weather Migrator running at http://localhost:${port}`)
  })
}
