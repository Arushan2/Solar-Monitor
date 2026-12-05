async function syncFinishedDayToD1(env, { date = '', startHour = 12, endHour = 23 } = {}) {
  const baseUrl = env.WEATHER_MIGRATOR_URL || 'https://manipay-weather-migrator.vercel.app/api/finished-day'
  const url = new URL(baseUrl)
  url.searchParams.set('startHour', String(startHour))
  url.searchParams.set('endHour', String(endHour))
  if (date) url.searchParams.set('date', date)

  const headers = {}
  if (env.MIGRATOR_SECRET) headers['x-cron-secret'] = env.MIGRATOR_SECRET

  const res = await fetch(url.toString(), { headers })
  if (!res.ok) {
    throw new Error(`weather-migrator returned HTTP ${res.status}`)
  }
  const data = await res.json()
  const stmts = []

  if (data.daily) {
    const d = data.daily
    stmts.push(
      env.DB.prepare(`
        INSERT OR REPLACE INTO weather_daily (
          date, location_name, region, country, lat, lon, timezone_id,
          maxtemp_c, mintemp_c, avgtemp_c, maxwind_kph, totalprecip_mm, totalsnow_cm,
          avgvis_km, avghumidity, daily_will_it_rain, daily_chance_of_rain, uv,
          condition_text, condition_icon, condition_code,
          sunrise, sunset, moonrise, moonset, moon_phase, moon_illumination,
          raw_json, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        d.date, d.location_name, d.region, d.country, d.lat, d.lon, d.timezone_id,
        d.maxtemp_c, d.mintemp_c, d.avgtemp_c, d.maxwind_kph, d.totalprecip_mm, d.totalsnow_cm,
        d.avgvis_km, d.avghumidity, d.daily_will_it_rain, d.daily_chance_of_rain, d.uv,
        d.condition_text, d.condition_icon, d.condition_code,
        d.sunrise, d.sunset, d.moonrise, d.moonset, d.moon_phase, d.moon_illumination,
        d.raw_json, d.fetched_at,
      ),
    )
  }

  for (const h of data.hourly_weatherapi || []) {
    stmts.push(
      env.DB.prepare(`
        INSERT OR REPLACE INTO weather_hourly (
          date_hour, date, hour, time_epoch,
          temp_c, feelslike_c, windchill_c, heatindex_c, dewpoint_c,
          condition_text, condition_icon, condition_code, is_day,
          wind_kph, wind_degree, wind_dir, gust_kph,
          pressure_mb, precip_mm, humidity, cloud, vis_km, uv,
          will_it_rain, chance_of_rain, will_it_snow, chance_of_snow,
          raw_json, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        h.date_hour, h.date, h.hour, h.time_epoch,
        h.temp_c, h.feelslike_c, h.windchill_c, h.heatindex_c, h.dewpoint_c,
        h.condition_text, h.condition_icon, h.condition_code, h.is_day,
        h.wind_kph, h.wind_degree, h.wind_dir, h.gust_kph,
        h.pressure_mb, h.precip_mm, h.humidity, h.cloud, h.vis_km, h.uv,
        h.will_it_rain, h.chance_of_rain, h.will_it_snow, h.chance_of_snow,
        h.raw_json, h.fetched_at,
      ),
    )
  }

  for (const om of data.hourly_openmeteo || []) {
    stmts.push(
      env.DB.prepare(`
        INSERT OR REPLACE INTO weather_openmeteo_hourly (
          date_hour, date, hour, temperature_2m, relative_humidity_2m, dew_point_2m, apparent_temperature,
          precipitation, rain, weather_code, pressure_msl, surface_pressure,
          cloud_cover, cloud_cover_low, cloud_cover_mid, cloud_cover_high,
          wind_speed_10m, wind_direction_10m, wind_gusts_10m,
          shortwave_radiation, direct_radiation, diffuse_radiation, direct_normal_irradiance,
          terrestrial_radiation, sunshine_duration, is_day, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        om.date_hour, om.date, om.hour, om.temperature_2m, om.relative_humidity_2m,
        om.dew_point_2m, om.apparent_temperature, om.precipitation, om.rain, om.weather_code,
        om.pressure_msl, om.surface_pressure, om.cloud_cover, om.cloud_cover_low,
        om.cloud_cover_mid, om.cloud_cover_high, om.wind_speed_10m, om.wind_direction_10m,
        om.wind_gusts_10m, om.shortwave_radiation, om.direct_radiation, om.diffuse_radiation,
        om.direct_normal_irradiance, om.terrestrial_radiation, om.sunshine_duration,
        om.is_day, om.fetched_at,
      ),
    )
  }

  if (stmts.length) await env.DB.batch(stmts)
  const summary = {
    ok: true,
    date: data.date,
    hour_window: data.hour_window,
    daily_count: data.weather_daily ? 1 : 0,
    weather_hourly_count: (data.weather_hourly || []).length,
    openmeteo_hourly_count: (data.weather_openmeteo_hourly || []).length,
    window_12_to_23_count: (data.window_12_to_23 || []).length,
    d1_statements_executed: stmts.length,
  }

  if (env.SOLAR_MONITOR_NOTIFY_URL) {
    const notifyHeaders = { 'Content-Type': 'application/json' }
    if (env.MIGRATOR_SECRET) {
      notifyHeaders['x-cron-secret'] = env.MIGRATOR_SECRET
      notifyHeaders.Authorization = `Bearer ${env.MIGRATOR_SECRET}`
    }
    const msg = [
      `*Weather Auto Migration Complete*`,
      `Date: ${summary.date} (${summary.hour_window || '12:00–23:00'})`,
      `• Daily rows synced: ${summary.daily_count}`,
      `• WeatherAPI hourly rows: ${summary.weather_hourly_count}`,
      `• Open-Meteo hourly rows: ${summary.openmeteo_hourly_count}`,
      `• Total D1 writes: ${summary.d1_statements_executed}`,
    ].join('\n')
    await fetch(env.SOLAR_MONITOR_NOTIFY_URL, {
      method: 'POST',
      headers: notifyHeaders,
      body: JSON.stringify({ message: msg }),
    }).catch(() => null)
  }

  return summary
}

function isAuthorized(request, env) {
  const secret = env.MIGRATOR_SECRET || ''
  if (!secret) return true
  const provided = request.headers.get('x-cron-secret') || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')
  return provided === secret
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname === '/d1/all' && request.method === 'GET') {
      if (!isAuthorized(request, env)) return Response.json({ error: 'Unauthorized' }, { status: 401 })
      const from = url.searchParams.get('from') || '2026-11-23'
      const [daily, hourly, openmeteo] = await Promise.all([
        env.DB.prepare('SELECT * FROM weather_daily WHERE date >= ? ORDER BY date').bind(from).all(),
        env.DB.prepare('SELECT * FROM weather_hourly WHERE date >= ? ORDER BY date_hour').bind(from).all(),
        env.DB.prepare('SELECT * FROM weather_openmeteo_hourly WHERE date >= ? ORDER BY date_hour').bind(from).all(),
      ])
      return Response.json({
        ok: true,
        from,
        weather_daily: daily.results || [],
        weather_hourly: hourly.results || [],
        weather_openmeteo_hourly: openmeteo.results || [],
      })
    }

    if (url.pathname === '/d1/model') {
      if (!isAuthorized(request, env)) return Response.json({ error: 'Unauthorized' }, { status: 401 })
      if (request.method === 'GET') {
        const name = url.searchParams.get('name') || 'hourly_pv_ensemble'
        const row = await env.DB.prepare('SELECT model_name, state_json, updated_at FROM ml_models WHERE model_name = ?').bind(name).first()
        return Response.json({ ok: true, model: row || null })
      }
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const name = body.model_name || 'hourly_pv_ensemble'
        const stateJson = typeof body.state_json === 'string' ? body.state_json : JSON.stringify(body.state_json || {})
        const now = new Date().toISOString()
        await env.DB.prepare(
          'INSERT OR REPLACE INTO ml_models (model_name, state_json, updated_at) VALUES (?, ?, ?)',
        ).bind(name, stateJson, now).run()
        return Response.json({ ok: true, model_name: name, updated_at: now })
      }
    }

    if (url.pathname === '/d1/predictions') {
      if (!isAuthorized(request, env)) return Response.json({ error: 'Unauthorized' }, { status: 401 })
      if (request.method === 'GET') {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 60)))
        const typeFilter = url.searchParams.get('type') || ''
        const dateFilter = url.searchParams.get('date') || ''
        const clauses = []
        const binds = []
        if (typeFilter) {
          clauses.push('trigger_type = ?')
          binds.push(typeFilter)
        }
        if (dateFilter) {
          clauses.push('sl_date = ?')
          binds.push(dateFilter)
        }
        const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
        const query = env.DB.prepare(`SELECT * FROM pv_predictions ${whereSql} ORDER BY id DESC LIMIT ?`).bind(...binds, limit)
        const rows = await query.all()
        return Response.json({ ok: true, predictions: rows.results || [] })
      }
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const now = body.created_at || new Date().toISOString()
        const todayJson = typeof body.today_hourly_json === 'string'
          ? body.today_hourly_json
          : JSON.stringify(body.today_hourly || [])
        const tomorrowJson = typeof body.tomorrow_hourly_json === 'string'
          ? body.tomorrow_hourly_json
          : JSON.stringify(body.tomorrow_hourly || [])
        const triggerType = body.trigger_type || 'auto_hourly'
        const slDate = body.sl_date || ''
        const slHour = Number(body.sl_hour ?? 0)
        await env.DB.batch([
          env.DB.prepare(
            'DELETE FROM pv_predictions WHERE trigger_type = ? AND sl_date = ? AND sl_hour = ?',
          ).bind(triggerType, slDate, slHour),
          env.DB.prepare(`
            INSERT INTO pv_predictions (
              trigger_type, sl_date, sl_hour, today_date, today_predicted_kwh,
              tomorrow_date, tomorrow_predicted_kwh, calibration_factor,
              accuracy_pct, mae_kw, training_days, hourly_sample_count,
              today_hourly_json, tomorrow_hourly_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            triggerType,
            slDate,
            slHour,
            body.today_date || '',
            body.today_predicted_kwh ?? null,
            body.tomorrow_date || '',
            body.tomorrow_predicted_kwh ?? null,
            body.calibration_factor ?? 1.0,
            body.accuracy_pct ?? null,
            body.mae_kw ?? null,
            body.training_days ?? null,
            body.hourly_sample_count ?? null,
            todayJson,
            tomorrowJson,
            now,
          ),
        ])
        return Response.json({ ok: true, created_at: now })
      }
    }

    if (url.pathname === '/d1/outages') {
      if (!isAuthorized(request, env)) return Response.json({ error: 'Unauthorized' }, { status: 401 })
      if (request.method === 'GET') {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 60)))
        const rows = await env.DB.prepare(
          'SELECT * FROM powercut_alerts ORDER BY start_time DESC LIMIT ?',
        ).bind(limit).all()
        return Response.json({ ok: true, outages: rows.results || [] })
      }
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const list = Array.isArray(body.outages) ? body.outages : [body]
        const now = new Date().toISOString()
        const stmts = list
          .filter((o) => o && o.interruption_id)
          .map((o) =>
            env.DB.prepare(`
              INSERT INTO powercut_alerts (
                interruption_id, acct_no, acct_name, interruption_type, description,
                start_time, end_time, notified_new_at, notified_1d_at, notified_1h_at,
                notified_started_at, raw_json, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(interruption_id) DO UPDATE SET
                acct_name = excluded.acct_name,
                interruption_type = excluded.interruption_type,
                description = COALESCE(NULLIF(excluded.description, ''), powercut_alerts.description),
                start_time = excluded.start_time,
                end_time = excluded.end_time,
                notified_new_at = COALESCE(excluded.notified_new_at, powercut_alerts.notified_new_at),
                notified_1d_at = COALESCE(excluded.notified_1d_at, powercut_alerts.notified_1d_at),
                notified_1h_at = COALESCE(excluded.notified_1h_at, powercut_alerts.notified_1h_at),
                notified_started_at = COALESCE(excluded.notified_started_at, powercut_alerts.notified_started_at),
                raw_json = excluded.raw_json,
                updated_at = excluded.updated_at
            `).bind(
              String(o.interruption_id),
              String(o.acct_no || '1601237006'),
              o.acct_name || 'Home',
              o.interruption_type || '',
              o.description || '',
              o.start_time || '',
              o.end_time || '',
              o.notified_new_at ?? null,
              o.notified_1d_at ?? null,
              o.notified_1h_at ?? null,
              o.notified_started_at ?? null,
              typeof o.raw_json === 'string' ? o.raw_json : JSON.stringify(o.raw_json || o),
              now,
            ),
          )
        if (stmts.length) await env.DB.batch(stmts)
        return Response.json({ ok: true, count: stmts.length, updated_at: now })
      }
    }

    if (url.pathname === '/sync') {
      try {
        const result = await syncFinishedDayToD1(env, {
          date: url.searchParams.get('date') || '',
          startHour: Number(url.searchParams.get('startHour') ?? 12),
          endHour: Number(url.searchParams.get('endHour') ?? 23),
        })
        return Response.json(result)
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 })
      }
    }
    if (url.pathname === '/trigger-whatsapp') {
      const result = await triggerWhatsAppReport(env, 'manual-trigger')
      return Response.json(result, { status: result.ok ? 200 : 502 })
    }

    return Response.json({
      worker: 'manipay-weather-d1-sync',
      crons: [
        '30 6 * * * (12:00 PM SL: WhatsApp report)',
        '30 14 * * * (8:00 PM SL: WhatsApp report)',
        '30 17 * * * (11:00 PM SL: D1 weather sync)',
        '0 18 * * * (11:30 PM SL: ML nightly train)',
        '0 * * * * (Hourly: Adaptive PV prediction)',
      ],
      migratorUrl: env.WEATHER_MIGRATOR_URL,
      trainUrl: env.SOLAR_MONITOR_TRAIN_URL,
      adaptUrl: env.SOLAR_MONITOR_ADAPT_URL,
      edlUrl: env.SOLAR_MONITOR_EDL_URL,
      notifyUrl: env.SOLAR_MONITOR_NOTIFY_URL,
      whatsappUrl: env.SOLAR_MONITOR_WHATSAPP_URL,
      endpoints: [
        'GET /sync',
        'GET /trigger-whatsapp',
        'GET /d1/all?from=2026-11-23',
        'GET /d1/model',
        'POST /d1/model',
        'GET /d1/predictions',
        'POST /d1/predictions',
        'GET /d1/outages',
        'POST /d1/outages',
      ],
    })
  },

  async scheduled(event, env, ctx) {
    const whatsappSlots = {
      '30 6 * * *': '12:00 SL',
      '30 14 * * *': '20:00 SL',
    }
    if (whatsappSlots[event.cron]) {
      ctx.waitUntil(triggerWhatsAppReport(env, whatsappSlots[event.cron]))
      return
    }
    if (event.cron === '0 * * * *') {
      const headers = { 'Content-Type': 'application/json' }
      if (env.MIGRATOR_SECRET) {
        headers['x-cron-secret'] = env.MIGRATOR_SECRET
        headers.Authorization = `Bearer ${env.MIGRATOR_SECRET}`
      }
      ctx.waitUntil(
        Promise.allSettled([
          fetch(env.SOLAR_MONITOR_ADAPT_URL, { method: 'POST', headers }),
          env.SOLAR_MONITOR_EDL_URL
            ? fetch(env.SOLAR_MONITOR_EDL_URL, { method: 'POST', headers })
            : Promise.resolve(),
        ]),
      )
      return
    }
    if (event.cron === '0 18 * * *') {
      const headers = { 'Content-Type': 'application/json' }
      if (env.MIGRATOR_SECRET) {
        headers['x-cron-secret'] = env.MIGRATOR_SECRET
        headers.Authorization = `Bearer ${env.MIGRATOR_SECRET}`
      }
      ctx.waitUntil(fetch(env.SOLAR_MONITOR_TRAIN_URL, { method: 'POST', headers }))
      return
    }
    ctx.waitUntil(syncFinishedDayToD1(env, { startHour: 12, endHour: 23 }))
  },
}

async function triggerWhatsAppReport(env, slotLabel = 'scheduled') {
  const headers = { 'Content-Type': 'application/json' }
  const secret = env.CRON_SECRET || env.MIGRATOR_SECRET || ''
  if (secret) {
    headers['x-cron-secret'] = secret
    headers.Authorization = `Bearer ${secret}`
  }
  const res = await fetch(env.SOLAR_MONITOR_WHATSAPP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ source: 'cloudflare-worker', slot: slotLabel }),
  })
  const text = await res.text().catch(() => '')
  return { ok: res.ok, status: res.status, slot: slotLabel, response: text.slice(0, 500) }
}
