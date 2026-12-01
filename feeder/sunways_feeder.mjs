import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PORTAL = 'https://www.sunways-portal.com'
const SESSION_FILE = join(process.cwd(), '.solar-monitor-sessions.json')
if (!process.env.VERCEL) {
  const envFile = join(process.cwd(), '.env')
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
  }
}
const ML_INGEST_URL = process.env.ML_INGEST_URL || 'http://127.0.0.1:8789/ingest'
const ML_BACKFILL_URL = process.env.ML_BACKFILL_URL || 'http://127.0.0.1:8789/backfill'
const WEATHERAPI_KEY = process.env.WEATHERAPI_KEY || '93d08a2111f84f43ac1172333260112'
const WEATHERAPI_LOCATION = process.env.WEATHERAPI_LOCATION || 'Manipay,Jaffna,Sri Lanka'
const WEATHER_CACHE_MS = 5 * 60_000
const POLL_MS = Number(process.env.FEEDER_INTERVAL_MS || 60_000)
const RUN_ONCE = process.argv.includes('--once')
const BACKFILL_ARG = process.argv.find((a) => a.startsWith('--backfill='))
const BACKFILL_DAYS = BACKFILL_ARG ? Number(BACKFILL_ARG.split('=')[1]) : 0

let cachedWeather = { fetchedAt: 0, data: null }

async function fetchWeatherApi() {
  if (!WEATHERAPI_KEY) return null
  if (cachedWeather.data && Date.now() - cachedWeather.fetchedAt < WEATHER_CACHE_MS) {
    return cachedWeather.data
  }
  try {
    const url = `https://api.weatherapi.com/v1/forecast.json?${new URLSearchParams({
      key: WEATHERAPI_KEY,
      q: WEATHERAPI_LOCATION,
      days: '1',
      aqi: 'no',
      alerts: 'no',
    })}`
    const res = await fetch(url)
    if (!res.ok) return cachedWeather.data
    const json = await res.json()
    const cur = json?.current || {}
    const astro = json?.forecast?.forecastday?.[0]?.astro || {}
    const normalized = {
      location: json?.location?.name ? `${json.location.name}, ${json.location.region || json.location.country || ''}`.trim() : WEATHERAPI_LOCATION,
      condition: cur?.condition?.text || '',
      tempC: Number(cur?.temp_c ?? 0),
      humidity: Number(cur?.humidity ?? 0),
      cloudPct: Number(cur?.cloud ?? 0),
      precipMm: Number(cur?.precip_mm ?? 0),
      uv: Number(cur?.uv ?? 0),
      windKph: Number(cur?.wind_kph ?? 0),
      isDay: Boolean(cur?.is_day),
      sunrise: astro?.sunrise || '06:00 AM',
      sunset: astro?.sunset || '06:00 PM',
    }
    cachedWeather = { fetchedAt: Date.now(), data: normalized }
    return normalized
  } catch {
    return cachedWeather.data
  }
}

function pad2(v) {
    return String(v).padStart(2, '0')
}

function todayStr(kind = 'day') {
    const now = new Date()
    if (kind === 'month') return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

function loadSavedSession() {
    if (!existsSync(SESSION_FILE)) return null
    try {
        const raw = JSON.parse(readFileSync(SESSION_FILE, 'utf8'))
        const entries = Object.entries(raw || {})
        if (!entries.length) return null
        const [sessionId, entry] = entries[0]
        if (!entry?.accessToken || !entry?.stationId) return null
        return {
            sessionId,
            stationId: String(entry.stationId),
            runType: entry.runType ?? 0,
            accessToken: entry.accessToken,
            refreshToken: entry.refreshToken || '',
            portalCookies: new Map(Array.isArray(entry.portalCookies) ? entry.portalCookies : []),
        }
    } catch {
        return null
    }
}

function saveSession(session) {
    if (!session?.sessionId) return
    try {
        const current = existsSync(SESSION_FILE) ? JSON.parse(readFileSync(SESSION_FILE, 'utf8')) : {}
        current[session.sessionId] = {
            stationId: session.stationId,
            runType: session.runType ?? 0,
            accessToken: session.accessToken,
            refreshToken: session.refreshToken || '',
            portalCookies: [...session.portalCookies.entries()],
        }
        writeFileSync(SESSION_FILE, JSON.stringify(current, null, 2), { mode: 0o600 })
    } catch {
        // ignore write errors
    }
}

function addPortalCookies(session, response) {
    const values =
        response.headers.getSetCookie?.() ||
        (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : [])
    for (const value of values) {
        const [pair] = value.split(';')
        const idx = pair.indexOf('=')
        if (idx > 0) session.portalCookies.set(pair.slice(0, idx), pair.slice(idx + 1))
    }
}

async function portalRequest(session, path, options = {}) {
    const headers = new Headers(options.headers || {})
    if (session.portalCookies.size) {
        headers.set(
            'Cookie',
            [...session.portalCookies].map(([k, v]) => `${k}=${v}`).join('; '),
        )
    }
    const response = await fetch(`${PORTAL}${path}`, { ...options, headers, redirect: 'manual' })
    addPortalCookies(session, response)
    return response
}

async function loginFromEnv(session) {
    const email = process.env.SUNWAYS_EMAIL
    const passwordPlain = process.env.SUNWAYS_PASSWORD
    if (!email || !passwordPlain) {
        throw new Error('No active session in .solar-monitor-sessions.json and SUNWAYS_EMAIL/SUNWAYS_PASSWORD not set.')
    }
    await portalRequest(session, '/account/v1/user/emailExists', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', timezone: 'Asia/Colombo' },
        body: new URLSearchParams({ email }),
    })
    const password = Buffer.from(createHash('md5').update(passwordPlain).digest('hex'), 'utf8').toString('base64')
    const auth = await portalRequest(session, '/account/v1/authLogin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', token: '' },
        body: JSON.stringify({ email: email.trim(), password, channel: 1 }),
    })
    const authData = await auth.json().catch(() => null)
    if (!auth.ok || typeof (authData?.data ?? authData) !== 'string') {
        throw new Error(authData?.msg || 'Sunways feeder login failed.')
    }
    const codeVerifier = randomBytes(48).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const redirectUri = `${PORTAL}/callback`
    const authz = await portalRequest(
        session,
        `/account/v1/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: 'sunways_portal_pc',
            redirect_uri: redirectUri,
            scope: 'all',
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
        })}`,
    )
    const code = new URL(authz.headers.get('location') || '', PORTAL).searchParams.get('code')
    if (!code) throw new Error('Authorization code missing.')
    const tok = await portalRequest(session, '/account/v1/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: 'sunways_portal_pc',
            code,
            code_verifier: codeVerifier,
            redirect_uri: redirectUri,
            channel: '1',
        }),
    })
    const tokenData = await tok.json().catch(() => null)
    if (!tok.ok || !tokenData?.access_token) throw new Error('Token exchange failed.')
    session.accessToken = tokenData.access_token
    session.refreshToken = tokenData.refresh_token || ''
    saveSession(session)
}

async function refreshSession(session) {
    const res = await portalRequest(session, '/account/v1/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token' }),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data?.access_token) {
        await loginFromEnv(session)
        return
    }
    session.accessToken = data.access_token
    if (data.refresh_token) session.refreshToken = data.refresh_token
    saveSession(session)
}

function isAuthError(res, raw) {
    if (res.status === 401 || res.status === 403) return true
    const code = String(raw?.code || '')
    const msg = String(raw?.msg || raw?.message || '')
    return code.startsWith('auth_') || /session has expired|please log in|unauthorized/i.test(msg)
}

async function portalApi(session, path) {
    const headers = () => ({
        token: session.accessToken,
        Authorization: `Bearer ${session.accessToken}`,
        Accept: '*/*',
        'Accept-Language': 'en-US',
        ver: 'pc',
    })
    let res = await portalRequest(session, path, { headers: headers() })
    let raw = await res.json().catch(() => null)
    if (isAuthError(res, raw)) {
        await refreshSession(session)
        res = await portalRequest(session, path, { headers: headers() })
        raw = await res.json().catch(() => null)
    }
    if (!res.ok || isAuthError(res, raw)) {
        throw new Error(raw?.msg || `Portal request failed (${res.status}) for ${path}`)
    }
    return raw?.data ?? raw?.result ?? raw
}

function normalizeDailyEnergy(dayEntry) {
    return {
        eTotalKwh: Number(dayEntry?.eTotal ?? 0),
        eSellKwh: Number(dayEntry?.eSell ?? 0),
        eBuyKwh: Number(dayEntry?.eBuy ?? 0),
        loadKwh: Number(dayEntry?.load ?? 0),
        // Portal swaps Charging & Discharging energy fields
        trueChargingKwh: Number(dayEntry?.batteryDischarge ?? 0),
        trueDischargingKwh: Number(dayEntry?.batteryCharge ?? 0),
        rawPortalBatteryCharge: Number(dayEntry?.batteryCharge ?? 0),
        rawPortalBatteryDischarge: Number(dayEntry?.batteryDischarge ?? 0),
    }
}

async function collectAndPush() {
    let session = loadSavedSession()
    if (!session) {
        session = {
            sessionId: 'feeder-env',
            stationId: process.env.SUNWAYS_STATION_ID || '1969676104058744834',
            runType: 0,
            accessToken: '',
            refreshToken: '',
            portalCookies: new Map(),
        }
        await loginFromEnv(session)
    }

    const day = todayStr('day')
    const month = todayStr('month')
    const dayNum = new Date().getDate()
    const tzOffset = String(-new Date().getTimezoneOffset() || 330)

    const [overview, basic, deviceList, weather] = await Promise.all([
        portalApi(session, `/monitor/core/power/station/overview/getSingleStationOverview?id=${encodeURIComponent(session.stationId)}`),
        portalApi(session, `/monitor/core/power/station/overview/getBasicInformation?id=${encodeURIComponent(session.stationId)}`).catch(() => ({})),
        portalApi(session, `/monitor/core/device/getListByStation/${encodeURIComponent(session.stationId)}`).catch(() => []),
        fetchWeatherApi(),
    ])

    session.runType = overview?.runType ?? session.runType ?? 0
    const primaryDevice = Array.isArray(deviceList) && deviceList.length ? deviceList[0] : null
    const deviceInfo = primaryDevice
        ? await portalApi(session, `/monitor/core/device/getSingleDeviceInfo?id=${encodeURIComponent(primaryDevice.id)}`).catch(() => ({}))
        : {}

    const curveQuery = (durationType, curveType, date) =>
        new URLSearchParams({
            id: session.stationId,
            durationType: String(durationType),
            curveType: String(curveType),
            date,
            stationType: String(session.runType ?? 0),
            timeZoneOffset: tzOffset,
            isReal: '1',
        })

    const [dayPowerRes, daySocRes, monthRes] = await Promise.all([
        portalApi(session, `/monitor/core/power/station/overview/getGridConnectedData?${curveQuery(1, 1000, day)}`),
        portalApi(session, `/monitor/core/power/station/overview/getGridConnectedData?${curveQuery(1, 1001, day)}`).catch(() => ({ curve: [] })),
        portalApi(session, `/monitor/core/power/station/overview/getGridConnectedData?${curveQuery(2, 1000, month)}`).catch(() => ({ curve: [] })),
    ])

    const socByTime = new Map((daySocRes?.curve || []).map((pt) => [pt.dateStamp || pt.date, pt.soc]))
    const dayCurve = (dayPowerRes?.curve || []).map((pt) => ({
        dateStamp: pt.dateStamp || pt.date,
        powerKw: Number(pt.power ?? 0),
        loadPowerKw: Number(pt.loadPower ?? 0),
        batteryKw: Number(pt.battery ?? 0),
        pMeterKw: Number(pt.pMeter ?? 0),
        soc: socByTime.has(pt.dateStamp || pt.date) ? Number(socByTime.get(pt.dateStamp || pt.date)) : null,
    }))

    const monthCurve = Array.isArray(monthRes?.curve) ? monthRes.curve : []
    const todayEnergyEntry = monthCurve.find((entry) => Number(entry.date) === dayNum) || monthCurve[0] || {}

    const payload = {
        timestamp: new Date().toISOString(),
        stationId: session.stationId,
        stationName: overview?.name || basic?.name || '',
        timezone: basic?.timezoneCode || 'Asia/Colombo',
        live: {
            pacW: Number(overview?.pac ?? 0),
            pLoadW: Number(overview?.pLoad ?? 0),
            batteryPW: Number(overview?.batteryP ?? 0),
            pmeterTotalW: Number(overview?.pmeterTotal ?? 0),
            totalBackupPowerW: Number(overview?.totalBackupPower ?? 0),
            soc: Number(overview?.soc ?? 0),
            eDayKwh: Number(overview?.eDay ?? 0),
            eTotalKwh: Number(overview?.eTotal ?? 0),
            allInverterOffline: Boolean(overview?.allInverterOffline),
            runType: Number(overview?.runType ?? 0),
        },
        device: {
            deviceId: primaryDevice?.id ? String(primaryDevice.id) : '',
            deviceSn: primaryDevice?.deviceSn || '',
            model: primaryDevice?.modeltype || 'STH-5KTL-LS-P',
            hybirdWorkMode: deviceInfo?.hybirdWorkModeStr || deviceInfo?.hybirdWorkMode || 'General Mode',
            batteryType: deviceInfo?.batteryTypeCodeStr || 'Pylon-LV',
            bmsChargeImax: Number(deviceInfo?.bmsChargeImax ?? 0),
            bmsDischargeImax: Number(deviceInfo?.bmsDischargeImax ?? 0),
            antiReverseEnable: deviceInfo?.antiReverseEnable ?? null,
        },
        dailyEnergy: normalizeDailyEnergy(todayEnergyEntry),
        weather,
        dayCurve,
    }

    const mlRes = await fetch(ML_INGEST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    })
    const mlJson = await mlRes.json().catch(() => ({}))
    if (!mlRes.ok) {
        throw new Error(`ML ingest failed (${mlRes.status}): ${JSON.stringify(mlJson)}`)
    }
    console.log(
        `[${new Date().toLocaleTimeString()}] Ingested snapshot -> mode=${mlJson?.active_mode} soc=${mlJson?.soc_verification?.reported_soc_pct}% (calc=${mlJson?.soc_verification?.calculated_soc_pct}%, status=${mlJson?.soc_verification?.soc_status})`,
    )
}

async function backfillDays(days = 5) {
    let session = loadSavedSession()
    if (!session) {
        session = {
            sessionId: 'feeder-env',
            stationId: process.env.SUNWAYS_STATION_ID || '1969676104058744834',
            runType: 0,
            accessToken: '',
            refreshToken: '',
            portalCookies: new Map(),
        }
        await loginFromEnv(session)
    }

    const tzOffset = String(-new Date().getTimezoneOffset() || 330)
    const points = []
    for (let offset = days - 1; offset >= 0; offset -= 1) {
        const d = new Date()
        d.setDate(d.getDate() - offset)
        const dateStr = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
        const q = (curveType) =>
            new URLSearchParams({
                id: session.stationId,
                durationType: '1',
                curveType: String(curveType),
                date: dateStr,
                stationType: String(session.runType ?? 0),
                timeZoneOffset: tzOffset,
                isReal: '1',
            })
        const [pRes, sRes] = await Promise.all([
            portalApi(session, `/monitor/core/power/station/overview/getGridConnectedData?${q(1000)}`).catch(() => ({ curve: [] })),
            portalApi(session, `/monitor/core/power/station/overview/getGridConnectedData?${q(1001)}`).catch(() => ({ curve: [] })),
        ])
        const socByTime = new Map((sRes?.curve || []).map((pt) => [pt.dateStamp || pt.date, pt.soc]))
        for (const pt of pRes?.curve || []) {
            const ts = pt.dateStamp || pt.date
            if (!ts) continue
            points.push({
                dateStamp: ts,
                powerKw: Number(pt.power ?? 0),
                loadPowerKw: Number(pt.loadPower ?? 0),
                batteryKw: Number(pt.battery ?? 0),
                pMeterKw: Number(pt.pMeter ?? 0),
                soc: socByTime.has(ts) ? Number(socByTime.get(ts)) : null,
            })
        }
    }

    const res = await fetch(ML_BACKFILL_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone: 'Asia/Colombo', points, autoTrain: true }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`Backfill failed (${res.status}): ${JSON.stringify(json)}`)
    console.log(`[backfill ${days}d] fetched=${points.length} added=${json.added} total=${json.total_samples} modes=${JSON.stringify(json.trained?.mode_counts || {})}`)
}

async function main() {
    if (BACKFILL_DAYS > 0) {
        await backfillDays(BACKFILL_DAYS)
        if (RUN_ONCE) return
    }
    await collectAndPush()
    if (RUN_ONCE) return
    setInterval(() => {
        collectAndPush().catch((err) => console.error('[feeder error]', err.message))
    }, POLL_MS)
}

main().catch((err) => {
    console.error('[feeder fatal]', err.message)
    if (RUN_ONCE) process.exit(1)
})
