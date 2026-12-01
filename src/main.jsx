import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'

const REFRESH_MS = 60_000
const DEFAULT_STATION_ID = '1969676104058744834'

const format = (value, unit = '') =>
  value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
    ? `${Number(value).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unit}`.trim()
    : '—'

const pad2 = (value) => String(value).padStart(2, '0')

function todayStr(period) {
  const now = new Date()
  if (period === 'month') return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`
  if (period === 'year') return String(now.getFullYear())
  if (period === 'total') return ''
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

function shiftDateStr(period, current, delta) {
  if (period === 'year') {
    const year = Number(current) || new Date().getFullYear()
    return String(year + delta)
  }
  if (period === 'month') {
    const [y, m] = (current || todayStr('month')).split('-').map(Number)
    const d = new Date(y, (m || 1) - 1 + delta, 1)
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`
  }
  const [y, m, day] = (current || todayStr('day')).split('-').map(Number)
  const d = new Date(y, (m || 1) - 1, (day || 1) + delta)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

const OVERVIEW_DAY_SERIES = [
  { key: 'power', label: 'PV Power', unit: 'kW', color: '#f7b731' },
  { key: 'loadPower', label: 'Load Power', unit: 'kW', color: '#5ca8ff' },
  { key: 'battery', label: 'Battery Power', unit: 'kW', color: '#42c6a5' },
  { key: 'pMeter', label: 'Meter Power', unit: 'kW', color: '#ee7b8d' },
  { key: 'soc', label: 'Battery SOC', unit: '%', color: '#b388ff', axis: 'right' },
]

const OVERVIEW_ENERGY_SERIES = (unit = 'kWh') => [
  { key: 'eTotal', label: 'PV Production', unit, color: '#f7b731' },
  { key: 'eSell', label: 'Grid Feed-in', unit, color: '#42c6a5' },
  { key: 'eBuy', label: 'Energy Purchased', unit, color: '#ee7b8d' },
  { key: 'batteryCharge', label: 'Charging Energy', unit, color: '#7fd4ff' },
  { key: 'batteryDischarge', label: 'Discharging Energy', unit, color: '#b388ff' },
  { key: 'load', label: 'Load Consumption', unit, color: '#5ca8ff' },
]

const DEVICE_METRIC_GROUPS = [
  {
    id: 'power',
    label: 'Power & Load',
    period: 'day',
    iecPath: '',
    series: [
      { key: 'ppvInput', label: 'PV Input Power', unit: 'W', color: '#f7b731' },
      { key: 'pload', label: 'Load Power', unit: 'W', color: '#5ca8ff' },
    ],
  },
  {
    id: 'pv',
    label: 'PV Voltage & Current',
    period: 'day',
    iecPath: 'vpv1,vpv2,ipv1,ipv2',
    series: [
      { key: 'vpv1', label: 'PV1 Voltage', unit: 'V', color: '#f7b731' },
      { key: 'vpv2', label: 'PV2 Voltage', unit: 'V', color: '#ff8a65' },
      { key: 'ipv1', label: 'PV1 Current', unit: 'A', color: '#42c6a5' },
      { key: 'ipv2', label: 'PV2 Current', unit: 'A', color: '#7fd4ff' },
    ],
  },
  {
    id: 'battery',
    label: 'Battery Parameters',
    period: 'day',
    iecPath: 'soc,soh,batteryV,batteryI,minCellVoltage,maxCellVoltage',
    series: [
      { key: 'soc', label: 'SOC', unit: '%', color: '#b388ff', axis: 'right' },
      { key: 'soh', label: 'SOH', unit: '%', color: '#42c6a5', axis: 'right' },
      { key: 'batteryV', label: 'Battery Voltage', unit: 'V', color: '#f7b731' },
      { key: 'batteryI', label: 'Battery Current', unit: 'A', color: '#5ca8ff' },
      { key: 'minCellVoltage', label: 'Min Cell V', unit: 'V', color: '#7fd4ff' },
      { key: 'maxCellVoltage', label: 'Max Cell V', unit: 'V', color: '#ee7b8d' },
    ],
  },
  {
    id: 'temp',
    label: 'Temperatures',
    period: 'day',
    iecPath: 'temperature1,bmsPackTemperature',
    series: [
      { key: 'temperature1', label: 'Inverter Temp', unit: '°C', color: '#ee7b8d' },
      { key: 'bmsPackTemperature', label: 'Battery Temp', unit: '°C', color: '#42c6a5' },
    ],
  },
  {
    id: 'month',
    label: 'Daily Energy (Month)',
    period: 'month',
    iecPath: '',
    series: [
      { key: 'epvDay', label: 'PV Energy', unit: 'kWh', color: '#f7b731' },
      { key: 'eloadUpDay', label: 'Load Energy', unit: 'kWh', color: '#5ca8ff' },
      { key: 'esellDay', label: 'Grid Feed-in', unit: 'kWh', color: '#42c6a5' },
      { key: 'ebuyDay', label: 'Purchased', unit: 'kWh', color: '#ee7b8d' },
      { key: 'ebatteryChargeDaily', label: 'Charged', unit: 'kWh', color: '#7fd4ff' },
      { key: 'ebatteryDischargeDaily', label: 'Discharged', unit: 'kWh', color: '#b388ff' },
    ],
  },
]

function downloadCsv(filename, rows) {
  if (!rows?.length) return
  const keys = Array.from(new Set(rows.flatMap((r) => Object.keys(r))))
  const lines = [
    keys.join(','),
    ...rows.map((row) =>
      keys.map((k) => JSON.stringify(row[k] ?? '')).join(','),
    ),
  ]
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

function InteractiveChart({ curve, seriesDefs, mode = 'line', period = 'day' }) {
  const [hidden, setHidden] = useState(() => new Set())
  const [hoverIdx, setHoverIdx] = useState(null)

  const availableSeries = useMemo(
    () =>
      seriesDefs.filter((s) =>
        curve.some((pt) => pt[s.key] !== null && pt[s.key] !== undefined && Number.isFinite(Number(pt[s.key]))),
      ),
    [curve, seriesDefs],
  )

  const activeSeries = useMemo(
    () => availableSeries.filter((s) => !hidden.has(s.key)),
    [availableSeries, hidden],
  )

  const toggleSeries = (key) => {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  if (!curve?.length || !availableSeries.length) {
    return (
      <div className="chart-empty">
        No chart points were returned for this selection. Try another date or check the raw payload below.
      </div>
    )
  }

  const width = 940
  const height = 320
  const pad = { top: 24, right: 48, bottom: 38, left: 58 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom

  const leftSeries = activeSeries.filter((s) => s.axis !== 'right')
  const rightSeries = activeSeries.filter((s) => s.axis === 'right')

  const leftValues = leftSeries.flatMap((s) =>
    curve.map((pt) => Number(pt[s.key])).filter(Number.isFinite),
  )
  const leftMin = Math.min(0, ...(leftValues.length ? leftValues : [0]))
  const leftMax = Math.max(1, ...(leftValues.length ? leftValues : [1]))

  const x = (index) =>
    mode === 'bar'
      ? pad.left + ((index + 0.5) / Math.max(1, curve.length)) * plotW
      : pad.left + (index / Math.max(1, curve.length - 1)) * plotW

  const yLeft = (val) =>
    pad.top + (1 - (val - leftMin) / Math.max(1e-6, leftMax - leftMin)) * plotH

  const yRight = (val) => pad.top + (1 - Math.max(0, Math.min(100, val)) / 100) * plotH

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

  const parseRawTime = (pt) => {
    const raw =
      period === 'day'
        ? (pt?.dateStamp ?? pt?.date ?? pt?.xaxis ?? '')
        : (pt?.date ?? pt?.xaxis ?? pt?.dateStamp ?? '')
    const str = String(raw).trim()
    if (/^\d{10,13}$/.test(str)) {
      const ms = str.length === 10 ? Number(str) * 1000 : Number(str)
      const d = new Date(ms)
      if (!Number.isNaN(d.getTime())) {
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
      }
    }
    return str
  }

  const formatXLabel = (pt) => {
    const raw = parseRawTime(pt)
    if (!raw) return ''
    if (period === 'day') {
      const match = raw.match(/(\d{1,2}:\d{2})/)
      return match ? match[1].padStart(5, '0') : raw
    }
    if (period === 'month') {
      const dayMatch = raw.match(/^\d{4}-\d{2}-(\d{2})/)
      return dayMatch ? String(Number(dayMatch[1])) : raw
    }
    if (period === 'year') {
      const monthNum = /^\d{4}-(\d{2})/.test(raw)
        ? Number(raw.match(/^\d{4}-(\d{2})/)[1])
        : /^\d{1,2}$/.test(raw)
          ? Number(raw)
          : 0
      if (monthNum >= 1 && monthNum <= 12) return MONTHS[monthNum - 1]
    }
    return raw
  }

  const formatTooltipLabel = (pt) => {
    const raw = parseRawTime(pt)
    if (!raw) return ''
    if (period === 'year') {
      const monthNum = /^\d{1,2}$/.test(raw) ? Number(raw) : 0
      if (monthNum >= 1 && monthNum <= 12) return MONTHS[monthNum - 1]
    }
    if (period === 'month' && /^\d{1,2}$/.test(raw)) {
      return `Day ${raw}`
    }
    return raw.replace('T', ' ').slice(0, 16)
  }

  const labelStep = Math.max(1, Math.floor(curve.length / 8))
  const labelIndices = []
  for (let i = 0; i < curve.length; i += labelStep) labelIndices.push(i)
  if (
    curve.length > 1 &&
    curve.length - 1 - labelIndices[labelIndices.length - 1] >= Math.max(2, Math.floor(labelStep / 2))
  ) {
    labelIndices.push(curve.length - 1)
  }

  const handleMouseMove = (event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const relX = ((event.clientX - rect.left) / rect.width) * width
    const clamped = Math.max(pad.left, Math.min(width - pad.right, relX))
    const ratio = (clamped - pad.left) / Math.max(1, plotW)
    const idx = Math.round(ratio * (curve.length - 1))
    setHoverIdx(Math.max(0, Math.min(curve.length - 1, idx)))
  }

  const hoverPt = hoverIdx !== null ? curve[hoverIdx] : null

  return (
    <div className="chart-wrap">
      <div className="legend">
        {availableSeries.map((s) => {
          const isOff = hidden.has(s.key)
          return (
            <button
              type="button"
              key={s.key}
              className={`legend-pill ${isOff ? 'off' : ''}`}
              onClick={() => toggleSeries(s.key)}
            >
              <i style={{ background: s.color }} />
              <span>
                {s.label} ({s.unit})
              </span>
            </button>
          )
        })}
      </div>

      <div className="chart-stage">
        <svg
          className="power-chart"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label="Sunways telemetry chart"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        >
          {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
            const val = leftMax - (leftMax - leftMin) * ratio
            const yPos = yLeft(val)
            return (
              <g key={ratio}>
                <line x1={pad.left} x2={width - pad.right} y1={yPos} y2={yPos} className="grid-line" />
                <text x={pad.left - 10} y={yPos + 4} textAnchor="end">
                  {Math.abs(val) >= 10 ? Math.round(val) : val.toFixed(1)}
                </text>
                {rightSeries.length > 0 && (
                  <text x={width - pad.right + 8} y={yPos + 4} textAnchor="start" className="right-axis">
                    {Math.round(100 * (1 - ratio))}%
                  </text>
                )}
              </g>
            )
          })}

          {mode === 'bar'
            ? curve.map((pt, ptIdx) => {
              const groupW = (plotW / Math.max(1, curve.length)) * 0.76
              const barW = Math.max(2, groupW / Math.max(1, activeSeries.length))
              const startX = x(ptIdx) - groupW / 2
              return activeSeries.map((s, sIdx) => {
                const val = Number(pt[s.key])
                if (!Number.isFinite(val)) return null
                const zeroY = yLeft(0)
                const valY = yLeft(val)
                const barH = Math.max(1, Math.abs(zeroY - valY))
                return (
                  <rect
                    key={`${ptIdx}-${s.key}`}
                    x={startX + sIdx * barW}
                    y={Math.min(zeroY, valY)}
                    width={Math.max(1.5, barW - 1)}
                    height={barH}
                    rx="2"
                    fill={s.color}
                    opacity={hoverIdx === null || hoverIdx === ptIdx ? 0.92 : 0.45}
                  />
                )
              })
            })
            : activeSeries.map((s) => {
              const yFn = s.axis === 'right' ? yRight : yLeft
              const points = curve
                .map((pt, i) => {
                  const v = Number(pt[s.key])
                  return Number.isFinite(v) ? `${x(i)},${yFn(v)}` : null
                })
                .filter(Boolean)
                .join(' ')
              if (!points) return null
              return (
                <polyline
                  key={s.key}
                  points={points}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeDasharray={s.axis === 'right' ? '5 4' : undefined}
                />
              )
            })}

          {hoverIdx !== null && (
            <line
              x1={x(hoverIdx)}
              x2={x(hoverIdx)}
              y1={pad.top}
              y2={height - pad.bottom}
              className="hover-line"
            />
          )}

          {labelIndices.map((idx) => (
            <text key={idx} x={x(idx)} y={height - 12} textAnchor="middle">
              {formatXLabel(curve[idx])}
            </text>
          ))}
        </svg>

        {hoverPt && (
          <div className="chart-tooltip">
            <strong>{formatTooltipLabel(hoverPt)}</strong>
            {activeSeries.map((s) => (
              <div key={s.key} className="tooltip-row">
                <i style={{ background: s.color }} />
                <span>{s.label}</span>
                <b>{format(hoverPt[s.key], s.unit)}</b>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function App() {
  const [authenticated, setAuthenticated] = useState(false)
  const [form, setForm] = useState({ email: '', password: '', stationId: DEFAULT_STATION_ID })
  const [activeTab, setActiveTab] = useState('overview')

  // Overview state
  const [overview, setOverview] = useState(null)
  const [rawData, setRawData] = useState(null)
  const [weather, setWeather] = useState(null)
  const [showRevenueModal, setShowRevenueModal] = useState(false)

  // Overview chart state
  const [period, setPeriod] = useState('day')
  const [chartDate, setChartDate] = useState(() => todayStr('day'))
  const [chart, setChart] = useState(null)
  const [chartRaw, setChartRaw] = useState(null)

  // Device state
  const [devices, setDevices] = useState([])
  const [selectedDeviceId, setSelectedDeviceId] = useState('')
  const [deviceInfo, setDeviceInfo] = useState(null)
  const [deviceSubTab, setDeviceSubTab] = useState('realtime')
  const [deviceMetricGroup, setDeviceMetricGroup] = useState('power')
  const [deviceDate, setDeviceDate] = useState(() => todayStr('day'))
  const [deviceChart, setDeviceChart] = useState(null)

  const [state, setState] = useState('checking')
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [secondsLeft, setSecondsLeft] = useState(60)
  const [mlStatus, setMlStatus] = useState(null)
  const [mlMessage, setMlMessage] = useState('')
  const [waMessage, setWaMessage] = useState('')
  const [waSending, setWaSending] = useState(false)

  const live = overview?.data ?? overview

  const loadLiveData = useCallback(async () => {
    setState('loading')
    setError('')
    try {
      const response = await fetch('/api/session/live')
      const json = await response.json()
      setRawData(json)
      if (!response.ok) throw new Error(json.message)
      setOverview(json.data)
      setUpdatedAt(new Date())
      setState('ready')

      const basic = json.data?.basic || json.data?.data
      if (basic?.longitude && basic?.latitude) {
        const wRes = await fetch(
          `/api/session/weather?location=${encodeURIComponent(`${basic.longitude},${basic.latitude}`)}&timezone=${encodeURIComponent(basic.timezoneCode || 'Asia/Colombo')}`,
        )
        if (wRes.ok) {
          const wJson = await wRes.json()
          setWeather(wJson.data?.data || null)
        }
      }
    } catch (requestError) {
      setState('error')
      setError(requestError.message)
      if (/sign in/i.test(requestError.message)) setAuthenticated(false)
    }
  }, [])

  const loadChart = useCallback(async (selectedPeriod, selectedDate) => {
    try {
      const params = new URLSearchParams({
        period: selectedPeriod,
        date: selectedPeriod === 'total' ? '' : selectedDate,
        tzOffset: String(-new Date().getTimezoneOffset() || 330),
      })
      const response = await fetch(`/api/session/chart?${params}`)
      const json = await response.json()
      setChartRaw(json)
      if (!response.ok) throw new Error(json.message)
      setChart(json.data)
    } catch (requestError) {
      setChartRaw({ message: requestError.message })
      setChart(null)
    }
  }, [])

  const loadDevices = useCallback(async () => {
    try {
      const res = await fetch('/api/session/devices')
      if (!res.ok) return
      const json = await res.json()
      const list = Array.isArray(json.data?.data) ? json.data.data : []
      setDevices(list)
      if (list.length && !selectedDeviceId) setSelectedDeviceId(String(list[0].id))
    } catch {
      // ignore
    }
  }, [selectedDeviceId])

  const selectedDevice = useMemo(
    () => devices.find((d) => String(d.id) === String(selectedDeviceId)) || devices[0] || null,
    [devices, selectedDeviceId],
  )

  const loadDeviceInfo = useCallback(async (dev) => {
    if (!dev) return
    try {
      const params = new URLSearchParams({
        deviceId: String(dev.id),
        deviceSn: dev.deviceSn || '',
      })
      const res = await fetch(`/api/session/device/info?${params}`)
      if (!res.ok) return
      const json = await res.json()
      setDeviceInfo(json.data?.data || null)
    } catch {
      // ignore
    }
  }, [])

  const loadDeviceHistory = useCallback(async (dev, groupId, dateVal) => {
    if (!dev) return
    const group = DEVICE_METRIC_GROUPS.find((g) => g.id === groupId) || DEVICE_METRIC_GROUPS[0]
    try {
      const params = new URLSearchParams({
        deviceSn: dev.deviceSn,
        deviceType: String(dev.deviceType || 2),
        period: group.period,
        date: group.period === 'month' ? dateVal.slice(0, 7) : dateVal,
        iecPath: group.iecPath,
        tzOffset: String(-new Date().getTimezoneOffset() || 330),
      })
      const res = await fetch(`/api/session/device/history?${params}`)
      if (!res.ok) return
      const json = await res.json()
      setDeviceChart(json.data)
    } catch {
      setDeviceChart(null)
    }
  }, [])

  useEffect(() => {
    fetch('/api/session')
      .then((response) => response.json())
      .then((session) => {
        setAuthenticated(Boolean(session.authenticated))
        setState(session.authenticated ? 'ready' : 'disconnected')
        if (session.stationId) setForm((current) => ({ ...current, stationId: session.stationId }))
      })
      .catch(() => setState('disconnected'))
  }, [])

  const syncMl7Days = useCallback(async (days = 7) => {
    setMlMessage(`Syncing & training last ${days} days…`)
    try {
      const res = await fetch('/api/ml-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message || 'ML sync failed')
      if (data.status) setMlStatus(data.status)
      setMlMessage(`Trained with ${data.backfill?.total_samples ?? data.status?.sample_count ?? 0} samples (7d).`)
    } catch (err) {
      setMlMessage(err.message)
    }
  }, [])

  const loadMlStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/ml/status')
      if (!res.ok) return
      const data = await res.json()
      setMlStatus(data)
      if (data.status === 'WAITING_FOR_DATA' || (data.sample_count || 0) < 10) {
        syncMl7Days(7)
      }
    } catch {
      // ML service optional if not started
    }
  }, [syncMl7Days])

  const sendWhatsAppReport = useCallback(async () => {
    setWaSending(true)
    setWaMessage('')
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message || 'WhatsApp send failed')
      setWaMessage('WhatsApp report sent!')
    } catch (err) {
      setWaMessage(err.message)
    } finally {
      setWaSending(false)
    }
  }, [])

  const triggerMlAction = useCallback(async (endpoint, label) => {
    setMlMessage('')
    try {
      const res = await fetch(`/api/ml/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.detail || data.message || `${label} failed`)
      if (endpoint === 'test-trigger') setMlStatus(data)
      else await loadMlStatus()
      setMlMessage(`${label} succeeded.`)
    } catch (err) {
      setMlMessage(err.message)
    }
  }, [loadMlStatus])

  const refreshAll = useCallback(async () => {
    try {
      const ka = await fetch('/api/session/keepalive')
      if (ka.status === 401) {
        setAuthenticated(false)
        return
      }
    } catch {
      // ignore transient keepalive error; loadLiveData will handle state
    }
    await Promise.all([
      loadLiveData(),
      loadChart(period, chartDate),
      loadMlStatus(),
      selectedDevice ? loadDeviceInfo(selectedDevice) : Promise.resolve(),
      activeTab === 'device' && deviceSubTab === 'history' && selectedDevice
        ? loadDeviceHistory(selectedDevice, deviceMetricGroup, deviceDate)
        : Promise.resolve(),
    ])
    setSecondsLeft(60)
  }, [
    loadLiveData,
    loadChart,
    loadMlStatus,
    period,
    chartDate,
    selectedDevice,
    loadDeviceInfo,
    activeTab,
    deviceSubTab,
    loadDeviceHistory,
    deviceMetricGroup,
    deviceDate,
  ])

  useEffect(() => {
    if (!authenticated) return undefined
    loadLiveData()
    loadDevices()
    loadMlStatus()
  }, [authenticated, loadLiveData, loadDevices, loadMlStatus])

  useEffect(() => {
    if (!authenticated || !autoRefresh) return undefined
    setSecondsLeft(60)
    const tick = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          refreshAll()
          return 60
        }
        return prev - 1
      })
    }, 1000)
    return () => window.clearInterval(tick)
  }, [authenticated, autoRefresh, refreshAll])

  useEffect(() => {
    if (!authenticated) return
    loadChart(period, chartDate)
  }, [authenticated, loadChart, period, chartDate])

  useEffect(() => {
    if (!authenticated || !selectedDevice) return
    loadDeviceInfo(selectedDevice)
  }, [authenticated, selectedDevice, loadDeviceInfo])

  useEffect(() => {
    if (!authenticated || !selectedDevice || activeTab !== 'device' || deviceSubTab !== 'history') return
    loadDeviceHistory(selectedDevice, deviceMetricGroup, deviceDate)
  }, [authenticated, selectedDevice, activeTab, deviceSubTab, deviceMetricGroup, deviceDate, loadDeviceHistory])

  async function signIn(event) {
    event.preventDefault()
    setState('loading')
    setError('')
    try {
      const response = await fetch('/api/session/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      })
      const json = await response.json()
      if (!response.ok) throw new Error(json.message)
      setForm((current) => ({ ...current, password: '' }))
      setAuthenticated(true)
    } catch (requestError) {
      setState('error')
      setError(requestError.message)
    }
  }

  async function signOut() {
    await fetch('/api/session/logout', { method: 'POST' })
    setAuthenticated(false)
    setOverview(null)
    setRawData(null)
    setChart(null)
    setWeather(null)
    setDevices([])
    setDeviceInfo(null)
    setError('')
    setState('disconnected')
  }

  const handlePeriodChange = (nextPeriod) => {
    setPeriod(nextPeriod)
    setChartDate(todayStr(nextPeriod))
  }

  const overviewCurve = chart?.data?.curve || []
  const overviewSeries = useMemo(() => {
    if (period === 'day') return OVERVIEW_DAY_SERIES
    return OVERVIEW_ENERGY_SERIES(period === 'total' ? 'MWh' : 'kWh')
  }, [period])

  const activeDeviceGroup =
    DEVICE_METRIC_GROUPS.find((g) => g.id === deviceMetricGroup) || DEVICE_METRIC_GROUPS[0]

  const cards = useMemo(
    () => [
      ['Solar generation', live?.pac, live?.pacUnit || 'W', '☀'],
      ['Home consumption', live?.pLoad, live?.pLoadUnit || 'W', '⌂'],
      ['Grid power', live?.pmeterTotal, live?.pmeterTotalUnit || 'W', '⌁'],
      ['Backup output', live?.totalBackupPower, live?.totalBackupPowerUnit || 'W', '↯'],
    ],
    [live],
  )

  const periodNames = { day: 'Day', month: 'Month', year: 'Year', total: 'Total' }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="sun">☀</span>
          <span>Solar Monitor</span>
          <small>Sunways Portal · Station {form.stationId}</small>
        </div>
        {authenticated && (
          <div className="topbar-actions">
            <nav className="main-tabs">
              <button
                type="button"
                className={activeTab === 'overview' ? 'selected' : ''}
                onClick={() => setActiveTab('overview')}
              >
                Overview
              </button>
              <button
                type="button"
                className={activeTab === 'device' ? 'selected' : ''}
                onClick={() => setActiveTab('device')}
              >
                Device Info {devices.length ? `(${devices.length})` : ''}
              </button>
            </nav>
            <button
              type="button"
              className="quiet"
              onClick={() => setAutoRefresh((v) => !v)}
              title="Toggle 1-minute auto-refresh"
            >
              {autoRefresh ? `⏱ Auto: ${secondsLeft}s` : '⏱ Auto: Off'}
            </button>
            <button
              type="button"
              className="quiet"
              onClick={sendWhatsAppReport}
              disabled={waSending}
              title="Send current Health & Day report to WhatsApp"
            >
              {waSending ? 'Sending…' : '📲 Send WhatsApp'}
            </button>
            <button type="button" className="quiet" onClick={refreshAll}>
              ↻ Refresh
            </button>
            <button type="button" className="quiet" onClick={signOut}>
              Sign out
            </button>
          </div>
        )}
      </header>

      {!authenticated ? (
        <section className="login-card">
          <p className="eyebrow">SUNWAYS PORTAL SIGN-IN</p>
          <h1>Connect to your energy system.</h1>
          <p className="muted">
            Use your usual Sunways portal sign-in. Credentials stay only in the local connector process.
          </p>
          <form onSubmit={signIn}>
            <label>
              Portal email
              <input
                required
                type="email"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
                autoComplete="username"
              />
            </label>
            <label>
              Portal password
              <input
                required
                type="password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                autoComplete="current-password"
              />
            </label>
            <label>
              Station ID
              <input
                required
                value={form.stationId}
                onChange={(e) => setForm({ ...form, stationId: e.target.value })}
              />
            </label>
            <button className="primary" type="submit" disabled={state === 'loading'}>
              {state === 'loading' ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
          {error && (
            <div className="error">
              <strong>Sign-in failed.</strong> {error}
            </div>
          )}
        </section>
      ) : activeTab === 'overview' ? (
        <section className="dashboard">
          <section className="hero">
            <div>
              <p className="eyebrow">
                {live?.allInverterOffline ? '● SYSTEM OFFLINE' : '● SYSTEM ONLINE'} ·{' '}
                {live?.timezoneCode || 'Asia/Colombo'}
              </p>
              <h1>{live?.name || `Station ${form.stationId}`}</h1>
              <p className="muted">
                {live?.approximateAddress || live?.address || 'Sunways Hybrid Station'} · Grid-tied{' '}
                {live?.installTime ? String(live.installTime).slice(0, 10) : '—'} ·{' '}
                {updatedAt ? `Updated ${updatedAt.toLocaleTimeString()}` : 'Refreshing…'}
              </p>
            </div>
            <div className="today">
              <span>Today’s yield</span>
              <strong>{format(live?.eDay, live?.eDayUnit || 'kWh')}</strong>
              <small>
                {live?.currencySymbol || live?.currency || ''} {format(live?.earningsDay)} earned
              </small>
            </div>
          </section>

          {error && (
            <div className="error">
              <strong>Live update failed.</strong> {error}
            </div>
          )}
          {waMessage && (
            <div className="info-panel" style={{ padding: '10px 16px' }}>
              <small>{waMessage}</small>
            </div>
          )}

          <div className="metric-grid">
            {cards.map(([label, value, unit, icon]) => (
              <article className="metric-card" key={label}>
                <span className="metric-icon">{icon}</span>
                <span>{label}</span>
                <strong>{format(value, unit)}</strong>
              </article>
            ))}
          </div>

          <section className="flow">
            <div className="flow-item solar">
              <span>☀</span>
              <b>Solar PV</b>
              <strong>{format(live?.pac, live?.pacUnit || 'W')}</strong>
            </div>
            <div className="flow-arrow">→</div>
            <div className="flow-item inverter">
              <span>▣</span>
              <b>Inverter</b>
              <strong>
                {live?.instatlledPowerValue || live?.componentCapacity || '—'}{' '}
                {live?.instatlledPowerUnit || 'kWp'}
              </strong>
            </div>
            <div className="flow-arrow">→</div>
            <div className="flow-item home">
              <span>⌂</span>
              <b>Home Load</b>
              <strong>{format(live?.pLoad, live?.pLoadUnit || 'W')}</strong>
            </div>
            <div className="flow-side">
              <div>
                ⚡ Grid <strong>{format(live?.pmeterTotal, live?.pmeterTotalUnit || 'W')}</strong>
              </div>
              <div>
                🔋 Battery ({format(live?.soc, '%')})
                <strong>{format(live?.batteryP, live?.batteryPUnit || 'W')}</strong>
              </div>
            </div>
          </section>

          <div className="summary-grid">
            <article>
              <span>Battery level</span>
              <strong>{format(live?.soc, '%')}</strong>
              <div className="battery-meter">
                <i style={{ width: `${Math.max(0, Math.min(100, Number(live?.soc) || 0))}%` }} />
              </div>
              <small>Battery power: {format(live?.batteryP, live?.batteryPUnit || 'W')}</small>
            </article>
            <article>
              <span>This month</span>
              <strong>{format(live?.eMonth, live?.eMonthUnit || 'kWh')}</strong>
              <small>
                {live?.currencySymbol || ''} {format(live?.earningsMonth)} earned
              </small>
            </article>
            <article>
              <div className="card-head-inline">
                <span>Lifetime energy</span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => setShowRevenueModal((v) => !v)}
                >
                  {showRevenueModal ? 'Hide details' : 'Revenue details'}
                </button>
              </div>
              <strong>{format(live?.eTotal, live?.eTotalUnit || 'kWh')}</strong>
              <small>
                {live?.currencySymbol || ''} {format(live?.earningsTotal)} · {live?.plantTrees || 0} trees
              </small>
            </article>
          </div>

          {showRevenueModal && (
            <section className="info-panel">
              <h3>Yield & Environmental Impact</h3>
              <div className="detail-grid">
                <div>
                  <span>Daily PV Yield</span>
                  <strong>{format(live?.eDay, live?.eDayUnit || 'kWh')}</strong>
                  <small>{live?.currencySymbol || ''} {format(live?.earningsDay)}</small>
                </div>
                <div>
                  <span>Monthly PV Yield</span>
                  <strong>{format(live?.eMonth, live?.eMonthUnit || 'kWh')}</strong>
                  <small>{live?.currencySymbol || ''} {format(live?.earningsMonth)}</small>
                </div>
                <div>
                  <span>Annual PV Yield</span>
                  <strong>{format(live?.eYear, live?.eYearUnit || 'kWh')}</strong>
                  <small>{live?.currencySymbol || ''} {format(live?.earningsYear)}</small>
                </div>
                <div>
                  <span>Total PV Yield</span>
                  <strong>{format(live?.eTotal, live?.eTotalUnit || 'kWh')}</strong>
                  <small>{live?.currencySymbol || ''} {format(live?.earningsTotal)}</small>
                </div>
                <div>
                  <span>CO₂ Avoided</span>
                  <strong>{format(live?.co2, 't')}</strong>
                </div>
                <div>
                  <span>Trees Planted</span>
                  <strong>{live?.plantTrees ?? '—'}</strong>
                </div>
              </div>
            </section>
          )}

          <section className="info-panel">
            <div className="chart-header">
              <div>
                <p className="eyebrow">INTELLIGENT SOLAR MANAGEMENT (ML)</p>
                <h3>
                  {mlStatus?.status || 'OFFLINE'} · {mlStatus?.active_mode || 'General Mode'}
                </h3>
                <p className="muted">
                  {mlStatus?.shading_window?.note || '5.8 kWp PV · 16 kWh Battery · STH-5KTL-LS-P'}
                </p>
              </div>
              <div className="chart-controls">
                <button
                  type="button"
                  className="quiet small-btn"
                  onClick={() => syncMl7Days(7)}
                >
                  📚 Train 7 Days
                </button>
                <button
                  type="button"
                  className="quiet small-btn"
                  onClick={() => triggerMlAction('test-trigger', 'Test Trigger')}
                >
                  ⚡ Test Trigger
                </button>
                <button
                  type="button"
                  className="quiet small-btn"
                  onClick={() => triggerMlAction('train', 'Retrain Model')}
                >
                  ↻ Retrain Model ({mlStatus?.sample_count ?? 0}/{mlStatus?.min_train_samples ?? 10})
                </button>
              </div>
            </div>
            {mlMessage && <p className="muted" style={{ marginTop: 8 }}>{mlMessage}</p>}
            {mlStatus?.soc_verification && (
              <div className="detail-grid" style={{ marginTop: 14 }}>
                <div>
                  <span>Reported vs Calculated SOC</span>
                  <strong>
                    {mlStatus.soc_verification.reported_soc_pct}% / {mlStatus.soc_verification.calculated_soc_pct}%
                  </strong>
                  <small>
                    {mlStatus.soc_verification.soc_status} (Δ {mlStatus.soc_verification.soc_error_pct}%)
                  </small>
                </div>
                <div>
                  <span>DOD Floor</span>
                  <strong>{mlStatus.soc_verification.dod_floor_pct}% min</strong>
                  <small>{mlStatus.mode_check?.dod_pct ?? 80}% DOD limit</small>
                </div>
                <div>
                  <span>True Charging / Discharging</span>
                  <strong>
                    {mlStatus.soc_verification.true_charging_kwh} / {mlStatus.soc_verification.true_discharging_kwh} kWh
                  </strong>
                  <small>Portal swap corrected</small>
                </div>
                <div>
                  <span>Mode Compliance & ML</span>
                  <strong>{mlStatus.mode_check?.compliant ? 'Compliant' : 'Warning'}</strong>
                  <small>
                    {mlStatus.model_trained
                      ? `ML: ${mlStatus.ml_prediction?.predicted_mode || 'Trained'} (${Math.round((mlStatus.ml_prediction?.mode_confidence || 0) * 100)}%)`
                      : 'Collecting samples'}
                  </small>
                </div>
                {mlStatus?.insights && (
                  <>
                    <div>
                      <span>Battery Runtime to DOD</span>
                      <strong>
                        {mlStatus.insights.hours_to_dod !== null && mlStatus.insights.hours_to_dod !== undefined
                          ? `${mlStatus.insights.hours_to_dod} hrs`
                          : 'Charging / Idle'}
                      </strong>
                      <small>{mlStatus.insights.usable_kwh_remaining} kWh usable above DOD</small>
                    </div>
                    <div>
                      <span>Self-Sufficiency & Forecast</span>
                      <strong>
                        {mlStatus.insights.self_sufficiency_pct !== null && mlStatus.insights.self_sufficiency_pct !== undefined
                          ? `${mlStatus.insights.self_sufficiency_pct}%`
                          : '—'}
                      </strong>
                      <small>
                        {mlStatus.ml_prediction?.expected_pv_kw !== null && mlStatus.ml_prediction?.expected_pv_kw !== undefined
                          ? `Exp PV ${mlStatus.ml_prediction.expected_pv_kw} kW · Load ${mlStatus.ml_prediction.expected_load_kw ?? '—'} kW`
                          : 'Training baseline...'}
                      </small>
                    </div>
                  </>
                )}
                {mlStatus?.weather_pv_check && (
                  <div>
                    <span>WeatherAPI ({mlStatus.weather_pv_check.location})</span>
                    <strong>
                      {mlStatus.weather_pv_check.pv_health} · {mlStatus.weather_pv_check.temp_c}°C
                    </strong>
                    <small>
                      {mlStatus.weather_pv_check.condition} · Cloud {mlStatus.weather_pv_check.cloud_pct}% · Rain {mlStatus.weather_pv_check.precip_mm} mm · Exp PV {mlStatus.weather_pv_check.weather_expected_pv_w} W
                    </small>
                  </div>
                )}
              </div>
            )}
            {mlStatus?.insights?.recommendations?.length > 0 && (
              <div style={{ marginTop: 12, display: 'grid', gap: 6 }}>
                {mlStatus.insights.recommendations.map((rec, i) => (
                  <small key={i} style={{ color: '#9ee6cf' }}>• {rec}</small>
                ))}
              </div>
            )}
            {mlStatus?.mode_counts && Object.keys(mlStatus.mode_counts).length > 0 && (
              <p className="muted" style={{ marginTop: 10, fontSize: '0.78rem' }}>
                Learned Mode Distribution ({mlStatus.sample_count} samples):{' '}
                {Object.entries(mlStatus.mode_counts).map(([m, c]) => `${m}: ${c}`).join(' · ')}
              </p>
            )}
          </section>

          {weather && (
            <section className="weather-card">
              <div className="weather-now">
                <span className="eyebrow">LOCAL WEATHER</span>
                <h3>
                  {weather.current?.weather || 'Weather'} · {weather.current?.temp ?? '—'}°C
                </h3>
                <p className="muted">
                  Humidity {weather.current?.humidity ?? '—'}% · Wind {weather.current?.windSpeed ?? '—'}{' '}
                  {weather.current?.windDir || ''}
                </p>
              </div>
              <div className="weather-forecast">
                {(weather.daily || []).slice(0, 4).map((day, idx) => (
                  <div className="forecast-day" key={day.date || idx}>
                    <span>{day.date || `Day ${idx + 1}`}</span>
                    <b>{day.weather || day.textDay || '—'}</b>
                    <small>
                      {day.tempMin ?? '—'}° / {day.tempMax ?? '—'}°C
                    </small>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="chart-section">
            <div className="chart-header">
              <div>
                <h2>Power & Energy History</h2>
                <p>
                  {period === 'day'
                    ? '10-minute PV, Load, Battery, Grid & SOC telemetry.'
                    : 'PV Production, Grid Feed-in, Purchased, Battery & Load energy.'}
                </p>
              </div>
              <div className="chart-controls">
                <div className="periods">
                  {Object.entries(periodNames).map(([key, label]) => (
                    <button
                      type="button"
                      key={key}
                      className={period === key ? 'selected' : ''}
                      onClick={() => handlePeriodChange(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {period !== 'total' && (
                  <div className="date-nav">
                    <button
                      type="button"
                      className="quiet small-btn"
                      onClick={() => setChartDate((d) => shiftDateStr(period, d, -1))}
                      title="Previous"
                    >
                      ‹
                    </button>
                    {period === 'day' && (
                      <input
                        type="date"
                        value={chartDate}
                        onChange={(e) => setChartDate(e.target.value)}
                      />
                    )}
                    {period === 'month' && (
                      <input
                        type="month"
                        value={chartDate}
                        onChange={(e) => setChartDate(e.target.value)}
                      />
                    )}
                    {period === 'year' && (
                      <input
                        type="number"
                        min="2015"
                        max="2099"
                        value={chartDate}
                        onChange={(e) => setChartDate(e.target.value)}
                      />
                    )}
                    <button
                      type="button"
                      className="quiet small-btn"
                      onClick={() => setChartDate((d) => shiftDateStr(period, d, 1))}
                      title="Next"
                    >
                      ›
                    </button>
                    <button
                      type="button"
                      className="quiet small-btn"
                      onClick={() => setChartDate(todayStr(period))}
                    >
                      Today
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  className="quiet small-btn"
                  disabled={!overviewCurve.length}
                  onClick={() =>
                    downloadCsv(`sunways-${period}-${chartDate || 'total'}.csv`, overviewCurve)
                  }
                >
                  ↓ Export CSV
                </button>
              </div>
            </div>

            <InteractiveChart
              curve={overviewCurve}
              seriesDefs={overviewSeries}
              mode={period === 'day' ? 'line' : 'bar'}
              period={period}
            />
          </section>

          <details className="raw-card">
            <summary>Raw portal data</summary>
            <pre>{JSON.stringify({ live: rawData, chart: chartRaw, weather }, null, 2)}</pre>
          </details>
        </section>
      ) : (
        <section className="dashboard">
          <section className="hero">
            <div>
              <p className="eyebrow">DEVICE TELEMETRY</p>
              <h1>{selectedDevice?.deviceName || 'Inverter'}</h1>
              <p className="muted">
                SN: {selectedDevice?.deviceSn || '—'} · Model: {selectedDevice?.modeltype || '—'} ·{' '}
                {selectedDevice?.communicationmodeDesc || ''}
              </p>
            </div>
            <div className="device-controls">
              {devices.length > 1 && (
                <select
                  value={selectedDeviceId}
                  onChange={(e) => setSelectedDeviceId(e.target.value)}
                >
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.deviceName} ({d.deviceSn})
                    </option>
                  ))}
                </select>
              )}
              <div className="periods">
                <button
                  type="button"
                  className={deviceSubTab === 'realtime' ? 'selected' : ''}
                  onClick={() => setDeviceSubTab('realtime')}
                >
                  Real-time Info
                </button>
                <button
                  type="button"
                  className={deviceSubTab === 'history' ? 'selected' : ''}
                  onClick={() => setDeviceSubTab('history')}
                >
                  Historical Info
                </button>
              </div>
            </div>
          </section>

          {deviceSubTab === 'realtime' ? (
            <>
              <div className="metric-grid">
                <article className="metric-card">
                  <span>PV Power</span>
                  <strong>{format(deviceInfo?.ppvInput ?? live?.pac, 'W')}</strong>
                </article>
                <article className="metric-card">
                  <span>E-today</span>
                  <strong>{format(deviceInfo?.eday ?? live?.eDay, 'kWh')}</strong>
                </article>
                <article className="metric-card">
                  <span>E-total</span>
                  <strong>
                    {format(
                      deviceInfo?.cumulative?.etotal ?? deviceInfo?.etotal ?? live?.eTotal,
                      deviceInfo?.cumulative?.etotalUnit || 'kWh',
                    )}
                  </strong>
                </article>
                <article className="metric-card">
                  <span>Battery SOC / SOH</span>
                  <strong>
                    {format(deviceInfo?.soc ?? live?.soc, '%')} / {format(deviceInfo?.soh, '%')}
                  </strong>
                </article>
              </div>

              <section className="info-panel">
                <h3>Device & Inverter Details</h3>
                <div className="detail-grid">
                  <div>
                    <span>Device Name</span>
                    <strong>{deviceInfo?.deviceName || selectedDevice?.deviceName || '—'}</strong>
                  </div>
                  <div>
                    <span>Serial Number</span>
                    <strong>{deviceInfo?.deviceSn || selectedDevice?.deviceSn || '—'}</strong>
                  </div>
                  <div>
                    <span>Check Code</span>
                    <strong>{deviceInfo?.deviceCheckCode || selectedDevice?.deviceCheckCode || '—'}</strong>
                  </div>
                  <div>
                    <span>Model</span>
                    <strong>{deviceInfo?.modeltype || selectedDevice?.modeltype || '—'}</strong>
                  </div>
                  <div>
                    <span>Operation Mode</span>
                    <strong>{deviceInfo?.hybirdWorkModeStr || deviceInfo?.hybirdWorkMode || '—'}</strong>
                  </div>
                  <div>
                    <span>Battery Type</span>
                    <strong>{deviceInfo?.batteryTypeCodeStr || '—'}</strong>
                  </div>
                  <div>
                    <span>Battery V / I</span>
                    <strong>
                      {format(deviceInfo?.batteryV, 'V')} / {format(deviceInfo?.batteryI, 'A')}
                    </strong>
                  </div>
                  <div>
                    <span>Inverter / Battery Temp</span>
                    <strong>
                      {format(deviceInfo?.temperature1, '°C')} /{' '}
                      {format(deviceInfo?.bmsPackTemperature, '°C')}
                    </strong>
                  </div>
                </div>
              </section>
            </>
          ) : (
            <section className="chart-section">
              <div className="chart-header">
                <div>
                  <h2>{activeDeviceGroup.label}</h2>
                  <p>Device historical curves from Sunways telemetry API.</p>
                </div>
                <div className="chart-controls">
                  <div className="periods">
                    {DEVICE_METRIC_GROUPS.map((g) => (
                      <button
                        type="button"
                        key={g.id}
                        className={deviceMetricGroup === g.id ? 'selected' : ''}
                        onClick={() => setDeviceMetricGroup(g.id)}
                      >
                        {g.label}
                      </button>
                    ))}
                  </div>
                  <div className="date-nav">
                    <button
                      type="button"
                      className="quiet small-btn"
                      onClick={() =>
                        setDeviceDate((d) => shiftDateStr(activeDeviceGroup.period, d, -1))
                      }
                    >
                      ‹
                    </button>
                    <input
                      type={activeDeviceGroup.period === 'month' ? 'month' : 'date'}
                      value={
                        activeDeviceGroup.period === 'month' ? deviceDate.slice(0, 7) : deviceDate
                      }
                      onChange={(e) => setDeviceDate(e.target.value)}
                    />
                    <button
                      type="button"
                      className="quiet small-btn"
                      onClick={() =>
                        setDeviceDate((d) => shiftDateStr(activeDeviceGroup.period, d, 1))
                      }
                    >
                      ›
                    </button>
                  </div>
                  <button
                    type="button"
                    className="quiet small-btn"
                    disabled={!deviceChart?.curve?.length}
                    onClick={() =>
                      downloadCsv(
                        `sunways-device-${deviceMetricGroup}-${deviceDate}.csv`,
                        deviceChart?.curve || [],
                      )
                    }
                  >
                    ↓ Export CSV
                  </button>
                </div>
              </div>

              <InteractiveChart
                curve={deviceChart?.curve || []}
                seriesDefs={activeDeviceGroup.series}
                mode={activeDeviceGroup.period === 'month' ? 'bar' : 'line'}
                period={activeDeviceGroup.period}
              />
            </section>
          )}

          <details className="raw-card">
            <summary>Raw device data</summary>
            <pre>{JSON.stringify({ devices, deviceInfo, deviceChart }, null, 2)}</pre>
          </details>
        </section>
      )}
    </main>
  )
}

createRoot(document.getElementById('root')).render(<App />)
