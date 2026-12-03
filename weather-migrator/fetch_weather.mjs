import { fileURLToPath } from 'node:url'
import { loadLocalEnv, openDb } from './db.mjs'

loadLocalEnv()

const DEFAULT_START_DATE = '2026-11-23'
const DEFAULT_LOCATION = process.env.WEATHERAPI_LOCATION || 'Manipay,Jaffna,Sri Lanka'
const WEATHERAPI_KEY = process.env.WEATHERAPI_KEY || '93d08a2111f84f43ac1172333260112'

export function colomboTodayStr() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

export async function getFinishedDayDetailedWeather({
  date = colomboTodayStr(),
  startHour = 12,
  endHour = 23,
} = {}) {
  const fetchResult = await fetchAndStoreRange(date, date)
  const db = openDb()
  const daily = db.prepare('SELECT * FROM weather_daily WHERE date = ?').get(date) || null
  const hourlyWeatherApi = db
    .prepare('SELECT * FROM weather_hourly WHERE date = ? ORDER BY hour')
    .all(date)
  const hourlyOpenMeteo = db
    .prepare('SELECT * FROM weather_openmeteo_hourly WHERE date = ? ORDER BY hour')
    .all(date)

  const omByHour = new Map(hourlyOpenMeteo.map((r) => [Number(r.hour), r]))
  const windowHours = hourlyWeatherApi
    .filter((h) => Number(h.hour) >= startHour && Number(h.hour) <= endHour)
    .map((h) => {
      const om = omByHour.get(Number(h.hour)) || {}
      return {
        date_hour: h.date_hour,
        date: h.date,
        hour: h.hour,
        weatherapi: {
          temp_c: h.temp_c,
          feelslike_c: h.feelslike_c,
          condition_text: h.condition_text,
          humidity: h.humidity,
          cloud: h.cloud,
          precip_mm: h.precip_mm,
          chance_of_rain: h.chance_of_rain,
          wind_kph: h.wind_kph,
          pressure_mb: h.pressure_mb,
          uv: h.uv,
        },
        openmeteo_irradiance: {
          shortwave_radiation: om.shortwave_radiation ?? null,
          direct_radiation: om.direct_radiation ?? null,
          diffuse_radiation: om.diffuse_radiation ?? null,
          direct_normal_irradiance: om.direct_normal_irradiance ?? null,
          terrestrial_radiation: om.terrestrial_radiation ?? null,
          sunshine_duration: om.sunshine_duration ?? null,
          cloud_cover: om.cloud_cover ?? null,
          cloud_cover_low: om.cloud_cover_low ?? null,
          cloud_cover_mid: om.cloud_cover_mid ?? null,
          cloud_cover_high: om.cloud_cover_high ?? null,
        },
      }
    })

  return {
    date,
    timezone: 'Asia/Colombo',
    location: DEFAULT_LOCATION,
    hour_window: `${String(startHour).padStart(2, '0')}:00-${String(endHour).padStart(2, '0')}:00`,
    fetchResult,
    daily,
    hourly_weatherapi: hourlyWeatherApi,
    hourly_openmeteo: hourlyOpenMeteo,
    window_12_to_23: windowHours,
  }
}

function dateRange(startStr, endStr) {
  const out = []
  const cur = new Date(`${startStr}T00:00:00Z`)
  const end = new Date(`${endStr}T00:00:00Z`)
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10))
    cur.setUTCDate(cur.getUTCDate() + 1)
  }
  return out
}

export async function fetchAndStoreRange(startDate = DEFAULT_START_DATE, endDate = colomboTodayStr()) {
  const db = openDb()
  const upsertDaily = db.prepare(`
    INSERT INTO weather_daily (
      date, location_name, region, country, lat, lon, timezone_id,
      maxtemp_c, mintemp_c, avgtemp_c, maxwind_kph, totalprecip_mm, totalsnow_cm,
      avgvis_km, avghumidity, daily_will_it_rain, daily_chance_of_rain, uv,
      condition_text, condition_icon, condition_code,
      sunrise, sunset, moonrise, moonset, moon_phase, moon_illumination,
      raw_json, fetched_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(date) DO UPDATE SET
      maxtemp_c=excluded.maxtemp_c, mintemp_c=excluded.mintemp_c, avgtemp_c=excluded.avgtemp_c,
      maxwind_kph=excluded.maxwind_kph, totalprecip_mm=excluded.totalprecip_mm,
      avghumidity=excluded.avghumidity, daily_chance_of_rain=excluded.daily_chance_of_rain,
      uv=excluded.uv, condition_text=excluded.condition_text,
      sunrise=excluded.sunrise, sunset=excluded.sunset,
      raw_json=excluded.raw_json, fetched_at=excluded.fetched_at
  `)

  const upsertHourly = db.prepare(`
    INSERT INTO weather_hourly (
      date_hour, date, hour, time_epoch,
      temp_c, feelslike_c, windchill_c, heatindex_c, dewpoint_c,
      condition_text, condition_icon, condition_code, is_day,
      wind_kph, wind_degree, wind_dir, gust_kph,
      pressure_mb, precip_mm, humidity, cloud, vis_km, uv,
      will_it_rain, chance_of_rain, will_it_snow, chance_of_snow,
      raw_json, fetched_at
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(date_hour) DO UPDATE SET
      temp_c=excluded.temp_c, feelslike_c=excluded.feelslike_c,
      condition_text=excluded.condition_text, wind_kph=excluded.wind_kph,
      pressure_mb=excluded.pressure_mb, precip_mm=excluded.precip_mm,
      humidity=excluded.humidity, cloud=excluded.cloud, vis_km=excluded.vis_km,
      uv=excluded.uv, chance_of_rain=excluded.chance_of_rain,
      raw_json=excluded.raw_json, fetched_at=excluded.fetched_at
  `)

  const dates = dateRange(startDate, endDate)
  const results = []
  let totalHours = 0

  for (const dt of dates) {
    const url = `https://api.weatherapi.com/v1/history.json?${new URLSearchParams({
      key: WEATHERAPI_KEY,
      q: DEFAULT_LOCATION,
      dt,
    })}`
    const res = await fetch(url)
    const json = await res.json().catch(() => null)
    if (!res.ok || !json?.forecast?.forecastday?.[0]) {
      results.push({ date: dt, ok: false, error: json?.error?.message || `HTTP ${res.status}` })
      continue
    }

    const loc = json.location || {}
    const fd = json.forecast.forecastday[0]
    const d = fd.day || {}
    const a = fd.astro || {}
    const nowIso = new Date().toISOString()

    upsertDaily.run(
      dt,
      loc.name || 'Manipay',
      loc.region || 'Northern',
      loc.country || 'Sri Lanka',
      Number(loc.lat ?? 9.6615),
      Number(loc.lon ?? 80.0255),
      loc.tz_id || 'Asia/Colombo',
      Number(d.maxtemp_c ?? 0),
      Number(d.mintemp_c ?? 0),
      Number(d.avgtemp_c ?? 0),
      Number(d.maxwind_kph ?? 0),
      Number(d.totalprecip_mm ?? 0),
      Number(d.totalsnow_cm ?? 0),
      Number(d.avgvis_km ?? 0),
      Number(d.avghumidity ?? 0),
      Number(d.daily_will_it_rain ?? 0),
      Number(d.daily_chance_of_rain ?? 0),
      Number(d.uv ?? 0),
      d.condition?.text || '',
      d.condition?.icon || '',
      Number(d.condition?.code ?? 0),
      a.sunrise || '',
      a.sunset || '',
      a.moonrise || '',
      a.moonset || '',
      a.moon_phase || '',
      Number(a.moon_illumination ?? 0),
      JSON.stringify(fd),
      nowIso,
    )

    const hours = fd.hour || []
    for (const h of hours) {
      const hr = Number(String(h.time || '').slice(11, 13))
      const dateHour = `${dt} ${String(hr).padStart(2, '0')}:00`
      upsertHourly.run(
        dateHour,
        dt,
        hr,
        Number(h.time_epoch ?? 0),
        Number(h.temp_c ?? 0),
        Number(h.feelslike_c ?? 0),
        Number(h.windchill_c ?? 0),
        Number(h.heatindex_c ?? 0),
        Number(h.dewpoint_c ?? 0),
        h.condition?.text || '',
        h.condition?.icon || '',
        Number(h.condition?.code ?? 0),
        Number(h.is_day ?? 0),
        Number(h.wind_kph ?? 0),
        Number(h.wind_degree ?? 0),
        h.wind_dir || '',
        Number(h.gust_kph ?? 0),
        Number(h.pressure_mb ?? 0),
        Number(h.precip_mm ?? 0),
        Number(h.humidity ?? 0),
        Number(h.cloud ?? 0),
        Number(h.vis_km ?? 0),
        Number(h.uv ?? 0),
        Number(h.will_it_rain ?? 0),
        Number(h.chance_of_rain ?? 0),
        Number(h.will_it_snow ?? 0),
        Number(h.chance_of_snow ?? 0),
        JSON.stringify(h),
        nowIso,
      )
      totalHours += 1
    }
    results.push({ date: dt, ok: true, hours: hours.length })
  }

  // Fetch Open-Meteo detailed hourly solar irradiance & layered cloud history
  const omVars = [
    'temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'apparent_temperature',
    'precipitation', 'rain', 'weather_code', 'pressure_msl', 'surface_pressure',
    'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high',
    'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
    'shortwave_radiation', 'direct_radiation', 'diffuse_radiation',
    'direct_normal_irradiance', 'terrestrial_radiation', 'sunshine_duration', 'is_day',
  ].join(',')
  const omUrl = `https://api.open-meteo.com/v1/forecast?${new URLSearchParams({
    latitude: '9.6615',
    longitude: '80.0255',
    timezone: 'Asia/Colombo',
    start_date: startDate,
    end_date: endDate,
    hourly: omVars,
  })}`
  let openmeteoFetched = 0
  const omRes = await fetch(omUrl).catch(() => null)
  const omJson = omRes && omRes.ok ? await omRes.json().catch(() => null) : null
  if (omJson?.hourly?.time?.length) {
    const h = omJson.hourly
    const upsertOm = db.prepare(`
      INSERT INTO weather_openmeteo_hourly (
        date_hour, date, hour, temperature_2m, relative_humidity_2m, dew_point_2m, apparent_temperature,
        precipitation, rain, weather_code, pressure_msl, surface_pressure,
        cloud_cover, cloud_cover_low, cloud_cover_mid, cloud_cover_high,
        wind_speed_10m, wind_direction_10m, wind_gusts_10m,
        shortwave_radiation, direct_radiation, diffuse_radiation, direct_normal_irradiance,
        terrestrial_radiation, sunshine_duration, is_day, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date_hour) DO UPDATE SET
        temperature_2m=excluded.temperature_2m, relative_humidity_2m=excluded.relative_humidity_2m,
        precipitation=excluded.precipitation, rain=excluded.rain, cloud_cover=excluded.cloud_cover,
        cloud_cover_low=excluded.cloud_cover_low, cloud_cover_mid=excluded.cloud_cover_mid, cloud_cover_high=excluded.cloud_cover_high,
        shortwave_radiation=excluded.shortwave_radiation, direct_radiation=excluded.direct_radiation,
        diffuse_radiation=excluded.diffuse_radiation, direct_normal_irradiance=excluded.direct_normal_irradiance,
        terrestrial_radiation=excluded.terrestrial_radiation, sunshine_duration=excluded.sunshine_duration,
        fetched_at=excluded.fetched_at
    `)
    const nowIso = new Date().toISOString()
    for (let i = 0; i < h.time.length; i += 1) {
      const t = String(h.time[i])
      const dt = t.slice(0, 10)
      const hr = Number(t.slice(11, 13))
      const dateHour = `${dt} ${String(hr).padStart(2, '0')}:00`
      upsertOm.run(
        dateHour, dt, hr,
        h.temperature_2m?.[i] ?? null, h.relative_humidity_2m?.[i] ?? null,
        h.dew_point_2m?.[i] ?? null, h.apparent_temperature?.[i] ?? null,
        h.precipitation?.[i] ?? null, h.rain?.[i] ?? null, h.weather_code?.[i] ?? null,
        h.pressure_msl?.[i] ?? null, h.surface_pressure?.[i] ?? null,
        h.cloud_cover?.[i] ?? null, h.cloud_cover_low?.[i] ?? null,
        h.cloud_cover_mid?.[i] ?? null, h.cloud_cover_high?.[i] ?? null,
        h.wind_speed_10m?.[i] ?? null, h.wind_direction_10m?.[i] ?? null, h.wind_gusts_10m?.[i] ?? null,
        h.shortwave_radiation?.[i] ?? null, h.direct_radiation?.[i] ?? null,
        h.diffuse_radiation?.[i] ?? null, h.direct_normal_irradiance?.[i] ?? null,
        h.terrestrial_radiation?.[i] ?? null, h.sunshine_duration?.[i] ?? null,
        h.is_day?.[i] ?? null, nowIso,
      )
      openmeteoFetched += 1
    }
  }

  const dailyCount = db.prepare('SELECT COUNT(*) AS c FROM weather_daily').get().c
  const hourlyCount = db.prepare('SELECT COUNT(*) AS c FROM weather_hourly').get().c
  const openmeteoCount = db.prepare('SELECT COUNT(*) AS c FROM weather_openmeteo_hourly').get().c
  return {
    location: DEFAULT_LOCATION,
    startDate,
    endDate,
    results,
    totalHoursFetched: totalHours,
    openmeteoFetched,
    dailyCount,
    hourlyCount,
    openmeteoCount,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const start = process.argv[2] || DEFAULT_START_DATE
  const end = process.argv[3] || colomboTodayStr()
  const out = await fetchAndStoreRange(start, end)
  console.log(JSON.stringify(out, null, 2))
}
