import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'

const IS_VERCEL = Boolean(process.env.VERCEL)
if (!IS_VERCEL) {
  const envFile = join(process.cwd(), '.env')
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
  }
}
const portal = 'https://www.sunways-portal.com'
const SESSION_FILE = join(process.cwd(), '.solar-monitor-sessions.json')
const SESSION_MAX_AGE = 60 * 60 * 24 * 30 // 30 days
const sessions = new Map()
const port = Number(process.env.PORT || 8787)

const WHATSAPP_CONFIG_FILE = join(process.cwd(), '.whatsapp.json')
function loadWhatsAppConfig() {
  try {
    if (existsSync(WHATSAPP_CONFIG_FILE)) return JSON.parse(readFileSync(WHATSAPP_CONFIG_FILE, 'utf8'))
  } catch {
    // ignore corrupt whatsapp config
  }
  return {}
}
const waCfg = loadWhatsAppConfig()
const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || waCfg.verifyToken || 'sunways_solar_verify_2026'
const WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || waCfg.accessToken || ''
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || waCfg.phoneNumberId || ''
const WHATSAPP_TO = (process.env.WHATSAPP_TO || waCfg.to || '').replace(/[^\d]/g, '')
const REPORT_HOURS_SLOTS = new Set(['12:00', '17:00', '20:00', '18:45'])
let lastReportSlotSent = ''
let lastMlTrainSlotSent = ''

function loadSessions() {
  if (!existsSync(SESSION_FILE)) return
  try {
    const saved = JSON.parse(readFileSync(SESSION_FILE, 'utf8'))
    for (const [id, entry] of Object.entries(saved || {})) {
      if (entry?.accessToken && entry?.stationId) {
        sessions.set(id, {
          stationId: entry.stationId,
          runType: entry.runType ?? 0,
          accessToken: entry.accessToken,
          refreshToken: entry.refreshToken || '',
          portalCookies: new Map(Array.isArray(entry.portalCookies) ? entry.portalCookies : []),
        })
      }
    }
  } catch {
    // ignore corrupt session file
  }
}

function saveSessions() {
  try {
    const serialized = {}
    for (const [id, s] of sessions.entries()) {
      serialized[id] = {
        stationId: s.stationId,
        runType: s.runType ?? 0,
        accessToken: s.accessToken,
        refreshToken: s.refreshToken || '',
        portalCookies: [...s.portalCookies.entries()],
      }
    }
    writeFileSync(SESSION_FILE, JSON.stringify(serialized, null, 2), { mode: 0o600 })
  } catch {
    // ignore write failure
  }
}

loadSessions()

class PortalError extends Error {
  constructor(message, status, raw) {
    super(message)
    this.status = status
    this.raw = raw
  }
}

function cookies(request) {
  return Object.fromEntries(
    (request.headers.cookie || '')
      .split(';')
      .map((part) => part.trim().split(/=(.*)/s))
      .filter(([key]) => key),
  )
}

function setCookie(response, name, value, maxAge = '') {
  const cookieStr = `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${maxAge ? `; Max-Age=${maxAge}` : ''}`
  const existing = response.getHeader('Set-Cookie')
  if (existing) {
    response.setHeader('Set-Cookie', Array.isArray(existing) ? [...existing, cookieStr] : [existing, cookieStr])
  } else {
    response.setHeader('Set-Cookie', cookieStr)
  }
}

const TOKEN_KEY = createHash('sha256')
  .update(process.env.SESSION_SECRET || WHATSAPP_VERIFY_TOKEN || 'solar-monitor-local-key')
  .digest()

function encryptSessionToken(session) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', TOKEN_KEY, iv)
  const payload = JSON.stringify({
    stationId: session.stationId,
    runType: session.runType ?? 0,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken || '',
    portalCookies: [...session.portalCookies.entries()],
  })
  const enc = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, enc]).toString('base64url')
}

function decryptSessionToken(token) {
  if (!token) return null
  try {
    const buf = Buffer.from(token, 'base64url')
    const iv = buf.subarray(0, 12)
    const tag = buf.subarray(12, 28)
    const enc = buf.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', TOKEN_KEY, iv)
    decipher.setAuthTag(tag)
    const data = JSON.parse(decipher.update(enc, undefined, 'utf8') + decipher.final('utf8'))
    if (!data?.accessToken || !data?.stationId) return null
    return {
      stationId: String(data.stationId),
      runType: data.runType ?? 0,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken || '',
      portalCookies: new Map(Array.isArray(data.portalCookies) ? data.portalCookies : []),
    }
  } catch {
    return null
  }
}

async function resolveActiveSession(preferredSession) {
  if (preferredSession) return preferredSession
  const first = sessions.values().next().value
  if (first) return first
  const email = process.env.SUNWAYS_EMAIL
  const password = process.env.SUNWAYS_PASSWORD
  const stationId = process.env.SUNWAYS_STATION_ID || '1969676104058744834'
  if (!email || !password) return null
  const envSession = { email, password, stationId: String(stationId), portalCookies: new Map() }
  await login(envSession)
  return envSession
}

function json(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(body))
}

async function requestBody(request) {
  if (request.body && typeof request.body === 'object') return request.body
  if (typeof request.body === 'string') return request.body ? JSON.parse(request.body) : {}
  let text = ''
  for await (const chunk of request) {
    text += chunk
    if (text.length > 262_144) throw new Error('Request body too large')
  }
  return text ? JSON.parse(text) : {}
}

function addPortalCookies(session, response) {
  const values =
    response.headers.getSetCookie?.() ||
    (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : [])
  for (const value of values) {
    const [pair] = value.split(';')
    const index = pair.indexOf('=')
    if (index > 0) session.portalCookies.set(pair.slice(0, index), pair.slice(index + 1))
  }
}

async function portalRequest(session, path, options = {}) {
  const headers = new Headers(options.headers || {})
  if (session?.portalCookies.size) {
    headers.set(
      'Cookie',
      [...session.portalCookies].map(([name, value]) => `${name}=${value}`).join('; '),
    )
  }
  const response = await fetch(`${portal}${path}`, { ...options, headers, redirect: 'manual' })
  if (session) addPortalCookies(session, response)
  return response
}

async function login(session) {
  const encodedEmail = new URLSearchParams({ email: session.email })
  const checked = await portalRequest(session, '/account/v1/user/emailExists', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'Accept-Language': 'en-US',
      timezone: 'Asia/Colombo',
    },
    body: encodedEmail,
  })
  if (!checked.ok) throw new Error('The portal could not validate the email address.')

  // The official client uses Base64(MD5(plain password) rendered as hex text).
  const passwordHash = createHash('md5').update(session.password).digest('hex')
  const password = Buffer.from(passwordHash, 'utf8').toString('base64')
  const auth = await portalRequest(session, '/account/v1/authLogin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Accept-Language': 'en-US',
      token: '',
    },
    body: JSON.stringify({ email: session.email.trim(), password, channel: 1 }),
  })
  const authData = await auth.json().catch(() => null)
  const authState = authData?.data ?? authData
  if (!auth.ok || typeof authState !== 'string' || !authState) {
    throw new Error(authData?.error_description || authData?.msg || 'Sunways login failed.')
  }

  // Exchange PKCE authorization code for the API access token.
  if (!session.portalCookies.size) {
    throw new Error('The portal did not establish an authorization session.')
  }
  const codeVerifier = randomBytes(48).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  const redirectUri = `${portal}/callback`
  const authorize = new URLSearchParams({
    response_type: 'code',
    client_id: 'sunways_portal_pc',
    redirect_uri: redirectUri,
    scope: 'all',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  })
  const authorized = await portalRequest(session, `/account/v1/authorize?${authorize}`)
  const callbackLocation = authorized.headers.get('location')
  const callbackUrl = callbackLocation ? new URL(callbackLocation, portal) : null
  const code = callbackUrl?.searchParams.get('code')
  if (!code) throw new Error('The portal did not return an authorization code.')

  const exchange = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: 'sunways_portal_pc',
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    channel: '1',
  })
  const tokenResponse = await portalRequest(session, '/account/v1/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: exchange,
  })
  const tokenData = await tokenResponse.json().catch(() => null)
  if (!tokenResponse.ok || !tokenData?.access_token) {
    throw new Error(
      tokenData?.msg || tokenData?.error_description || 'The portal did not return an access token.',
    )
  }
  session.accessToken = tokenData.access_token
  session.refreshToken = tokenData.refresh_token || ''
}

function isAuthFailure(response, raw) {
  if (response.status === 401 || response.status === 403) return true
  const code = String(raw?.code || '')
  const msg = String(raw?.msg || raw?.message || '')
  return code.startsWith('auth_') || /session has expired|please log in|token.*expired|unauthorized/i.test(msg)
}

async function refreshAccessToken(session) {
  const body = new URLSearchParams({ grant_type: 'refresh_token' })
  const response = await portalRequest(session, '/account/v1/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  const tokenData = await response.json().catch(() => null)
  if (!response.ok || !tokenData?.access_token) {
    throw new PortalError(
      tokenData?.msg || tokenData?.error_description || 'Session refresh failed.',
      response.status || 401,
      tokenData,
    )
  }
  session.accessToken = tokenData.access_token
  if (tokenData.refresh_token) session.refreshToken = tokenData.refresh_token
  saveSessions()
  return true
}

async function reauthenticate(session) {
  try {
    await refreshAccessToken(session)
    return
  } catch (refreshError) {
    if (session.email && session.password) {
      await login(session)
      saveSessions()
      return
    }
    throw refreshError
  }
}

async function keepalive(session) {
  const headers = () => ({
    token: session.accessToken,
    Authorization: `Bearer ${session.accessToken}`,
    Accept: '*/*',
    'Accept-Language': 'en-US',
    ver: 'pc',
  })

  let response = await portalRequest(session, '/monitor/auth/keepalive', { headers: headers() })
  let raw = await response.json().catch(() => null)
  let refreshed = false

  if (isAuthFailure(response, raw) || raw?.data === false) {
    await reauthenticate(session)
    refreshed = true
    response = await portalRequest(session, '/monitor/auth/keepalive', { headers: headers() })
    raw = await response.json().catch(() => null)
  }

  if (!response.ok || isAuthFailure(response, raw)) {
    throw new PortalError(
      raw?.msg || raw?.message || `Keepalive failed (${response.status}).`,
      401,
      raw,
    )
  }
  saveSessions()
  return { alive: Boolean(raw?.data ?? true), refreshed, raw }
}

async function portalApi(session, path, options = {}) {
  const buildHeaders = () => ({
    token: session.accessToken,
    Authorization: `Bearer ${session.accessToken}`,
    Accept: '*/*',
    'Accept-Language': 'en-US',
    ver: 'pc',
    ...(options.headers || {}),
  })

  let response = await portalRequest(session, path, { ...options, headers: buildHeaders() })
  let raw = await response.json().catch(() => null)

  if (isAuthFailure(response, raw)) {
    await reauthenticate(session)
    response = await portalRequest(session, path, { ...options, headers: buildHeaders() })
    raw = await response.json().catch(() => null)

    // If refresh_token issued a JWT but backend still rejects with auth_*, try full login if credentials exist.
    if (isAuthFailure(response, raw)) {
      if (session.email && session.password) {
        await login(session)
        saveSessions()
        response = await portalRequest(session, path, { ...options, headers: buildHeaders() })
        raw = await response.json().catch(() => null)
      }
      if (isAuthFailure(response, raw)) {
        throw new PortalError(
          raw?.msg || 'Your Sunways session expired. Please sign in again.',
          401,
          raw,
        )
      }
    }
  }

  if (!response.ok) {
    throw new PortalError(
      raw?.msg || raw?.message || `Portal request failed (${response.status}).`,
      response.status,
      raw,
    )
  }
  return { status: response.status, data: raw?.data ?? raw?.result ?? raw, raw }
}

function colomboDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const get = (t) => parts.find((p) => p.type === t)?.value || ''
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    dateStr: `${get('year')}-${get('month')}-${get('day')}`,
    monthStr: `${get('year')}-${get('month')}`,
  }
}

function defaultDateForPeriod(period) {
  const p = colomboDateParts()
  if (period === 'month') return p.monthStr
  if (period === 'year') return p.year
  if (period === 'total') return ''
  return p.dateStr
}

async function live(session) {
  const [overviewRes, basicRes] = await Promise.all([
    portalApi(
      session,
      `/monitor/core/power/station/overview/getSingleStationOverview?id=${encodeURIComponent(session.stationId)}`,
    ),
    portalApi(
      session,
      `/monitor/core/power/station/overview/getBasicInformation?id=${encodeURIComponent(session.stationId)}`,
    ).catch((err) => ({ data: null, raw: { error: err.message } })),
  ])

  const overview = overviewRes.data || {}
  const basic = basicRes.data || {}
  session.runType = overview.runType ?? session.runType ?? 0

  return {
    endpoint: '/monitor/core/power/station/overview/getSingleStationOverview',
    status: overviewRes.status,
    data: { ...basic, ...overview },
    basic,
    raw: { overview: overviewRes.raw, basic: basicRes.raw },
  }
}

async function chart(session, period, requestedDate, tzOffset) {
  const durationType = { day: 1, month: 2, year: 3, total: 4 }[period] || 1
  const date = requestedDate !== null && requestedDate !== undefined ? requestedDate : defaultDateForPeriod(period)
  const timeZoneOffset = String(tzOffset || -new Date().getTimezoneOffset() || 330)

  const buildParams = (curveType) =>
    new URLSearchParams({
      id: session.stationId,
      durationType: String(durationType),
      curveType: String(curveType),
      date: period === 'total' ? '' : date,
      stationType: String(session.runType ?? 0),
      timeZoneOffset,
      isReal: '1',
    })

  // For Day view, fetch both power curves (1000) and battery SOC curve (1001) in parallel.
  const [mainRes, socRes] = await Promise.all([
    portalApi(session, `/monitor/core/power/station/overview/getGridConnectedData?${buildParams(1000)}`),
    period === 'day'
      ? portalApi(
        session,
        `/monitor/core/power/station/overview/getGridConnectedData?${buildParams(1001)}`,
      ).catch(() => null)
      : Promise.resolve(null),
  ])

  const mainCurve = Array.isArray(mainRes.data?.curve) ? mainRes.data.curve : []
  const socCurve = Array.isArray(socRes?.data?.curve) ? socRes.data.curve : []

  let mergedCurve = mainCurve
  if (period === 'day' && socCurve.length) {
    const socByTime = new Map(socCurve.map((pt) => [pt.dateStamp || pt.date, pt.soc]))
    mergedCurve = mainCurve.map((pt) => {
      const key = pt.dateStamp || pt.date
      return socByTime.has(key) ? { ...pt, soc: socByTime.get(key) } : pt
    })
  }

  return {
    period,
    date,
    status: mainRes.status,
    data: {
      ...(mainRes.data || {}),
      curve: mergedCurve,
    },
    raw: { main: mainRes.raw, soc: socRes?.raw || null },
  }
}

async function weather(session, location, timezone) {
  const params = new URLSearchParams({ location, timezone: timezone || 'Asia/Colombo' })
  return portalApi(session, `/monitor/core/power/station/overview/getWeatherInfo?${params}`, {
    method: 'POST',
  })
}

async function devices(session) {
  return portalApi(
    session,
    `/monitor/core/device/getListByStation/${encodeURIComponent(session.stationId)}`,
  )
}

async function deviceInfo(session, deviceId, deviceSn) {
  const [infoRes, cumulativeRes] = await Promise.all([
    portalApi(
      session,
      `/monitor/core/device/getSingleDeviceInfo?id=${encodeURIComponent(deviceId)}`,
    ),
    deviceSn
      ? portalApi(
        session,
        `/monitor/core/cumulative/power/generation/device?deviceSn=${encodeURIComponent(deviceSn)}`,
      ).catch(() => null)
      : Promise.resolve(null),
  ])
  return {
    status: infoRes.status,
    data: {
      ...(infoRes.data || {}),
      cumulative: cumulativeRes?.data || null,
    },
    raw: { info: infoRes.raw, cumulative: cumulativeRes?.raw || null },
  }
}

async function deviceHistory(session, { deviceSn, deviceType, period, date, iecPath, tzOffset }) {
  const timeZoneOffset = Number(tzOffset || -new Date().getTimezoneOffset() || 330)
  const targetDate = date || defaultDateForPeriod(period === 'month' ? 'month' : 'day')

  if (period === 'month') {
    const res = await portalApi(session, '/monitor/core/curve/device/queryBwPowerDayCurve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        deviceSn,
        stationId: session.stationId,
        deviceType: Number(deviceType || 2),
        time: targetDate.slice(0, 7),
        timeZoneOffset,
      }),
    })
    return { period: 'month', date: targetDate.slice(0, 7), curve: res.data?.curve || [], raw: res.raw }
  }

  if (iecPath) {
    const paths = iecPath.split(',').map((s) => s.trim()).filter(Boolean)
    const res = await portalApi(session, '/monitor/core/curve/device/queryRealTimeData', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        deviceSn,
        stationId: session.stationId,
        iecPath: paths,
        time: targetDate,
        timeZoneOffset,
      }),
    })
    const points = Array.isArray(res.data)
      ? res.data.map((pt) => ({ dateStamp: pt.dataTime, ...(pt.data || {}) }))
      : []
    return { period: 'day', date: targetDate, curve: points, raw: res.raw }
  }

  const res = await portalApi(session, '/monitor/core/curve/device/queryBwPowerCurve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({
      deviceSn,
      stationId: session.stationId,
      deviceType: Number(deviceType || 2),
      time: targetDate,
      timeZoneOffset,
    }),
  })
  const points = Array.isArray(res.data?.curve)
    ? res.data.curve.map((pt) => ({ dateStamp: pt.dataTime, ...(pt.data || {}) }))
    : []
  return { period: 'day', date: targetDate, curve: points, raw: res.raw }
}

function serveFile(request, response) {
  const requested = request.url === '/' ? '/index.html' : request.url.split('?')[0]
  const target = normalize(join(process.cwd(), 'dist', requested))
  if (!target.startsWith(join(process.cwd(), 'dist')) || !existsSync(target)) return serveIndex(response)
  const contentType =
    {
      '.html': 'text/html',
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.webmanifest': 'application/manifest+json',
      '.json': 'application/json',
    }[extname(target)] || 'application/octet-stream'
  response.writeHead(200, { 'Content-Type': contentType })
  createReadStream(target).pipe(response)
}

function serveIndex(response) {
  const target = join(process.cwd(), 'dist', 'index.html')
  if (!existsSync(target)) {
    return json(response, 503, { message: 'Build the app first with npm run build.' })
  }
  response.writeHead(200, { 'Content-Type': 'text/html' })
  createReadStream(target).pipe(response)
}

async function handler(request, response) {
  try {
    const reqCookies = cookies(request)
    const sessionId = reqCookies.solar_monitor_session
    let session = sessions.get(sessionId)
    if (!session && reqCookies.solar_monitor_token) {
      session = decryptSessionToken(reqCookies.solar_monitor_token)
      if (session && sessionId) sessions.set(sessionId, session)
    }
    const url = new URL(request.url || '/', 'http://localhost')
    const pathname = url.pathname

    if (request.method === 'GET' && pathname === '/api/session') {
      return json(response, 200, {
        authenticated: Boolean(session),
        stationId: session?.stationId,
      })
    }

    if (request.method === 'POST' && pathname === '/api/session/login') {
      const { email, password, stationId } = await requestBody(request)
      if (!email || !password || !stationId) {
        return json(response, 400, { message: 'Email, password, and station ID are required.' })
      }
      const id = randomUUID()
      const nextSession = { email, password, stationId: String(stationId), portalCookies: new Map() }
      await login(nextSession)
      sessions.set(id, nextSession)
      if (!IS_VERCEL) saveSessions()
      setCookie(response, 'solar_monitor_session', id, SESSION_MAX_AGE)
      setCookie(response, 'solar_monitor_token', encryptSessionToken(nextSession), SESSION_MAX_AGE)
      return json(response, 200, { authenticated: true, stationId: nextSession.stationId })
    }

    if (request.method === 'POST' && pathname === '/api/session/logout') {
      if (sessionId) {
        sessions.delete(sessionId)
        if (!IS_VERCEL) saveSessions()
      }
      setCookie(response, 'solar_monitor_session', '', 0)
      setCookie(response, 'solar_monitor_token', '', 0)
      return json(response, 200, { ok: true })
    }

    if (pathname.startsWith('/api/session/')) {
      if (!session) return json(response, 401, { message: 'Please sign in.' })

      if (request.method === 'GET' && pathname === '/api/session/keepalive') {
        return json(response, 200, { data: await keepalive(session) })
      }

      if (request.method === 'GET' && pathname === '/api/session/live') {
        return json(response, 200, { data: await live(session) })
      }

      if (request.method === 'GET' && pathname === '/api/session/chart') {
        const period = url.searchParams.get('period') || 'day'
        const date = url.searchParams.get('date')
        const tzOffset = url.searchParams.get('tzOffset')
        return json(response, 200, { data: await chart(session, period, date, tzOffset) })
      }

      if (request.method === 'GET' && pathname === '/api/session/weather') {
        const location = url.searchParams.get('location')
        const timezone = url.searchParams.get('timezone') || 'Asia/Colombo'
        if (!location) return json(response, 400, { message: 'Location is required.' })
        return json(response, 200, { data: await weather(session, location, timezone) })
      }

      if (request.method === 'GET' && pathname === '/api/session/weatherapi') {
        const key = process.env.WEATHERAPI_KEY || ''
        if (!key) return json(response, 200, { data: null })
        const q = url.searchParams.get('q') || process.env.WEATHERAPI_LOCATION || 'Manipay,Jaffna,Sri Lanka'
        const wRes = await fetch(
          `https://api.weatherapi.com/v1/forecast.json?${new URLSearchParams({
            key,
            q,
            days: '3',
            aqi: 'no',
            alerts: 'no',
          })}`,
        ).catch(() => null)
        const wJson = wRes && wRes.ok ? await wRes.json().catch(() => null) : null
        return json(response, 200, { data: wJson })
      }

      if (request.method === 'GET' && pathname === '/api/session/devices') {
        return json(response, 200, { data: await devices(session) })
      }

      if (request.method === 'GET' && pathname === '/api/session/device/info') {
        const deviceId = url.searchParams.get('deviceId')
        const deviceSn = url.searchParams.get('deviceSn') || ''
        if (!deviceId) return json(response, 400, { message: 'deviceId is required.' })
        return json(response, 200, { data: await deviceInfo(session, deviceId, deviceSn) })
      }

      if (request.method === 'GET' && pathname === '/api/session/device/history') {
        const deviceSn = url.searchParams.get('deviceSn')
        if (!deviceSn) return json(response, 400, { message: 'deviceSn is required.' })
        return json(response, 200, {
          data: await deviceHistory(session, {
            deviceSn,
            deviceType: url.searchParams.get('deviceType') || '2',
            period: url.searchParams.get('period') || 'day',
            date: url.searchParams.get('date'),
            iecPath: url.searchParams.get('iecPath') || '',
            tzOffset: url.searchParams.get('tzOffset'),
          }),
        })
      }
    }

    if (pathname.startsWith('/api/ml/')) {
      if (!session) return json(response, 401, { message: 'Please sign in.' })
      const mlBase = process.env.ML_SERVICE_URL || 'http://127.0.0.1:8789'
      const targetUrl = `${mlBase}${pathname.replace(/^\/api\/ml/, '')}${url.search}`
      const init = { method: request.method, headers: { 'Content-Type': 'application/json' } }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        init.body = JSON.stringify(await requestBody(request))
      }
      const mlRes = await fetch(targetUrl, init).catch(() => null)
      if (!mlRes) return json(response, 503, { message: 'Solar ML service is not running on port 8789.' })
      const mlData = await mlRes.json().catch(() => null)
      return json(response, mlRes.status, mlData || {})
    }

    if (pathname === '/webhook/whatsapp') {
      if (request.method === 'GET') {
        const mode = url.searchParams.get('hub.mode')
        const token = url.searchParams.get('hub.verify_token')
        const challenge = url.searchParams.get('hub.challenge') || ''
        if (mode === 'subscribe' && token === WHATSAPP_VERIFY_TOKEN) {
          response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
          response.end(challenge)
          return
        }
        return json(response, 403, { message: 'WhatsApp webhook verification failed.' })
      }
      if (request.method === 'POST') {
        const body = await requestBody(request).catch((err) => {
          console.error('[whatsapp webhook body error]', err.message)
          return {}
        })
        const value = body?.entry?.[0]?.changes?.[0]?.value
        const msg = value?.messages?.[0]
        const from = msg?.from
        const text = String(msg?.text?.body || msg?.button?.text || '').trim().toLowerCase()
        console.log('[whatsapp webhook]', { hasMsg: Boolean(msg), from, text })
        if (from && text) {
          const activeSession = await resolveActiveSession(session).catch(() => null)
          const replyText = await handleWhatsAppCommand(text, activeSession, request)
          if (replyText) {
            await sendWhatsAppText(from, replyText).catch((err) =>
              console.error('[whatsapp reply error]', err.message),
            )
          }
        }
        return json(response, 200, { ok: true })
      }
    }

    if (pathname === '/api/cron/ml-watch' && request.method === 'GET') {
      if (process.env.CRON_SECRET && request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
        return json(response, 401, { message: 'Unauthorized cron request.' })
      }
      const activeSession = await resolveActiveSession(session)
      if (!activeSession) return json(response, 401, { message: 'No active Sunways session.' })
      const result = await checkMlAndAlert(activeSession, request)
      return json(response, 200, { ok: true, ...result })
    }

    if (pathname === '/api/cron/ml-train' && request.method === 'GET') {
      if (process.env.CRON_SECRET && request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
        return json(response, 401, { message: 'Unauthorized cron request.' })
      }
      const activeSession = await resolveActiveSession(session)
      if (!activeSession) return json(response, 401, { message: 'No active Sunways session.' })
      const result = await syncAndTrainMl(activeSession, request, 2)
      return json(response, 200, { ok: true, ...result })
    }

    if (pathname === '/api/cron/ml-train-d1' && (request.method === 'POST' || request.method === 'GET')) {
      const secret = process.env.CRON_SECRET || process.env.MIGRATOR_SECRET || ''
      const authHeader = request.headers.authorization || ''
      const cronHeader = request.headers['x-cron-secret'] || ''
      if (secret && authHeader !== `Bearer ${secret}` && cronHeader !== secret) {
        return json(response, 401, { message: 'Unauthorized cron request.' })
      }
      const activeSession = await resolveActiveSession(session)
      if (!activeSession) return json(response, 401, { message: 'No active Sunways session.' })
      const result = await trainFromD1AndSunways(activeSession, request, {
        fromDate: ML_TRAIN_FROM_DATE,
        includeLiveToday: false,
      })
      if (result?.prediction?.model_trained) {
        await savePredictionToD1('auto_nightly', result.prediction).catch(() => false)
      }
      return json(response, 200, { ok: Boolean(result?.prediction?.model_trained), ...result })
    }

    if (pathname === '/api/cron/ml-hourly-adapt' && (request.method === 'POST' || request.method === 'GET')) {
      const secret = process.env.CRON_SECRET || process.env.MIGRATOR_SECRET || ''
      const authHeader = request.headers.authorization || ''
      const cronHeader = request.headers['x-cron-secret'] || ''
      if (secret && authHeader !== `Bearer ${secret}` && cronHeader !== secret) {
        return json(response, 401, { message: 'Unauthorized cron request.' })
      }
      const activeSession = await resolveActiveSession(session)
      if (!activeSession) return json(response, 401, { message: 'No active Sunways session.' })
      const pred = await runHourlyAdaptivePrediction(activeSession, request, { includeGap: true })
      const saved = pred?.model_trained ? await savePredictionToD1('auto_hourly', pred).catch(() => false) : false
      return json(response, 200, { ok: Boolean(pred?.model_trained), saved, data: pred })
    }

    if (pathname === '/api/ml-train-manual' && request.method === 'POST') {
      if (!session) return json(response, 401, { message: 'Please sign in.' })
      const result = await trainFromD1AndSunways(session, request, {
        fromDate: ML_TRAIN_FROM_DATE,
        includeLiveToday: true,
      })
      if (result?.prediction?.model_trained) {
        await savePredictionToD1('manual_train', result.prediction).catch(() => false)
      }
      const whatsappNotify = await sendCentralWhatsAppMessage(
        formatMlTrainWhatsAppMessage('Manual ML Training', result),
      )
      return json(response, 200, { ok: true, ...result, whatsapp_notify: whatsappNotify })
    }

    if (pathname === '/api/ml-sync' && request.method === 'POST') {
      if (!session) return json(response, 401, { message: 'Please sign in.' })
      const body = await requestBody(request).catch(() => ({}))
      const days = Math.max(1, Math.min(14, Number(body?.days || 7)))
      const result = await syncAndTrainMl(session, request, days)
      return json(response, 200, { ok: true, ...result })
    }

    if (pathname === '/api/ml-pv-forecast' && request.method === 'GET') {
      if (!session) return json(response, 401, { message: 'Please sign in.' })
      const pred = await runHourlyAdaptivePrediction(session, request)
      return json(response, 200, { data: pred })
    }

    if (pathname === '/api/ml-predictions' && request.method === 'GET') {
      if (!session) return json(response, 401, { message: 'Please sign in.' })
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 60)))
      const type = url.searchParams.get('type') || ''
      const date = url.searchParams.get('date') || ''
      const rows = await fetchPredictionsFromD1({ limit, type, date })
      let nightly = rows.find((r) => r.trigger_type === 'auto_nightly') || null
      if (!nightly && (type || date)) {
        const nRows = await fetchPredictionsFromD1({ limit: 1, type: 'auto_nightly', date }).catch(() => [])
        nightly = nRows[0] || null
      }
      return json(response, 200, {
        latest: rows[0] || null,
        nightly_baseline: nightly,
        history: rows,
      })
    }

    if (pathname === '/api/cron/edl-outages' && (request.method === 'POST' || request.method === 'GET')) {
      const secret = process.env.CRON_SECRET || process.env.MIGRATOR_SECRET || ''
      const authHeader = request.headers.authorization || ''
      const cronHeader = request.headers['x-cron-secret'] || ''
      if (secret && authHeader !== `Bearer ${secret}` && cronHeader !== secret) {
        return json(response, 401, { message: 'Unauthorized cron request.' })
      }
      const activeSession = await resolveActiveSession(session)
      const result = await syncEdlHomeOutages(activeSession)
      return json(response, 200, result)
    }

    if (pathname === '/api/edl/sync' && request.method === 'POST') {
      const secret = process.env.CRON_SECRET || process.env.MIGRATOR_SECRET || ''
      const authHeader = request.headers.authorization || ''
      const cronHeader = request.headers['x-cron-secret'] || ''
      const hasSecret = secret && (authHeader === `Bearer ${secret}` || cronHeader === secret)
      if (!session && !hasSecret) return json(response, 401, { message: 'Please sign in.' })
      const body = await requestBody(request).catch(() => ({}))
      const activeSession = await resolveActiveSession(session)
      const result = await syncEdlHomeOutages(activeSession, {
        outagesOverride: Array.isArray(body?.interruptions) ? body.interruptions : null,
      })
      return json(response, 200, result)
    }

    if (pathname === '/api/edl/cookie' && request.method === 'POST') {
      if (!session) return json(response, 401, { message: 'Please sign in.' })
      const body = await requestBody(request).catch(() => ({}))
      const cookieStr = String(body?.cookie || '').trim()
      if (!cookieStr) return json(response, 400, { message: 'Missing "cookie" string.' })
      const jar = {}
      for (const part of cookieStr.split(';')) {
        const eq = part.indexOf('=')
        if (eq > 0) jar[part.slice(0, eq).trim()] = part.slice(eq + 1).trim()
      }
      await saveEdlCookiesToD1(jar, 'manual')
      const activeSession = await resolveActiveSession(session)
      const result = await syncEdlHomeOutages(activeSession)
      return json(response, 200, result)
    }

    if (pathname === '/api/edl/outages' && request.method === 'GET') {
      if (!session) return json(response, 401, { message: 'Please sign in.' })
      const [outages, cookieInfo] = await Promise.all([
        fetchEdlOutagesFromD1(60),
        loadEdlCookiesFromD1().catch(() => null),
      ])
      return json(response, 200, {
        acctNo: EDL_ACCT_NO,
        cookie_updated_at: cookieInfo?.updatedAt || null,
        has_cookies: Boolean(cookieInfo?.cookies && Object.keys(cookieInfo.cookies).length),
        outages,
      })
    }

    if (pathname === '/api/cron/whatsapp' && (request.method === 'GET' || request.method === 'POST')) {
      const secret = process.env.CRON_SECRET || process.env.MIGRATOR_SECRET || ''
      const authHeader = request.headers.authorization || ''
      const cronHeader = request.headers['x-cron-secret'] || ''
      if (secret && authHeader !== `Bearer ${secret}` && cronHeader !== secret) {
        return json(response, 401, { message: 'Unauthorized cron request.' })
      }
      const activeSession = await resolveActiveSession(session)
      const text = await buildWhatsAppReport(activeSession, request)
      const result = await sendWhatsAppText(WHATSAPP_TO, text)
      return json(response, 200, { ok: true, result })
    }

    if (pathname === '/api/whatsapp/notify' && request.method === 'POST') {
      const secret = process.env.CRON_SECRET || process.env.MIGRATOR_SECRET || ''
      const authHeader = request.headers.authorization || ''
      const cronHeader = request.headers['x-cron-secret'] || ''
      const hasSecret = secret && (authHeader === `Bearer ${secret}` || cronHeader === secret)
      if (!session && !hasSecret && secret) {
        return json(response, 401, { message: 'Unauthorized WhatsApp notify request.' })
      }
      const body = await requestBody(request).catch(() => ({}))
      const text = String(body?.message || '').trim()
      if (!text) return json(response, 400, { message: 'Missing "message" in request body.' })
      const formatted = body?.title ? `*${body.title}*\n${text}` : text
      const recipient = body?.to ? String(body.to).replace(/[^\d]/g, '') : WHATSAPP_TO
      const notifyRes = await sendCentralWhatsAppMessage(formatted, { to: recipient })
      return json(response, notifyRes.ok || notifyRes.skipped ? 200 : 502, notifyRes)
    }

    if (pathname === '/api/whatsapp/report' && request.method === 'GET') {
      const activeSession = await resolveActiveSession(session)
      const text = await buildWhatsAppReport(activeSession, request)
      return json(response, 200, {
        callbackPath: '/webhook/whatsapp',
        verifyToken: WHATSAPP_VERIFY_TOKEN,
        schedule: ['12:00', '17:00', '20:00'],
        configured: Boolean(WHATSAPP_ACCESS_TOKEN && WHATSAPP_PHONE_NUMBER_ID && WHATSAPP_TO),
        report: text,
      })
    }

    if ((pathname === '/api/whatsapp/send-test' || pathname === '/api/whatsapp/send') && request.method === 'POST') {
      const body = await requestBody(request).catch(() => ({}))
      const activeSession = await resolveActiveSession(session)
      const text = await buildWhatsAppReport(activeSession, request)
      const recipient = (body?.to || WHATSAPP_TO).replace(/[^\d]/g, '')
      const result = await sendWhatsAppText(recipient, text)
      return json(response, 200, { ok: true, result, report: text })
    }

    serveFile(request, response)
  } catch (error) {
    json(response, error instanceof PortalError ? error.status : 502, {
      message: error instanceof Error ? error.message : 'Portal request failed.',
      raw: error instanceof PortalError ? error.raw : null,
    })
  }
}

export default handler

if (!IS_VERCEL) {
  createServer(handler).listen(port, '127.0.0.1', () => {
    console.log(`Solar Monitor is running at http://localhost:${port}`)
  })
}

function resolveMlBase(request) {
  if (process.env.ML_SERVICE_URL) return process.env.ML_SERVICE_URL.replace(/\/$/, '')
  if (IS_VERCEL) {
    const host = request?.headers?.host || process.env.VERCEL_URL
    if (host) return `https://${host}/api/ml`
  }
  return 'http://127.0.0.1:8789'
}

async function fetchWeatherApi() {
  const key = process.env.WEATHERAPI_KEY || ''
  if (!key) return null
  const q = process.env.WEATHERAPI_LOCATION || 'Manipay,Jaffna,Sri Lanka'
  try {
    const res = await fetch(
      `https://api.weatherapi.com/v1/forecast.json?${new URLSearchParams({
        key,
        q,
        days: '1',
        aqi: 'no',
        alerts: 'no',
      })}`,
    )
    if (!res.ok) return null
    const jsonData = await res.json()
    const cur = jsonData?.current || {}
    return {
      location: jsonData?.location?.name
        ? `${jsonData.location.name}, ${jsonData.location.region || jsonData.location.country || ''}`.trim()
        : q,
      condition: cur?.condition?.text || '',
      tempC: Number(cur?.temp_c ?? 0),
      humidity: Number(cur?.humidity ?? 0),
      cloudPct: Number(cur?.cloud ?? 0),
      precipMm: Number(cur?.precip_mm ?? 0),
      uv: Number(cur?.uv ?? 0),
      isDay: Boolean(cur?.is_day),
    }
  } catch {
    return null
  }
}

let lastMlAlertKey = ''
let lastMlAlertAt = 0

async function ingestLiveToMl(activeSession, request) {
  const mlBase = resolveMlBase(request)
  const [liveRes, dayRes, monthRes, devRes, wx] = await Promise.all([
    live(activeSession).catch(() => null),
    chart(activeSession, 'day', defaultDateForPeriod('day'), 330).catch(() => null),
    chart(activeSession, 'month', defaultDateForPeriod('month'), 330).catch(() => null),
    devices(activeSession).catch(() => null),
    fetchWeatherApi(),
  ])
  const d = liveRes?.data || {}
  const devList = Array.isArray(devRes?.data) ? devRes.data : []
  let activeMode = 'General Mode'
  let model = 'STH-5KTL-LS-P'
  if (devList[0]?.id) {
    model = devList[0].modeltype || model
    const dInfo = await deviceInfo(activeSession, String(devList[0].id), devList[0].deviceSn || '').catch(() => null)
    const rawMode = dInfo?.data?.hybirdWorkModeStr || dInfo?.data?.hybirdWorkMode
    if (rawMode) activeMode = String(rawMode).replace(/\u00a0/g, ' ').trim()
  }
  const dayNum = Number(colomboDateParts().day)
  const monthCurve = Array.isArray(monthRes?.data?.curve) ? monthRes.data.curve : []
  const todayEnergy = monthCurve.find((e) => Number(e.date) === dayNum) || {}

  const ingestPayload = {
    timestamp: new Date().toISOString(),
    stationId: activeSession.stationId,
    stationName: d.name || '',
    timezone: 'Asia/Colombo',
    live: {
      pacW: Number(d.pac ?? 0),
      pLoadW: Number(d.pLoad ?? 0),
      batteryPW: Number(d.batteryP ?? 0),
      pmeterTotalW: Number(d.pmeterTotal ?? 0),
      totalBackupPowerW: Number(d.totalBackupPower ?? 0),
      soc: Number(d.soc ?? 0),
      eDayKwh: Number(d.eDay ?? 0),
      eTotalKwh: Number(d.eTotal ?? 0),
      allInverterOffline: Boolean(d.allInverterOffline),
      runType: Number(d.runType ?? 0),
    },
    device: { model, hybirdWorkMode: activeMode },
    dailyEnergy: {
      eTotalKwh: Number(todayEnergy.eTotal ?? 0),
      eSellKwh: Number(todayEnergy.eSell ?? 0),
      eBuyKwh: Number(todayEnergy.eBuy ?? 0),
      loadKwh: Number(todayEnergy.load ?? 0),
      trueChargingKwh: Number(todayEnergy.batteryDischarge ?? 0),
      trueDischargingKwh: Number(todayEnergy.batteryCharge ?? 0),
    },
    weather: wx,
    dayCurve: (dayRes?.data?.curve || []).map((pt) => ({
      dateStamp: pt.dateStamp || pt.date,
      batteryKw: Number(pt.battery ?? 0),
      soc: pt.soc !== undefined && pt.soc !== null ? Number(pt.soc) : null,
    })),
  }

  return fetch(`${mlBase}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ingestPayload),
  }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
}

async function checkMlAndAlert(activeSession, request) {
  const mlBase = resolveMlBase(request)
  let statusRes = await fetch(`${mlBase}/status`, { signal: AbortSignal.timeout(2500) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)

  let mlReport = null
  if (!statusRes || statusRes.status === 'WAITING_FOR_DATA' || (statusRes.sample_count || 0) < 10) {
    const synced = await syncAndTrainMl(activeSession, request, 7).catch(() => null)
    mlReport = synced?.status || null
  } else {
    mlReport = await ingestLiveToMl(activeSession, request)
  }

  if (!mlReport) return { status: 'ML_OFFLINE', alerted: false }
  const isIssue = mlReport.status === 'WARNING' || mlReport.status === 'ALERT'
  const warnings = mlReport.mode_check?.warnings || []
  const alertKey = `${mlReport.status}|${warnings.join(';')}|${mlReport.soc_verification?.soc_status || ''}`
  const now = Date.now()
  let alerted = false

  if (isIssue && (alertKey !== lastMlAlertKey || now - lastMlAlertAt > 30 * 60_000) && WHATSAPP_TO) {
    const sl = colomboDateParts()
    const lines = [
      `*⚠️ Solar Monitor ML ${mlReport.status}*`,
      `Time: ${sl.dateStr} ${sl.hour}:${sl.minute} (SL Time)`,
      `Mode: *${mlReport.active_mode}* (${mlReport.mode_check?.compliant ? 'Compliant' : 'Non-Compliant'})`,
      ...warnings.map((w) => `• ${w}`),
      mlReport.soc_verification
        ? `• 16 kWh SOC: ${mlReport.soc_verification.reported_soc_pct}% vs ${mlReport.soc_verification.calculated_soc_pct}% (${mlReport.soc_verification.soc_status})`
        : null,
      mlReport.weather_pv_check
        ? `• Weather PV: ${mlReport.weather_pv_check.pv_health} (${mlReport.weather_pv_check.condition}, ${mlReport.weather_pv_check.cloud_pct}% cloud)`
        : null,
      mlReport.insights?.recommendations?.[0] ? `• Action: ${mlReport.insights.recommendations[0]}` : null,
    ].filter(Boolean)
    await sendWhatsAppText(WHATSAPP_TO, lines.join('\n')).catch(() => null)
    lastMlAlertKey = alertKey
    lastMlAlertAt = now
    alerted = true
  }

  return {
    status: mlReport.status,
    alerted,
    warnings,
    soc_status: mlReport.soc_verification?.soc_status || null,
    pv_health: mlReport.weather_pv_check?.pv_health || null,
  }
}

async function handleWhatsAppCommand(text, activeSession, request) {
  const sl = colomboDateParts()
  if (/^(hi|hello|help|\?|menu|commands)$/.test(text)) {
    return [
      `*Solar Monitor — WhatsApp Commands*`,
      `• *report* — Full Health, Live, Today & Month report`,
      `• *weather* — Live Manipay weather, cloud, rain & PV check`,
      `• *live* — Quick live PV, Load, Battery & Grid snapshot`,
      `• *battery* — SOC %, 16 kWh check & runtime to DOD`,
      `• *mode* — Active inverter mode, ML prediction & tips`,
    ].join('\n')
  }

  if (/weather|wether|cloud|rain/.test(text)) {
    const [wx, liveRes] = await Promise.all([
      fetchWeatherApi(),
      activeSession ? live(activeSession).catch(() => null) : Promise.resolve(null),
    ])
    const mlBase = resolveMlBase(request)
    const mlRes = await fetch(`${mlBase}/status`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    const d = liveRes?.data || {}
    if (!wx) return `WeatherAPI data unavailable right now. Live PV: ${d.pac ?? 0} ${d.pacUnit || 'W'}.`
    return [
      `*Manipay, Jaffna — Live Weather & PV*`,
      `Time: ${sl.dateStr} ${sl.hour}:${sl.minute} (SL Time)`,
      `• Condition: *${wx.condition}* (${wx.tempC}°C, ${wx.humidity}% RH)`,
      `• Cloud: ${wx.cloudPct}% | Rain: ${wx.precipMm} mm | UV: ${wx.uv}`,
      `• Live PV: ${d.pac ?? 0} ${d.pacUnit || 'W'}`,
      mlRes?.weather_pv_check
        ? `• PV Check: *${mlRes.weather_pv_check.pv_health}* (Exp ${mlRes.weather_pv_check.weather_expected_pv_w} W)`
        : null,
    ].filter(Boolean).join('\n')
  }

  if (/battery|soc|dod/.test(text)) {
    const [liveRes, mlRes] = await Promise.all([
      activeSession ? live(activeSession).catch(() => null) : Promise.resolve(null),
      fetch(`${resolveMlBase(request)}/status`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ])
    const d = liveRes?.data || {}
    const socV = mlRes?.soc_verification
    const ins = mlRes?.insights
    return [
      `*Battery Status (16 kWh Pylon-LV)*`,
      `• Live SOC: *${d.soc ?? socV?.reported_soc_pct ?? '—'}%* | Power: ${d.batteryP ?? 0} ${d.batteryPUnit || 'W'}`,
      socV ? `• 16 kWh Check: ${socV.reported_soc_pct}% vs ${socV.calculated_soc_pct}% (*${socV.soc_status}*)` : null,
      socV ? `• Today Chg/Dis: ${socV.true_charging_kwh} / ${socV.true_discharging_kwh} kWh` : null,
      ins?.hours_to_dod != null ? `• Runtime to ${socV?.dod_floor_pct ?? 20}% DOD: *~${ins.hours_to_dod} hrs* (${ins.usable_kwh_remaining} kWh usable)` : null,
    ].filter(Boolean).join('\n')
  }

  if (/^(live|power|now)$/.test(text)) {
    const liveRes = activeSession ? await live(activeSession).catch(() => null) : null
    const d = liveRes?.data || {}
    return [
      `*Live Power (${sl.hour}:${sl.minute} SL Time)*`,
      `• PV: ${d.pac ?? 0} ${d.pacUnit || 'W'} | Load: ${d.pLoad ?? 0} ${d.pLoadUnit || 'W'}`,
      `• Battery: ${d.soc ?? '—'}% (${d.batteryP ?? 0} ${d.batteryPUnit || 'W'})`,
      `• Grid: ${d.pmeterTotal ?? 0} ${d.pmeterTotalUnit || 'W'} | E-today: ${d.eDay ?? '—'} ${d.eDayUnit || 'kWh'}`,
    ].join('\n')
  }

  if (/mode|inverter|ml/.test(text)) {
    const mlRes = await fetch(`${resolveMlBase(request)}/status`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    if (!mlRes) return 'ML service is currently offline.'
    return [
      `*Inverter Mode & ML Status*`,
      `• Status: *${mlRes.status}* | Active Mode: *${mlRes.active_mode}*`,
      mlRes.ml_prediction?.predicted_mode
        ? `• ML Classifier: ${mlRes.ml_prediction.predicted_mode} (${Math.round((mlRes.ml_prediction.mode_confidence || 0) * 100)}%)`
        : null,
      `• Samples: ${mlRes.sample_count} | ${mlRes.shading_window?.note || ''}`,
      mlRes.insights?.recommendations?.[0] ? `• Note: ${mlRes.insights.recommendations[0]}` : null,
    ].filter(Boolean).join('\n')
  }

  if (/report|status|health|solar|all/.test(text)) {
    return buildWhatsAppReport(activeSession, request)
  }

  return `Unknown command. Reply *help* for commands (*report*, *weather*, *live*, *battery*, *mode*).`
}

async function fetchWeatherHistoryDay(dateStr) {
  const key = process.env.WEATHERAPI_KEY || ''
  if (!key) return []
  const q = process.env.WEATHERAPI_LOCATION || 'Manipay,Jaffna,Sri Lanka'
  try {
    const res = await fetch(
      `https://api.weatherapi.com/v1/history.json?${new URLSearchParams({ key, q, dt: dateStr })}`,
    )
    if (!res.ok) return []
    const jsonData = await res.json()
    return jsonData?.forecast?.forecastday?.[0]?.hour || []
  } catch {
    return []
  }
}

const CF_WORKER_URL = (process.env.CF_WORKER_URL || 'https://manipay-weather-d1-sync.arushan-offic.workers.dev').replace(/\/+$/, '')
const SITE_LAT_DEG = process.env.SITE_LAT_DEG || '9.7269'
const SITE_LNG_DEG = process.env.SITE_LNG_DEG || '79.9917'
const PV_TILT_DEG = process.env.PV_TILT_DEG || '8'
const PV_AZIMUTH_COMPASS_DEG = Number(process.env.PV_AZIMUTH_DEG || '315')
const OPEN_METEO_AZIMUTH = String(((PV_AZIMUTH_COMPASS_DEG - 180 + 540) % 360) - 180)
const ML_TRAIN_FROM_DATE = process.env.ML_TRAIN_FROM_DATE || '2026-11-23'

function cfHeaders() {
  const headers = { 'Content-Type': 'application/json' }
  if (process.env.MIGRATOR_SECRET) {
    headers['x-cron-secret'] = process.env.MIGRATOR_SECRET
  }
  return headers
}

async function fetchOpenMeteoForecastHours(pastDays = 2, forecastDays = 2) {
  const byDateHour = new Map()
  try {
    const params = new URLSearchParams({
      latitude: SITE_LAT_DEG,
      longitude: SITE_LNG_DEG,
      tilt: PV_TILT_DEG,
      azimuth: OPEN_METEO_AZIMUTH,
      hourly: [
        'temperature_2m',
        'relative_humidity_2m',
        'precipitation',
        'cloud_cover',
        'cloud_cover_low',
        'cloud_cover_mid',
        'cloud_cover_high',
        'wind_speed_10m',
        'shortwave_radiation',
        'global_tilted_irradiance',
        'terrestrial_radiation',
        'direct_radiation',
        'diffuse_radiation',
        'sunshine_duration',
        'is_day',
      ].join(','),
      timezone: 'Asia/Colombo',
      past_days: String(pastDays),
      forecast_days: String(forecastDays),
    })
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`)
    if (!res.ok) return byDateHour
    const data = await res.json()
    const h = data?.hourly || {}
    const times = h.time || []
    for (let i = 0; i < times.length; i += 1) {
      const dateHour = String(times[i] || '').replace('T', ' ').slice(0, 13) + ':00'
      const hr = Number(dateHour.slice(11, 13))
      const sw = Number(h.shortwave_radiation?.[i] ?? 0)
      byDateHour.set(dateHour, {
        date_hour: dateHour,
        hour: hr,
        temp_c: Number(h.temperature_2m?.[i] ?? 28),
        humidity: Number(h.relative_humidity_2m?.[i] ?? 75),
        precip_mm: Number(h.precipitation?.[i] ?? 0),
        cloud_pct: Number(h.cloud_cover?.[i] ?? 0),
        cloud_cover_low: Number(h.cloud_cover_low?.[i] ?? h.cloud_cover?.[i] ?? 0),
        cloud_cover_mid: Number(h.cloud_cover_mid?.[i] ?? h.cloud_cover?.[i] ?? 0),
        cloud_cover_high: Number(h.cloud_cover_high?.[i] ?? h.cloud_cover?.[i] ?? 0),
        wind_speed_10m: Number(h.wind_speed_10m?.[i] ?? 0),
        shortwave_radiation: sw,
        global_tilted_irradiance: Number(h.global_tilted_irradiance?.[i] ?? sw),
        terrestrial_radiation: Number(h.terrestrial_radiation?.[i] ?? 1000),
        direct_radiation: Number(h.direct_radiation?.[i] ?? 0),
        diffuse_radiation: Number(h.diffuse_radiation?.[i] ?? 0),
        sunshine_duration: Number(h.sunshine_duration?.[i] ?? 0),
        is_day: Boolean(h.is_day?.[i] ?? (hr >= 6 && hr <= 18)),
      })
    }
  } catch {
    // ignore Open-Meteo transient failure
  }
  return byDateHour
}

async function fetchWeatherForecastHours(days = 2) {
  const key = process.env.WEATHERAPI_KEY || ''
  const q = process.env.WEATHERAPI_LOCATION || 'Manipay,Jaffna,Sri Lanka'
  const [omMap, waJson] = await Promise.all([
    fetchOpenMeteoForecastHours(0, days + 2),
    key
      ? fetch(
          `https://api.weatherapi.com/v1/forecast.json?${new URLSearchParams({ key, q, days: String(days), aqi: 'no', alerts: 'no' })}`,
        )
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      : Promise.resolve(null),
  ])

  const fdays = waJson?.forecast?.forecastday || []
  if (fdays.length > 0) {
    return fdays.flatMap((fd) =>
      (fd.hour || []).map((h) => {
        const dateHour = String(h.time || '').slice(0, 13) + ':00'
        const om = omMap.get(dateHour)
        const sw = om?.shortwave_radiation ?? 0
        return {
          date_hour: dateHour,
          hour: Number(String(h.time || '').slice(11, 13)),
          cloud_pct: Number(h.cloud ?? om?.cloud_pct ?? 0),
          cloud_cover_low: om?.cloud_cover_low ?? Number(h.cloud ?? 0),
          cloud_cover_mid: om?.cloud_cover_mid ?? Number(h.cloud ?? 0),
          cloud_cover_high: om?.cloud_cover_high ?? Number(h.cloud ?? 0),
          wind_speed_10m: om?.wind_speed_10m ?? Number(h.wind_kph ?? 0) / 3.6,
          shortwave_radiation: sw,
          global_tilted_irradiance: om?.global_tilted_irradiance ?? sw,
          terrestrial_radiation: om?.terrestrial_radiation ?? 1000,
          direct_radiation: om?.direct_radiation ?? 0,
          diffuse_radiation: om?.diffuse_radiation ?? 0,
          sunshine_duration: om?.sunshine_duration ?? 0,
          humidity: Number(h.humidity ?? om?.humidity ?? 75),
          precip_mm: Number(h.precip_mm ?? om?.precip_mm ?? 0),
          temp_c: Number(h.temp_c ?? om?.temp_c ?? 28),
          uv: Number(h.uv ?? 0),
          is_day: Boolean(h.is_day),
        }
      }),
    )
  }
  return Array.from(omMap.values()).map((om) => ({ ...om, uv: om.shortwave_radiation / 100 }))
}

async function fetchD1All(fromDate = '2026-11-23') {
  const res = await fetch(`${CF_WORKER_URL}/d1/all?from=${encodeURIComponent(fromDate)}`, {
    headers: cfHeaders(),
  })
  if (!res.ok) {
    throw new Error(`Cloudflare D1 /d1/all failed (${res.status})`)
  }
  return res.json()
}

async function restoreModelFromD1(mlBase) {
  const res = await fetch(`${CF_WORKER_URL}/d1/model?name=hourly_pv_ensemble`, {
    headers: cfHeaders(),
  })
  if (!res.ok) return false
  const data = await res.json().catch(() => null)
  let state = data?.state || null
  if (!state && data?.model?.state_json) {
    state = typeof data.model.state_json === 'string'
      ? JSON.parse(data.model.state_json)
      : data.model.state_json
  }
  if (!state?.model_trained) return false
  const imp = await fetch(`${mlBase}/pv-forecast/import-model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state }),
  })
  return imp.ok
}

async function runHourlyAdaptivePrediction(activeSession, request, { includeGap = false } = {}) {
  const sl = colomboDateParts()
  const todayStr = sl.dateStr
  const curHour = Number(sl.hour)
  const yesterdayStr = colomboDateParts(new Date(Date.now() - 86_400_000)).dateStr

  const [forecastHours, todayChartRes, yestChartRes] = await Promise.all([
    fetchWeatherForecastHours(2),
    chart(activeSession, 'day', todayStr, 330).catch(() => null),
    includeGap ? chart(activeSession, 'day', yesterdayStr, 330).catch(() => null) : Promise.resolve(null),
  ])
  const todayActualHours = extractCompletedHourlyPv(todayChartRes?.data?.curve || [])
  const mlBase = resolveMlBase(request)

  const predictReq = () =>
    fetch(`${mlBase}/pv-forecast/predict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forecast_hours: forecastHours, today_actual_hours: todayActualHours }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)

  let pred = await predictReq()
  if (!pred || !pred.model_trained) {
    const restored = await restoreModelFromD1(mlBase).catch(() => false)
    if (restored) {
      pred = await predictReq()
    }
  }

  if (includeGap && pred?.model_trained) {
    try {
      const omPastMap = await fetchOpenMeteoForecastHours(2, 1)
      const gapSamples = []
      const curDateHour = `${todayStr} ${String(curHour).padStart(2, '0')}:00`
      for (const [dateStr, chartRes] of [
        [yesterdayStr, yestChartRes],
        [todayStr, todayChartRes],
      ]) {
        const curve = chartRes?.data?.curve || []
        const pvByHour = new Map()
        const socByHour = new Map()
        for (const pt of curve) {
          const ts = String(pt.dateStamp || pt.date || '')
          let hr = null
          if (/^\d{10,13}$/.test(ts)) {
            hr = Number(colomboDateParts(new Date(ts.length === 10 ? Number(ts) * 1000 : Number(ts))).hour)
          } else {
            const m = ts.match(/(\d{2}):\d{2}/)
            if (m) hr = Number(m[1])
          }
          if (hr === null || !Number.isFinite(hr)) continue
          if (dateStr === todayStr && hr >= curHour) continue
          if (!pvByHour.has(hr)) pvByHour.set(hr, [])
          pvByHour.get(hr).push(Number(pt.power ?? 0))
          if (pt.soc !== undefined && pt.soc !== null && Number.isFinite(Number(pt.soc))) {
            if (!socByHour.has(hr)) socByHour.set(hr, [])
            socByHour.get(hr).push(Number(pt.soc))
          }
        }
        for (const [hr, vals] of pvByHour.entries()) {
          const dh = `${dateStr} ${String(hr).padStart(2, '0')}:00`
          if (dh > curDateHour) continue
          const om = omPastMap.get(dh)
          if (!om || !vals.length) continue
          const avgPvKw = vals.reduce((a, b) => a + b, 0) / vals.length
          const socVals = socByHour.get(hr) || []
          const avgSoc = socVals.length ? socVals.reduce((a, b) => a + b, 0) / socVals.length : null
          if (avgSoc !== null && avgSoc >= 98 && (om.shortwave_radiation ?? 0) >= 400 && avgPvKw < 1.5) continue
          gapSamples.push({
            ...om,
            uv: om.shortwave_radiation / 100,
            actual_pv_kw: Number(avgPvKw.toFixed(3)),
          })
        }
      }
      if (gapSamples.length > 0) {
        const gapTrainRes = await fetch(`${mlBase}/pv-forecast/train`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            samples: gapSamples,
            forecast_hours: forecastHours,
            today_actual_hours: todayActualHours,
          }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
        if (gapTrainRes?.prediction?.model_trained) {
          pred = gapTrainRes.prediction
          await saveModelToD1(mlBase).catch(() => false)
        }
      }
    } catch {
      // keep existing pred if gap fetch transiently fails
    }
  }

  if (!pred || !pred.model_trained) {
    const trained = await trainFromD1AndSunways(activeSession, request, {
      fromDate: ML_TRAIN_FROM_DATE,
      includeLiveToday: true,
    }).catch(() => null)
    if (trained?.prediction) pred = trained.prediction
  }
  return pred || { model_trained: false, unavailable_reason: 'Solar ML service is offline or unreachable.' }
}

async function savePredictionToD1(triggerType, pred) {
  const sl = colomboDateParts()
  const res = await fetch(`${CF_WORKER_URL}/d1/predictions`, {
    method: 'POST',
    headers: cfHeaders(),
    body: JSON.stringify({
      trigger_type: triggerType,
      sl_date: sl.dateStr,
      sl_hour: Number(sl.hour),
      today_date: pred.today_date || sl.dateStr,
      today_predicted_kwh: pred.today_predicted_kwh ?? null,
      tomorrow_date: pred.tomorrow_date || '',
      tomorrow_predicted_kwh: pred.tomorrow_predicted_kwh ?? null,
      calibration_factor: pred.calibration_factor ?? 1.0,
      accuracy_pct: pred.accuracy_pct ?? null,
      mae_kw: pred.mae_kw ?? null,
      training_days: pred.training_days ?? null,
      hourly_sample_count: pred.hourly_sample_count ?? null,
      today_hourly: pred.today_hourly || [],
      tomorrow_hourly: pred.tomorrow_hourly || [],
    }),
  })
  return res.ok
}

async function fetchPredictionsFromD1({ limit = 60, type = '', date = '' } = {}) {
  const params = new URLSearchParams({ limit: String(limit) })
  if (type) params.set('type', type)
  if (date) params.set('date', date)
  const res = await fetch(`${CF_WORKER_URL}/d1/predictions?${params}`, {
    headers: cfHeaders(),
  })
  if (!res.ok) return []
  const data = await res.json().catch(() => null)
  return (data?.predictions || []).map((r) => ({
    ...r,
    today_hourly: typeof r.today_hourly_json === 'string' ? JSON.parse(r.today_hourly_json || '[]') : [],
    tomorrow_hourly: typeof r.tomorrow_hourly_json === 'string' ? JSON.parse(r.tomorrow_hourly_json || '[]') : [],
  }))
}

async function saveModelToD1(mlBase) {
  try {
    const exp = await fetch(`${mlBase}/pv-forecast/export-model`)
    if (!exp.ok) return false
    const state = await exp.json()
    if (!state?.model_trained) return false
    const res = await fetch(`${CF_WORKER_URL}/d1/model`, {
      method: 'POST',
      headers: cfHeaders(),
      body: JSON.stringify({ model_name: 'hourly_pv_ensemble', state_json: JSON.stringify(state) }),
    })
    return res.ok
  } catch {
    return false
  }
}

function listDatesBetween(fromDate, toDate) {
  const dates = []
  let cur = new Date(`${fromDate}T00:00:00Z`)
  const end = new Date(`${toDate}T00:00:00Z`)
  while (cur <= end) {
    dates.push(cur.toISOString().slice(0, 10))
    cur = new Date(cur.getTime() + 86_400_000)
  }
  return dates
}

async function trainFromD1AndSunways(activeSession, request, { fromDate = ML_TRAIN_FROM_DATE, includeLiveToday = true } = {}) {
  const mlBase = resolveMlBase(request)
  const sl = colomboDateParts()
  const todayStr = sl.dateStr
  const curHour = Number(sl.hour)
  const curDateHour = `${todayStr} ${String(curHour).padStart(2, '0')}:00`

  const d1 = await fetchD1All(fromDate)
  const wxByDateHour = new Map()
  for (const wh of d1.weather_hourly || []) {
    wxByDateHour.set(wh.date_hour, {
      date_hour: wh.date_hour,
      hour: Number(wh.hour),
      cloud_pct: Number(wh.cloud ?? 0),
      precip_mm: Number(wh.precip_mm ?? 0),
      temp_c: Number(wh.temp_c ?? 28),
      humidity: Number(wh.humidity ?? 75),
      uv: Number(wh.uv ?? 0),
      is_day: Boolean(wh.is_day),
    })
  }
  for (const om of d1.weather_openmeteo_hourly || []) {
    const existing = wxByDateHour.get(om.date_hour) || {
      date_hour: om.date_hour,
      hour: Number(om.hour),
      cloud_pct: Number(om.cloud_cover ?? 0),
      precip_mm: Number(om.precipitation ?? 0),
      temp_c: Number(om.temperature_2m ?? 28),
      humidity: Number(om.relative_humidity_2m ?? 75),
      uv: Number(om.shortwave_radiation ?? 0) / 100,
      is_day: Boolean(om.is_day),
    }
    wxByDateHour.set(om.date_hour, {
      ...existing,
      cloud_cover_low: Number(om.cloud_cover_low ?? existing.cloud_pct ?? 0),
      cloud_cover_mid: Number(om.cloud_cover_mid ?? existing.cloud_pct ?? 0),
      cloud_cover_high: Number(om.cloud_cover_high ?? existing.cloud_pct ?? 0),
      wind_speed_10m: Number(om.wind_speed_10m ?? 0),
      shortwave_radiation: Number(om.shortwave_radiation ?? 0),
      global_tilted_irradiance: Number(om.shortwave_radiation ?? 0),
      terrestrial_radiation: Number(om.terrestrial_radiation ?? 1000),
      direct_radiation: Number(om.direct_radiation ?? 0),
      diffuse_radiation: Number(om.diffuse_radiation ?? 0),
      sunshine_duration: Number(om.sunshine_duration ?? 0),
      humidity: Number(om.relative_humidity_2m ?? existing.humidity ?? 75),
    })
  }

  // Hybrid rule: on Manual Train or Live Intraday adaptation, fetch live gap data
  // between the last D1 date and current Colombo triggered hour.
  if (includeLiveToday) {
    const key = process.env.WEATHERAPI_KEY || ''
    const q = process.env.WEATHERAPI_LOCATION || 'Manipay,Jaffna,Sri Lanka'
    const [omPastMap, waLive] = await Promise.all([
      fetchOpenMeteoForecastHours(2, 1),
      key
        ? fetch(
            `https://api.weatherapi.com/v1/forecast.json?${new URLSearchParams({ key, q, days: '2', aqi: 'no', alerts: 'no' })}`,
          )
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : Promise.resolve(null),
    ])
    for (const fd of waLive?.forecast?.forecastday || []) {
      for (const h of fd.hour || []) {
        const dh = String(h.time || '').slice(0, 13) + ':00'
        if (dh > curDateHour) continue
        if (!wxByDateHour.has(dh) || dh.startsWith(todayStr)) {
          const om = omPastMap.get(dh)
          wxByDateHour.set(dh, {
            date_hour: dh,
            hour: Number(String(h.time || '').slice(11, 13)),
            cloud_pct: Number(h.cloud ?? om?.cloud_pct ?? 0),
            cloud_cover_low: om?.cloud_cover_low ?? Number(h.cloud ?? 0),
            cloud_cover_mid: om?.cloud_cover_mid ?? Number(h.cloud ?? 0),
            cloud_cover_high: om?.cloud_cover_high ?? Number(h.cloud ?? 0),
            wind_speed_10m: om?.wind_speed_10m ?? Number(h.wind_kph ?? 0) / 3.6,
            shortwave_radiation: om?.shortwave_radiation ?? 0,
            global_tilted_irradiance: om?.global_tilted_irradiance ?? om?.shortwave_radiation ?? 0,
            terrestrial_radiation: om?.terrestrial_radiation ?? 1000,
            direct_radiation: om?.direct_radiation ?? 0,
            diffuse_radiation: om?.diffuse_radiation ?? 0,
            sunshine_duration: om?.sunshine_duration ?? 0,
            humidity: Number(h.humidity ?? om?.humidity ?? 75),
            precip_mm: Number(h.precip_mm ?? om?.precip_mm ?? 0),
            temp_c: Number(h.temp_c ?? om?.temp_c ?? 28),
            uv: Number(h.uv ?? 0),
            is_day: Boolean(h.is_day),
          })
        }
      }
    }
    for (const [dh, om] of omPastMap.entries()) {
      if (dh <= curDateHour && !wxByDateHour.has(dh)) {
        wxByDateHour.set(dh, { ...om, uv: om.shortwave_radiation / 100 })
      }
    }
  }

  const dates = listDatesBetween(fromDate, todayStr)
  const dayCurvesMap = new Map()
  const batchSize = 4
  for (let i = 0; i < dates.length; i += batchSize) {
    const batch = dates.slice(i, i + batchSize)
    const curves = await Promise.all(
      batch.map((dateStr) =>
        chart(activeSession, 'day', dateStr, 330)
          .then((r) => ({ dateStr, curve: r?.data?.curve || [] }))
          .catch(() => ({ dateStr, curve: [] })),
      ),
    )
    for (const { dateStr, curve } of curves) {
      dayCurvesMap.set(dateStr, curve)
    }
  }

  const samples = []
  let curtailedSkipped = 0
  for (const dateStr of dates) {
    const curve = dayCurvesMap.get(dateStr) || []
    if (!curve.length) continue
    const pvByHour = new Map()
    const socByHour = new Map()
    for (const pt of curve) {
      const ts = String(pt.dateStamp || pt.date || '')
      let hr = null
      if (/^\d{10,13}$/.test(ts)) {
        const dt = new Date(ts.length === 10 ? Number(ts) * 1000 : Number(ts))
        hr = Number(colomboDateParts(dt).hour)
      } else {
        const m = ts.match(/(\d{2}):\d{2}/)
        if (m) hr = Number(m[1])
      }
      if (hr === null || !Number.isFinite(hr)) continue
      if (dateStr === todayStr && hr >= curHour) continue
      if (!pvByHour.has(hr)) pvByHour.set(hr, [])
      pvByHour.get(hr).push(Number(pt.power ?? 0))
      if (pt.soc !== undefined && pt.soc !== null && Number.isFinite(Number(pt.soc))) {
        if (!socByHour.has(hr)) socByHour.set(hr, [])
        socByHour.get(hr).push(Number(pt.soc))
      }
    }
    for (const [hr, vals] of pvByHour.entries()) {
      const dh = `${dateStr} ${String(hr).padStart(2, '0')}:00`
      const wx = wxByDateHour.get(dh)
      if (!wx || !vals.length) continue
      const avgPvKw = vals.reduce((a, b) => a + b, 0) / vals.length
      const socVals = socByHour.get(hr) || []
      const avgSoc = socVals.length ? socVals.reduce((a, b) => a + b, 0) / socVals.length : null
      if (avgSoc !== null && avgSoc >= 98 && (wx.shortwave_radiation ?? 0) >= 400 && avgPvKw < 1.5) {
        curtailedSkipped += 1
        continue
      }
      samples.push({
        ...wx,
        actual_pv_kw: Number(avgPvKw.toFixed(3)),
      })
    }
  }

  const forecastHours = await fetchWeatherForecastHours(2)
  const todayActualHours = extractCompletedHourlyPv(dayCurvesMap.get(todayStr) || [])
  const trainRes = await fetch(`${mlBase}/pv-forecast/train`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      samples,
      forecast_hours: forecastHours,
      today_actual_hours: todayActualHours,
    }),
  })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)

  if (trainRes?.trained?.model_trained) {
    await saveModelToD1(mlBase)
  }

  return {
    source: includeLiveToday ? 'd1+live' : 'd1',
    from_date: fromDate,
    to_date: todayStr,
    d1_daily_rows: (d1.weather_daily || []).length,
    d1_hourly_rows: (d1.weather_hourly || []).length,
    d1_openmeteo_rows: (d1.weather_openmeteo_hourly || []).length,
    trained_sample_count: samples.length,
    ...trainRes,
  }
}

function extractCompletedHourlyPv(curve) {
  const sl = colomboDateParts()
  const curHour = Number(sl.hour)
  const byHour = new Map()
  for (const pt of curve || []) {
    const ts = String(pt.dateStamp || pt.date || '')
    let hr = null
    if (/^\d{10,13}$/.test(ts)) {
      const dt = new Date(ts.length === 10 ? Number(ts) * 1000 : Number(ts))
      hr = Number(colomboDateParts(dt).hour)
    } else {
      const m = ts.match(/(\d{2}):\d{2}/)
      if (m) hr = Number(m[1])
    }
    if (hr === null || !Number.isFinite(hr) || hr >= curHour) continue
    if (!byHour.has(hr)) byHour.set(hr, [])
    byHour.get(hr).push(Number(pt.power ?? 0))
  }
  const out = {}
  for (const [hr, vals] of byHour.entries()) {
    out[hr] = Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3))
  }
  return out
}

async function trainAndPredictHourlyPv(activeSession, request, days = 7, dayCurvesMap = null, forecastHours = null, todayActualHours = null) {
  const mlBase = resolveMlBase(request)
  const samples = []
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const d = new Date(Date.now() - offset * 86_400_000)
    const { dateStr } = colomboDateParts(d)
    const [wxHours, curve] = await Promise.all([
      fetchWeatherHistoryDay(dateStr),
      dayCurvesMap?.has(dateStr)
        ? Promise.resolve(dayCurvesMap.get(dateStr))
        : chart(activeSession, 'day', dateStr, 330).then((r) => r?.data?.curve || []).catch(() => []),
    ])
    if (!wxHours.length || !curve.length) continue
    const pvByHour = new Map()
    for (const pt of curve) {
      const ts = String(pt.dateStamp || pt.date || '')
      let hr = null
      if (/^\d{10,13}$/.test(ts)) {
        const dt = new Date(ts.length === 10 ? Number(ts) * 1000 : Number(ts))
        hr = Number(colomboDateParts(dt).hour)
      } else {
        const m = ts.match(/(\d{2}):\d{2}/)
        if (m) hr = Number(m[1])
      }
      if (hr === null || !Number.isFinite(hr)) continue
      if (!pvByHour.has(hr)) pvByHour.set(hr, [])
      pvByHour.get(hr).push(Number(pt.power ?? 0))
    }
    for (const wh of wxHours) {
      const hr = Number(String(wh.time || '').slice(11, 13))
      const vals = pvByHour.get(hr)
      if (!vals || !vals.length) continue
      const avgPvKw = vals.reduce((a, b) => a + b, 0) / vals.length
      samples.push({
        date_hour: `${dateStr} ${String(hr).padStart(2, '0')}:00`,
        hour: hr,
        cloud_pct: Number(wh.cloud ?? 0),
        precip_mm: Number(wh.precip_mm ?? 0),
        temp_c: Number(wh.temp_c ?? 28),
        uv: Number(wh.uv ?? 0),
        is_day: Boolean(wh.is_day),
        actual_pv_kw: Number(avgPvKw.toFixed(3)),
      })
    }
  }
  const fHours = forecastHours || (await fetchWeatherForecastHours(2))
  const todayStr = colomboDateParts().dateStr
  const actuals =
    todayActualHours ||
    extractCompletedHourlyPv(dayCurvesMap?.get(todayStr) || [])
  return fetch(`${mlBase}/pv-forecast/train`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples, forecast_hours: fHours, today_actual_hours: actuals }),
  }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
}

async function syncAndTrainMl(activeSession, request, days = 7) {
  const mlBase = resolveMlBase(request)
  const points = []
  const dayCurvesMap = new Map()
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const d = new Date(Date.now() - offset * 86_400_000)
    const { dateStr } = colomboDateParts(d)
    const dayRes = await chart(activeSession, 'day', dateStr, 330).catch(() => null)
    const curve = dayRes?.data?.curve || []
    dayCurvesMap.set(dateStr, curve)
    for (const pt of curve) {
      const ts = pt.dateStamp || pt.date
      if (!ts) continue
      points.push({
        dateStamp: ts,
        powerKw: Number(pt.power ?? 0),
        loadPowerKw: Number(pt.loadPower ?? 0),
        batteryKw: Number(pt.battery ?? 0),
        pMeterKw: Number(pt.pMeter ?? 0),
        soc: pt.soc !== undefined && pt.soc !== null ? Number(pt.soc) : null,
      })
    }
  }

  const [backfillRes, pvForecastRes, ingestRes] = await Promise.all([
    fetch(`${mlBase}/backfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timezone: 'Asia/Colombo', points, autoTrain: true }),
    }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    trainAndPredictHourlyPv(activeSession, request, days, dayCurvesMap).catch(() => null),
    ingestLiveToMl(activeSession, request),
  ])

  return { backfill: backfillRes, pvForecast: pvForecastRes, status: ingestRes }
}

async function buildWhatsAppReport(activeSession, request = null) {
  const mlBase = resolveMlBase(request)
  const [liveRes, dayChartRes, monthChartRes, devRes, mlInitial] = await Promise.all([
    activeSession ? live(activeSession).catch(() => null) : Promise.resolve(null),
    activeSession ? chart(activeSession, 'day', defaultDateForPeriod('day'), 330).catch(() => null) : Promise.resolve(null),
    activeSession ? chart(activeSession, 'month', defaultDateForPeriod('month'), 330).catch(() => null) : Promise.resolve(null),
    activeSession ? devices(activeSession).catch(() => null) : Promise.resolve(null),
    fetch(`${mlBase}/status`, { signal: AbortSignal.timeout(2500) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ])

  let mlRes = mlInitial
  if (mlRes && (mlRes.status === 'WAITING_FOR_DATA' || (mlRes.sample_count || 0) < 10) && activeSession) {
    const synced = await syncAndTrainMl(activeSession, request, 7).catch(() => null)
    if (synced?.status) mlRes = synced.status
  }

  const d = liveRes?.data || {}
  const curve = dayChartRes?.data?.curve || []
  const peakPvKw = curve.length
    ? Math.max(...curve.map((pt) => Number(pt.power || 0))).toFixed(2)
    : '—'
  const socValues = curve.map((pt) => Number(pt.soc)).filter(Number.isFinite)
  const minSoc = socValues.length ? Math.min(...socValues) : null
  const maxSoc = socValues.length ? Math.max(...socValues) : null

  const slParts = colomboDateParts()
  const dayNum = Number(slParts.day)
  const monthCurve = Array.isArray(monthChartRes?.data?.curve) ? monthChartRes.data.curve : []
  const todayEnergy = monthCurve.find((e) => Number(e.date) === dayNum) || null
  // Portal swaps batteryCharge / batteryDischarge
  const trueChgKwh = todayEnergy ? Number(todayEnergy.batteryDischarge ?? 0) : null
  const trueDisKwh = todayEnergy ? Number(todayEnergy.batteryCharge ?? 0) : null

  const monthTotals = monthCurve.reduce(
    (acc, e) => ({
      pv: acc.pv + Number(e.eTotal ?? 0),
      load: acc.load + Number(e.load ?? 0),
      buy: acc.buy + Number(e.eBuy ?? 0),
      sell: acc.sell + Number(e.eSell ?? 0),
      chg: acc.chg + Number(e.batteryDischarge ?? 0),
      dis: acc.dis + Number(e.batteryCharge ?? 0),
    }),
    { pv: 0, load: 0, buy: 0, sell: 0, chg: 0, dis: 0 },
  )

  const devList = Array.isArray(devRes?.data) ? devRes.data : []
  let activeMode = mlRes?.active_mode || 'General Mode'
  if (!mlRes?.active_mode && activeSession && devList[0]?.id) {
    const dInfo = await deviceInfo(activeSession, String(devList[0].id), devList[0].deviceSn || '').catch(() => null)
    const rawMode = dInfo?.data?.hybirdWorkModeStr || dInfo?.data?.hybirdWorkMode
    if (rawMode) activeMode = String(rawMode).replace(/\u00a0/g, ' ').trim()
  }

  const health = mlRes?.status && mlRes.status !== 'WAITING_FOR_DATA'
    ? `${mlRes.status} (${d.allInverterOffline ? 'OFFLINE' : 'ONLINE'})`
    : (d.allInverterOffline ? 'OFFLINE' : 'NORMAL (ONLINE)')
  const colomboTime = `${slParts.dateStr} ${slParts.hour}:${slParts.minute}`
  const socV = mlRes?.soc_verification
  const wx = mlRes?.weather_pv_check
  const insights = mlRes?.insights

  const lines = [
    `*Solar Monitor — Health & Full Report*`,
    `Time: ${colomboTime} (SL Time)`,
    `Station: ${d.name || activeSession?.stationId || '1969676104058744834'}`,
    `Health: *${health}* | Mode: *${activeMode}*`,
    ``,
    `*Live Data:*`,
    `• PV: ${d.pac ?? 0} ${d.pacUnit || 'W'} | Load: ${d.pLoad ?? 0} ${d.pLoadUnit || 'W'}`,
    `• Battery: ${d.soc ?? '—'}% (${d.batteryP ?? 0} ${d.batteryPUnit || 'W'})`,
    `• Grid: ${d.pmeterTotal ?? 0} ${d.pmeterTotalUnit || 'W'} | Backup: ${d.totalBackupPower ?? 0} ${d.totalBackupPowerUnit || 'W'}`,
    ``,
    `*Today (${slParts.dateStr}):*`,
    `• E-today: ${d.eDay ?? '—'} ${d.eDayUnit || 'kWh'} (${d.currencySymbol || 'රු.'} ${d.earningsDay ?? '—'})`,
    `• Peak PV: ${peakPvKw} kW${minSoc !== null ? ` | SOC Range: ${minSoc}%–${maxSoc}%` : ''}`,
    trueChgKwh !== null ? `• Battery Chg / Dis: ${trueChgKwh} / ${trueDisKwh} kWh` : null,
    todayEnergy ? `• Load: ${todayEnergy.load ?? 0} kWh | Grid Buy/Sell: ${todayEnergy.eBuy ?? 0} / ${todayEnergy.eSell ?? 0} kWh` : null,
    ``,
    `*This Month (${slParts.monthStr}) & Lifetime:*`,
    `• E-month: ${d.eMonth ?? monthTotals.pv.toFixed(1)} ${d.eMonthUnit || 'kWh'} (${d.currencySymbol || 'රු.'} ${d.earningsMonth ?? '—'})`,
    `• Month Load: ${monthTotals.load.toFixed(1)} kWh | Buy/Sell: ${monthTotals.buy.toFixed(1)} / ${monthTotals.sell.toFixed(1)} kWh`,
    `• Month Batt Chg/Dis: ${monthTotals.chg.toFixed(1)} / ${monthTotals.dis.toFixed(1)} kWh`,
    `• E-total: ${d.eTotal ?? '—'} ${d.eTotalUnit || 'kWh'} (${d.currencySymbol || 'රු.'} ${d.earningsTotal ?? '—'})`,
    mlRes && mlRes.status !== 'WAITING_FOR_DATA' ? `` : null,
    mlRes && mlRes.status !== 'WAITING_FOR_DATA' ? `*ML & Intelligence:*` : null,
    socV ? `• 16 kWh SOC Check: ${socV.reported_soc_pct}% vs ${socV.calculated_soc_pct}% (${socV.soc_status})` : null,
    insights?.hours_to_dod != null ? `• Runtime to ${socV?.dod_floor_pct ?? 20}% DOD: ~${insights.hours_to_dod} hrs` : null,
    insights?.self_sufficiency_pct != null ? `• Self-Sufficiency: ${insights.self_sufficiency_pct}%` : null,
    wx ? `• Weather (${wx.location}): ${wx.condition}, ${wx.temp_c}°C, Cloud ${wx.cloud_pct}% (${wx.pv_health})` : null,
    insights?.recommendations?.[0] ? `• Note: ${insights.recommendations[0]}` : null,
  ].filter((line) => line !== null)

  return lines.join('\n')
}

async function sendWhatsAppText(to, bodyText) {
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !to) {
    throw new Error('Set WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, and WHATSAPP_TO env vars to send WhatsApp messages.')
  }
  const res = await fetch(`https://graph.facebook.com/v21.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: bodyText },
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error?.message || `WhatsApp API error (${res.status})`)
  return data
}

async function sendCentralWhatsAppMessage(message, { to = WHATSAPP_TO } = {}) {
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !to) {
    return { ok: false, skipped: true, reason: 'WhatsApp credentials not configured.' }
  }
  try {
    const result = await sendWhatsAppText(to, message)
    return { ok: true, result }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'WhatsApp send failed' }
  }
}

function formatMlTrainWhatsAppMessage(title, result) {
  const trained = result?.trained || {}
  const pred = result?.prediction || {}
  return [
    `*${title}*`,
    `Range: ${result?.from_date || '2026-11-23'} → ${result?.to_date || ''} (${result?.source || 'd1'})`,
    `• D1 Weather Rows: ${result?.d1_daily_rows ?? 0} daily | ${result?.d1_hourly_rows ?? 0} hourly | ${result?.d1_openmeteo_rows ?? 0} Open-Meteo`,
    `• Trained Hourly Samples: ${result?.trained_sample_count ?? trained.hourly_sample_count ?? 0} (${trained.training_days ?? 0} days)`,
    trained.accuracy_pct != null ? `• Model Accuracy: ${trained.accuracy_pct}% (MAE ${trained.mae_kw ?? '—'} kW)` : null,
    pred.today_predicted_kwh != null ? `• Forecast: Today ${pred.today_predicted_kwh} kWh | Tomorrow ${pred.tomorrow_predicted_kwh ?? '—'} kWh` : null,
  ]
    .filter(Boolean)
    .join('\n')
}

const EDL_ACCT_NO = process.env.EDL_ACCT_NO || '1601237006'
const EDL_EMAIL = process.env.EDL_EMAIL || ''
const EDL_PASSWORD = process.env.EDL_PASSWORD || ''
const EDL_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function applySetCookies(headers, jar) {
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  for (const raw of list) {
    const first = String(raw).split(';')[0] || ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const val = first.slice(eq + 1).trim()
    if (!val || /expires=Thu, 01 Jan 1970/i.test(raw) || /max-age=0\b/i.test(raw)) {
      delete jar[name]
    } else {
      jar[name] = val
    }
  }
}

function serializeJar(jar) {
  return Object.entries(jar || {})
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

async function edlFetchWithRedirects(startUrl, jar, init = {}, maxHops = 6) {
  let currentUrl = startUrl
  let currentInit = init
  for (let hop = 0; hop < maxHops; hop += 1) {
    const headers = {
      'User-Agent': EDL_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/json',
      ...(currentInit.headers || {}),
    }
    const cookieHeader = serializeJar(jar)
    if (cookieHeader) headers.Cookie = cookieHeader
    const res = await fetch(currentUrl, {
      ...currentInit,
      headers,
      redirect: 'manual',
    })
    applySetCookies(res.headers, jar)
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return res
      currentUrl = new URL(loc, currentUrl).toString()
      currentInit = { method: 'GET' }
      continue
    }
    return res
  }
  throw new Error('Too many redirects during EDL Care auth')
}

async function loadEdlCookiesFromD1() {
  const res = await fetch(`${CF_WORKER_URL}/d1/model?name=edl_session_cookies`, {
    headers: cfHeaders(),
  })
  if (!res.ok) return null
  const data = await res.json().catch(() => null)
  const raw = data?.model?.state_json
  if (!raw) return null
  return typeof raw === 'string' ? JSON.parse(raw) : raw
}

async function saveEdlCookiesToD1(cookies, source = 'auto_login') {
  const payload = { cookies, updatedAt: new Date().toISOString(), source }
  await fetch(`${CF_WORKER_URL}/d1/model`, {
    method: 'POST',
    headers: cfHeaders(),
    body: JSON.stringify({ model_name: 'edl_session_cookies', state_json: JSON.stringify(payload) }),
  }).catch(() => null)
  return payload
}

async function edlLoginWithCredentials(email = EDL_EMAIL, password = EDL_PASSWORD, existingJar = {}) {
  if (!email || !password) {
    throw new Error('EDL_EMAIL and EDL_PASSWORD env vars are required for auto-login.')
  }
  const jar = { ...existingJar }
  const loginPageRes = await edlFetchWithRedirects(
    'https://edlcare.edl.lk/api/auth/login?returnUrl=%2Foutages%2Fcalendar',
    jar,
  )
  if (!loginPageRes.ok) {
    throw new Error(`EDL login page failed (${loginPageRes.status})`)
  }
  const loginHtml = await loginPageRes.text()
  const tokenMatch =
    loginHtml.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/i) ||
    loginHtml.match(/value="([^"]+)"[^>]*name="__RequestVerificationToken"/i)
  const returnMatch =
    loginHtml.match(/name="ReturnUrl"[^>]*value="([^"]+)"/i) ||
    loginHtml.match(/value="([^"]+)"[^>]*name="ReturnUrl"/i)
  if (!tokenMatch) {
    throw new Error('Could not find __RequestVerificationToken on EDL login page (Cloudflare challenge may be active).')
  }

  const formBody = new URLSearchParams({
    ReturnUrl: decodeHtmlEntities(returnMatch?.[1] || '/outages/calendar'),
    Username: email,
    Password: password,
    __RequestVerificationToken: decodeHtmlEntities(tokenMatch[1]),
  })

  const postLoginRes = await edlFetchWithRedirects('https://edlcare.edl.lk/Account/Login', jar, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://edlcare.edl.lk',
      Referer: loginPageRes.url || 'https://edlcare.edl.lk/Account/Login',
    },
    body: formBody.toString(),
  })
  const authHtml = await postLoginRes.text()

  // Handle OIDC response_mode=form_post -> POST /api/auth/signin-oidc
  const formActionMatch = authHtml.match(/<form[^>]*action="([^"]+)"/i)
  if (formActionMatch) {
    const actionUrl = new URL(decodeHtmlEntities(formActionMatch[1]), 'https://edlcare.edl.lk').toString()
    const oidcParams = new URLSearchParams()
    const inputRegex = /<input[^>]*type=["']hidden["'][^>]*>/gi
    for (const tag of authHtml.match(inputRegex) || []) {
      const n = tag.match(/name=["']([^"']+)["']/i)?.[1]
      const v = tag.match(/value=["']([^"']*)["']/i)?.[1] ?? ''
      if (n) oidcParams.set(n, decodeHtmlEntities(v))
    }
    await edlFetchWithRedirects(actionUrl, jar, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://edlcare.edl.lk',
      },
      body: oidcParams.toString(),
    })
  }

  const meRes = await fetch('https://edlcare.edl.lk/api/auth/me', {
    headers: {
      'User-Agent': EDL_USER_AGENT,
      Accept: 'application/json',
      Cookie: serializeJar(jar),
    },
  })
  if (!meRes.ok) {
    throw new Error(`EDL /api/auth/me verification failed (${meRes.status})`)
  }
  await saveEdlCookiesToD1(jar, 'auto_login')
  return jar
}

async function fetchEdlOutagesFromD1(limit = 60) {
  const res = await fetch(`${CF_WORKER_URL}/d1/outages?limit=${limit}`, { headers: cfHeaders() })
  if (!res.ok) return []
  const data = await res.json().catch(() => null)
  return data?.outages || []
}

function parseEdlColomboMs(ts) {
  const s = String(ts || '').trim()
  if (!s) return NaN
  if (/[Zz]|[+-]\d{2}:\d{2}$/.test(s)) return Date.parse(s)
  return Date.parse(`${s}+05:30`)
}

function formatOutageAlertText(stageLabel, item, socPct = null) {
  const startStr = String(item.start_time || '').replace('T', ' ').slice(0, 16)
  const endStr = String(item.end_time || '').replace('T', ' ').slice(0, 16)
  const startMs = parseEdlColomboMs(item.start_time)
  const endMs = parseEdlColomboMs(item.end_time)
  const durMins = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, Math.round((endMs - startMs) / 60000)) : null
  const durText = durMins !== null ? `${Math.floor(durMins / 60)}h ${durMins % 60}m` : '—'
  return [
    `*EDL Powercut Alert — ${stageLabel}*`,
    `Account: ${item.acct_no} (${item.acct_name || 'Home'})`,
    `Type: ${item.interruption_type || 'Outage'}`,
    item.description ? `Area / Reason: ${item.description}` : null,
    `From: ${startStr} (SL Time)`,
    `To: ${endStr} (${durText})`,
    socPct !== null ? `Battery SOC Now: ${socPct}%` : null,
    `ID: ${item.interruption_id}`,
  ]
    .filter(Boolean)
    .join('\n')
}

async function notifyEdlAuthFailureOnce(errMsg) {
  try {
    const res = await fetch(`${CF_WORKER_URL}/d1/model?name=edl_auth_alert`, { headers: cfHeaders() })
    const data = res.ok ? await res.json().catch(() => null) : null
    const prev = data?.model?.state_json ? JSON.parse(data.model.state_json) : null
    const lastMs = prev?.sentAt ? Date.parse(prev.sentAt) : 0
    if (Date.now() - lastMs < 6 * 3600_000) return false
    const msg = [
      `*EDL Care Auto-Login Failed*`,
      `Account: ${EDL_ACCT_NO} (Home)`,
      `Error: ${errMsg}`,
      `Action: Check EDL_EMAIL/EDL_PASSWORD or refresh EDL session cookie.`,
    ].join('\n')
    await sendCentralWhatsAppMessage(msg)
    await fetch(`${CF_WORKER_URL}/d1/model`, {
      method: 'POST',
      headers: cfHeaders(),
      body: JSON.stringify({
        model_name: 'edl_auth_alert',
        state_json: JSON.stringify({ sentAt: new Date().toISOString(), error: errMsg }),
      }),
    }).catch(() => null)
    return true
  } catch {
    return false
  }
}

async function syncEdlHomeOutages(activeSession = null, { outagesOverride = null } = {}) {
  const sl = colomboDateParts()
  const fromDate = colomboDateParts(new Date(Date.now() - 2 * 86_400_000)).dateStr
  const toDate = colomboDateParts(new Date(Date.now() + 14 * 86_400_000)).dateStr
  let interruptions = outagesOverride
  let refreshedLogin = false
  let jar = (await loadEdlCookiesFromD1().catch(() => null))?.cookies || {}

  if (!interruptions) {
    const calUrl = `https://edlcare.edl.lk/api/outages/calendar?${new URLSearchParams({
      acctNo: EDL_ACCT_NO,
      from: fromDate,
      to: toDate,
    })}`
    let calRes = Object.keys(jar).length
      ? await fetch(calUrl, {
          headers: { 'User-Agent': EDL_USER_AGENT, Accept: 'application/json', Cookie: serializeJar(jar) },
        }).catch(() => null)
      : null

    if (!calRes || calRes.status === 401 || calRes.status === 403) {
      try {
        jar = await edlLoginWithCredentials(EDL_EMAIL, EDL_PASSWORD, jar)
        refreshedLogin = true
        calRes = await fetch(calUrl, {
          headers: { 'User-Agent': EDL_USER_AGENT, Accept: 'application/json', Cookie: serializeJar(jar) },
        })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'EDL login failed'
        await notifyEdlAuthFailureOnce(errMsg)
        return {
          ok: false,
          acctNo: EDL_ACCT_NO,
          refreshed_login: false,
          error: errMsg,
        }
      }
    }

    if (!calRes || !calRes.ok) {
      const errMsg = `EDL calendar request failed (${calRes?.status || 'network'})`
      await notifyEdlAuthFailureOnce(errMsg)
      return {
        ok: false,
        acctNo: EDL_ACCT_NO,
        refreshed_login: refreshedLogin,
        error: errMsg,
      }
    }
    const calJson = await calRes.json().catch(() => ({}))
    interruptions = calJson?.interruptions || []
  }

  const existingRows = await fetchEdlOutagesFromD1(100)
  const existingById = new Map(existingRows.map((r) => [String(r.interruption_id), r]))

  let socPct = null
  if (activeSession) {
    const ov = await live(activeSession).catch(() => null)
    if (ov?.data?.soc !== undefined && ov?.data?.soc !== null) {
      socPct = Number(ov.data.soc)
    }
  }

  const nowMs = Date.now()
  const nowIso = new Date().toISOString()
  const upserts = []
  const alertsSent = []

  for (const rawItem of interruptions) {
    const id = String(rawItem.interruptionId || rawItem.interruption_id || '')
    if (!id) continue
    const prev = existingById.get(id)
    let description = rawItem.description || prev?.description || ''
    if (!description && Object.keys(jar).length) {
      const detRes = await fetch(`https://edlcare.edl.lk/api/outages/interruption/${encodeURIComponent(id)}`, {
        headers: { 'User-Agent': EDL_USER_AGENT, Accept: 'application/json', Cookie: serializeJar(jar) },
      }).catch(() => null)
      if (detRes?.ok) {
        const det = await detRes.json().catch(() => null)
        if (det?.description) description = det.description
      }
    }

    const item = {
      interruption_id: id,
      acct_no: String(rawItem.acctNo || rawItem.acct_no || EDL_ACCT_NO),
      acct_name: rawItem.acctName || rawItem.acct_name || 'Home',
      interruption_type: rawItem.interruptionTypeName || rawItem.interruption_type || '',
      description,
      start_time: rawItem.startTime || rawItem.start_time || '',
      end_time: rawItem.endTime || rawItem.end_time || '',
      notified_new_at: prev?.notified_new_at || null,
      notified_1d_at: prev?.notified_1d_at || null,
      notified_1h_at: prev?.notified_1h_at || null,
      notified_started_at: prev?.notified_started_at || null,
      raw_json: rawItem,
    }

    const startMs = parseEdlColomboMs(item.start_time)
    const endMs = parseEdlColomboMs(item.end_time)
    const minsUntilStart = (startMs - nowMs) / 60000
    const hoursUntilStart = minsUntilStart / 60

    if (!item.notified_new_at && Number.isFinite(endMs) && endMs > nowMs) {
      await sendCentralWhatsAppMessage(formatOutageAlertText('New Scheduled / Active Outage', item, socPct))
      item.notified_new_at = nowIso
      alertsSent.push({ id, stage: 'new' })
    }
    if (!item.notified_1d_at && Number.isFinite(hoursUntilStart) && hoursUntilStart >= 20 && hoursUntilStart <= 28) {
      await sendCentralWhatsAppMessage(formatOutageAlertText('Tomorrow Reminder (~24h)', item, socPct))
      item.notified_1d_at = nowIso
      alertsSent.push({ id, stage: '1d' })
    }
    if (!item.notified_1h_at && Number.isFinite(minsUntilStart) && minsUntilStart >= 15 && minsUntilStart <= 75) {
      await sendCentralWhatsAppMessage(formatOutageAlertText('Starting in ~1 Hour', item, socPct))
      item.notified_1h_at = nowIso
      alertsSent.push({ id, stage: '1h' })
    }
    if (!item.notified_started_at && Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= nowMs && endMs > nowMs) {
      await sendCentralWhatsAppMessage(formatOutageAlertText('Powercut Started / Active Now', item, socPct))
      item.notified_started_at = nowIso
      alertsSent.push({ id, stage: 'started' })
    }

    upserts.push(item)
  }

  if (upserts.length) {
    await fetch(`${CF_WORKER_URL}/d1/outages`, {
      method: 'POST',
      headers: cfHeaders(),
      body: JSON.stringify({ outages: upserts }),
    }).catch(() => null)
  }

  return {
    ok: true,
    acctNo: EDL_ACCT_NO,
    sl_date: sl.dateStr,
    refreshed_login: refreshedLogin,
    outage_count: upserts.length,
    alerts_sent: alertsSent,
  }
}

if (!IS_VERCEL) {
  // Background keepalive every 55s (matching Sunways portal's 60s heartbeat)
  setInterval(async () => {
    for (const session of sessions.values()) {
      try {
        await keepalive(session)
      } catch {
        // ignore transient keepalive errors; next API call will handle auth
      }
    }
  }, 55_000)
}
