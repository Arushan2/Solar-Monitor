import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Progress,
  TabsList,
  TabsTrigger,
} from './components/ui.jsx'
import './styles.css'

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
  { key: 'power', label: 'PV Power', unit: 'kW', color: '#f59e0b' },
  { key: 'loadPower', label: 'Load Power', unit: 'kW', color: '#3b82f6' },
  { key: 'battery', label: 'Battery Power', unit: 'kW', color: '#10b981' },
  { key: 'pMeter', label: 'Meter Power', unit: 'kW', color: '#f43f5e' },
  { key: 'soc', label: 'Battery SOC', unit: '%', color: '#a855f7', axis: 'right' },
]

const OVERVIEW_ENERGY_SERIES = (unit = 'kWh') => [
  { key: 'eTotal', label: 'PV Production', unit, color: '#f59e0b' },
  { key: 'eSell', label: 'Grid Feed-in', unit, color: '#10b981' },
  { key: 'eBuy', label: 'Energy Purchased', unit, color: '#f43f5e' },
  { key: 'batteryCharge', label: 'Charging Energy', unit, color: '#06b6d4' },
  { key: 'batteryDischarge', label: 'Discharging Energy', unit, color: '#a855f7' },
  { key: 'load', label: 'Load Consumption', unit, color: '#3b82f6' },
]

const DEVICE_METRIC_GROUPS = [
  {
    id: 'power',
    label: 'Power & Load',
    period: 'day',
    iecPath: '',
    series: [
      { key: 'ppvInput', label: 'PV Input Power', unit: 'W', color: '#f59e0b' },
      { key: 'pload', label: 'Load Power', unit: 'W', color: '#3b82f6' },
    ],
  },
  {
    id: 'pv',
    label: 'PV Voltage & Current',
    period: 'day',
    iecPath: 'vpv1,vpv2,ipv1,ipv2',
    series: [
      { key: 'vpv1', label: 'PV1 Voltage', unit: 'V', color: '#f59e0b' },
      { key: 'vpv2', label: 'PV2 Voltage', unit: 'V', color: '#fb923c' },
      { key: 'ipv1', label: 'PV1 Current', unit: 'A', color: '#10b981' },
      { key: 'ipv2', label: 'PV2 Current', unit: 'A', color: '#06b6d4' },
    ],
  },
  {
    id: 'battery',
    label: 'Battery Parameters',
    period: 'day',
    iecPath: 'soc,soh,batteryV,batteryI,minCellVoltage,maxCellVoltage',
    series: [
      { key: 'soc', label: 'SOC', unit: '%', color: '#a855f7', axis: 'right' },
      { key: 'soh', label: 'SOH', unit: '%', color: '#10b981', axis: 'right' },
      { key: 'batteryV', label: 'Battery Voltage', unit: 'V', color: '#f59e0b' },
      { key: 'batteryI', label: 'Battery Current', unit: 'A', color: '#3b82f6' },
      { key: 'minCellVoltage', label: 'Min Cell V', unit: 'V', color: '#06b6d4' },
      { key: 'maxCellVoltage', label: 'Max Cell V', unit: 'V', color: '#f43f5e' },
    ],
  },
  {
    id: 'temp',
    label: 'Temperatures',
    period: 'day',
    iecPath: 'temperature1,bmsPackTemperature',
    series: [
      { key: 'temperature1', label: 'Inverter Temp', unit: '°C', color: '#f43f5e' },
      { key: 'bmsPackTemperature', label: 'Battery Temp', unit: '°C', color: '#10b981' },
    ],
  },
  {
    id: 'month',
    label: 'Daily Energy (Month)',
    period: 'month',
    iecPath: '',
    series: [
      { key: 'epvDay', label: 'PV Energy', unit: 'kWh', color: '#f59e0b' },
      { key: 'eloadUpDay', label: 'Load Energy', unit: 'kWh', color: '#3b82f6' },
      { key: 'esellDay', label: 'Grid Feed-in', unit: 'kWh', color: '#10b981' },
      { key: 'ebuyDay', label: 'Purchased', unit: 'kWh', color: '#f43f5e' },
      { key: 'ebatteryChargeDaily', label: 'Charged', unit: 'kWh', color: '#06b6d4' },
      { key: 'ebatteryDischargeDaily', label: 'Discharged', unit: 'kWh', color: '#a855f7' },
    ],
  },
]

function downloadCsv(filename, rows) {
  if (!rows?.length) return
  const keys = Array.from(new Set(rows.flatMap((r) => Object.keys(r))))
  const lines = [
    keys.join(','),
    ...rows.map((row) => keys.map((k) => JSON.stringify(row[k] ?? '')).join(',')),
  ]
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

function EnergyFlowDiagram({ live }) {
  const pv = Number(live?.pac || 0)
  const load = Number(live?.pLoad || 0)
  const backup = Number(live?.totalBackupPower || 0)
  const grid = Number(live?.pmeterTotal || 0)
  const batt = Number(live?.batteryP || 0)
  const soc = Number(live?.soc || 0)

  // Determine physical energy directions
  const pvFlow = pv > 15
  const loadFlow = load > 15
  const backupFlow = backup > 15
  const gridImporting = grid > 20
  const gridExporting = grid < -20
  const battCharging = (pv > load + 50 && Math.abs(batt) > 20) || batt < -20
  const battDischarging = !battCharging && batt > 20

  const battLabel = battCharging ? 'Charging' : battDischarging ? 'Discharging' : 'Idle'
  const gridLabel = gridImporting ? 'Importing' : gridExporting ? 'Exporting' : 'Idle'

  return (
    <svg className="flow-svg" viewBox="0 0 640 245" role="img" aria-label="Live energy flow">
      {/* Solar PV -> Inverter */}
      <path
        id="path-pv"
        d="M 135 54 L 260 98"
        className={`flow-line ${pvFlow ? 'flow-line-active' : ''}`}
        stroke={pvFlow ? '#f59e0b' : '#27272a'}
      />
      {/* Grid <-> Inverter */}
      <path
        id="path-grid"
        d="M 135 154 L 260 112"
        className={`flow-line ${gridImporting ? 'flow-line-active' : gridExporting ? 'flow-line-reverse' : ''}`}
        stroke={gridImporting ? '#f43f5e' : gridExporting ? '#10b981' : '#27272a'}
      />
      {/* Inverter -> Home Load */}
      <path
        id="path-load"
        d="M 380 98 L 505 54"
        className={`flow-line ${loadFlow ? 'flow-line-active' : ''}`}
        stroke={loadFlow ? '#3b82f6' : '#27272a'}
      />
      {/* Inverter <-> Battery */}
      <path
        id="path-batt"
        d="M 380 112 L 505 154"
        className={`flow-line ${battCharging ? 'flow-line-active' : battDischarging ? 'flow-line-reverse' : ''}`}
        stroke={battCharging ? '#10b981' : battDischarging ? '#a855f7' : '#27272a'}
      />
      {/* Inverter -> Backup Load */}
      <path
        id="path-backup"
        d="M 320 144 L 320 176"
        className={`flow-line ${backupFlow ? 'flow-line-active' : ''}`}
        stroke={backupFlow ? '#06b6d4' : '#27272a'}
      />

      {/* Animated directional energy dots */}
      {pvFlow && (
        <circle r="3.5" fill="#f59e0b">
          <animateMotion dur="1.4s" repeatCount="indefinite" path="M 135 54 L 260 98" />
        </circle>
      )}
      {loadFlow && (
        <circle r="3.5" fill="#3b82f6">
          <animateMotion dur="1.4s" repeatCount="indefinite" path="M 380 98 L 505 54" />
        </circle>
      )}
      {gridImporting && (
        <circle r="3.5" fill="#f43f5e">
          <animateMotion dur="1.4s" repeatCount="indefinite" path="M 135 154 L 260 112" />
        </circle>
      )}
      {gridExporting && (
        <circle r="3.5" fill="#10b981">
          <animateMotion dur="1.4s" repeatCount="indefinite" path="M 260 112 L 135 154" />
        </circle>
      )}
      {battCharging && (
        <circle r="3.5" fill="#10b981">
          <animateMotion dur="1.4s" repeatCount="indefinite" path="M 380 112 L 505 154" />
        </circle>
      )}
      {battDischarging && (
        <circle r="3.5" fill="#a855f7">
          <animateMotion dur="1.4s" repeatCount="indefinite" path="M 505 154 L 380 112" />
        </circle>
      )}
      {backupFlow && (
        <circle r="3.5" fill="#06b6d4">
          <animateMotion dur="1.1s" repeatCount="indefinite" path="M 320 144 L 320 176" />
        </circle>
      )}

      {/* Solar PV */}
      <g transform="translate(15, 18)">
        <rect width="120" height="72" rx="10" fill="#09090b" stroke={pvFlow ? '#f59e0b' : '#27272a'} />
        <text x="14" y="25" fill="#a1a1aa" fontSize="11">☀ Solar PV</text>
        <text x="14" y="52" fill="#fafafa" fontSize="15" fontWeight="700" fontFamily="JetBrains Mono, monospace">
          {format(live?.pac, live?.pacUnit || 'W')}
        </text>
      </g>

      {/* Grid */}
      <g transform="translate(15, 118)">
        <rect width="120" height="72" rx="10" fill="#09090b" stroke={gridImporting ? '#f43f5e' : gridExporting ? '#10b981' : '#27272a'} />
        <text x="14" y="24" fill="#a1a1aa" fontSize="11">⚡ Grid · {gridLabel}</text>
        <text x="14" y="52" fill="#fafafa" fontSize="15" fontWeight="700" fontFamily="JetBrains Mono, monospace">
          {format(live?.pmeterTotal, live?.pmeterTotalUnit || 'W')}
        </text>
      </g>

      {/* Inverter Hub */}
      <g transform="translate(260, 62)">
        <rect width="120" height="82" rx="12" fill="#18181b" stroke="#10b981" strokeWidth="1.5" />
        <text x="60" y="26" textAnchor="middle" fill="#34d399" fontSize="11" fontWeight="600">INVERTER</text>
        <text x="60" y="47" textAnchor="middle" fill="#fafafa" fontSize="13" fontWeight="700">
          {live?.instatlledPowerValue || live?.componentCapacity || '5.8'} {live?.instatlledPowerUnit || 'kWp'}
        </text>
        <text x="60" y="66" textAnchor="middle" fill="#71717a" fontSize="10">STH-5KTL-LS-P</text>
      </g>

      {/* Backup Load */}
      <g transform="translate(250, 176)">
        <rect width="140" height="58" rx="10" fill="#09090b" stroke={backupFlow ? '#06b6d4' : '#27272a'} />
        <text x="70" y="21" textAnchor="middle" fill="#a1a1aa" fontSize="11">↯ Backup Load</text>
        <text x="70" y="44" textAnchor="middle" fill="#fafafa" fontSize="14" fontWeight="700" fontFamily="JetBrains Mono, monospace">
          {format(live?.totalBackupPower, live?.totalBackupPowerUnit || 'W')}
        </text>
      </g>

      {/* Home Load */}
      <g transform="translate(505, 18)">
        <rect width="120" height="72" rx="10" fill="#09090b" stroke={loadFlow ? '#3b82f6' : '#27272a'} />
        <text x="14" y="25" fill="#a1a1aa" fontSize="11">⌂ Home Load</text>
        <text x="14" y="52" fill="#fafafa" fontSize="15" fontWeight="700" fontFamily="JetBrains Mono, monospace">
          {format(live?.pLoad, live?.pLoadUnit || 'W')}
        </text>
      </g>

      {/* Battery */}
      <g transform="translate(505, 118)">
        <rect width="120" height="72" rx="10" fill="#09090b" stroke={battCharging ? '#10b981' : battDischarging ? '#a855f7' : '#27272a'} />
        <text x="14" y="24" fill="#a1a1aa" fontSize="11">🔋 {soc}% · {battLabel}</text>
        <text x="14" y="52" fill="#fafafa" fontSize="15" fontWeight="700" fontFamily="JetBrains Mono, monospace">
          {format(live?.batteryP, live?.batteryPUnit || 'W')}
        </text>
      </g>
    </svg>
  )
}

function WeatherForecastChart({ hours }) {
  const [hoverIdx, setHoverIdx] = useState(null)
  if (!hours?.length) return null

  const width = 720
  const height = 210
  const pad = { top: 20, right: 40, bottom: 32, left: 42 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom

  const x = (i) => pad.left + (i / Math.max(1, hours.length - 1)) * plotW
  const yPct = (v) => pad.top + (1 - Math.max(0, Math.min(100, v)) / 100) * plotH
  const temps = hours.map((h) => Number(h.temp_c || 25))
  const tMin = Math.floor(Math.min(...temps) - 2)
  const tMax = Math.ceil(Math.max(...temps) + 2)
  const yTemp = (t) => pad.top + (1 - (t - tMin) / Math.max(1, tMax - tMin)) * plotH

  const cloudArea = [
    `M ${x(0)},${yPct(0)}`,
    ...hours.map((h, i) => `L ${x(i)},${yPct(h.cloud)}`),
    `L ${x(hours.length - 1)},${yPct(0)} Z`,
  ].join(' ')

  const tempLine = hours.map((h, i) => `${x(i)},${yTemp(h.temp_c)}`).join(' ')
  const hover = hoverIdx !== null ? hours[hoverIdx] : null

  return (
    <div className="chart-stage">
      <div className="legend">
        <span className="legend-pill"><i style={{ background: '#64748b' }} />Cloud %</span>
        <span className="legend-pill"><i style={{ background: '#06b6d4' }} />Rain Chance %</span>
        <span className="legend-pill"><i style={{ background: '#f59e0b' }} />Temp °C</span>
      </div>
      <svg
        className="power-chart"
        viewBox={`0 0 ${width} ${height}`}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          const relX = ((e.clientX - rect.left) / rect.width) * width
          const ratio = Math.max(0, Math.min(1, (relX - pad.left) / Math.max(1, plotW)))
          setHoverIdx(Math.round(ratio * (hours.length - 1)))
        }}
        onMouseLeave={() => setHoverIdx(null)}
      >
        {[0, 25, 50, 75, 100].map((pct) => (
          <g key={pct}>
            <line x1={pad.left} x2={width - pad.right} y1={yPct(pct)} y2={yPct(pct)} className="grid-line" />
            <text x={pad.left - 8} y={yPct(pct) + 4} textAnchor="end">{pct}%</text>
          </g>
        ))}

        {/* Cloud Cover Area */}
        <path d={cloudArea} fill="rgba(148, 163, 184, 0.22)" stroke="#94a3b8" strokeWidth="1.5" />

        {/* Rain Chance Bars */}
        {hours.map((h, i) => {
          const barW = Math.max(3, (plotW / hours.length) * 0.45)
          const hVal = Number(h.chance_of_rain || 0)
          return (
            <rect
              key={i}
              x={x(i) - barW / 2}
              y={yPct(hVal)}
              width={barW}
              height={Math.max(1, yPct(0) - yPct(hVal))}
              fill="rgba(6, 182, 212, 0.55)"
              rx="2"
            />
          )
        })}

        {/* Temperature Line */}
        <polyline points={tempLine} fill="none" stroke="#f59e0b" strokeWidth="2.5" strokeLinecap="round" />

        {/* Right axis min/max temp */}
        <text x={width - pad.right + 6} y={pad.top + 6} textAnchor="start" fill="#f59e0b">{tMax}°C</text>
        <text x={width - pad.right + 6} y={height - pad.bottom} textAnchor="start" fill="#f59e0b">{tMin}°C</text>

        {hours.filter((_, i) => i % 4 === 0 || i === hours.length - 1).map((h) => {
          const idx = hours.indexOf(h)
          return (
            <text key={idx} x={x(idx)} y={height - 10} textAnchor="middle">
              {String(h.time || '').slice(11, 16)}
            </text>
          )
        })}

        {hoverIdx !== null && (
          <line x1={x(hoverIdx)} x2={x(hoverIdx)} y1={pad.top} y2={height - pad.bottom} className="hover-line" />
        )}
      </svg>

      {hover && (
        <div className="chart-tooltip">
          <strong>{String(hover.time || '').slice(11, 16)} · {hover.condition?.text}</strong>
          <div className="tooltip-row"><i style={{ background: '#f59e0b' }} /><span>Temperature</span><b>{hover.temp_c}°C</b></div>
          <div className="tooltip-row"><i style={{ background: '#94a3b8' }} /><span>Cloud Cover</span><b>{hover.cloud}%</b></div>
          <div className="tooltip-row"><i style={{ background: '#06b6d4' }} /><span>Rain Chance</span><b>{hover.chance_of_rain}%</b></div>
        </div>
      )}
    </div>
  )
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

  const width = 960
  const height = 310
  const pad = { top: 22, right: 48, bottom: 36, left: 56 }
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
    if (period === 'month' && /^\d{1,2}$/.test(raw)) return `Day ${raw}`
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
                    rx="3"
                    fill={s.color}
                    opacity={hoverIdx === null || hoverIdx === ptIdx ? 0.92 : 0.4}
                  />
                )
              })
            })
            : activeSeries.map((s) => {
              const yFn = s.axis === 'right' ? yRight : yLeft
              const coords = curve
                .map((pt, i) => {
                  const v = Number(pt[s.key])
                  return Number.isFinite(v) ? [x(i), yFn(v)] : null
                })
                .filter(Boolean)
              if (!coords.length) return null
              const points = coords.map(([cx, cy]) => `${cx},${cy}`).join(' ')
              const zeroY = yLeft(0)
              const areaPath =
                s.axis !== 'right' && (s.key === 'power' || s.key === 'ppvInput')
                  ? `M ${coords[0][0]},${zeroY} L ${coords.map(([cx, cy]) => `${cx},${cy}`).join(' L ')} L ${coords[coords.length - 1][0]},${zeroY} Z`
                  : null
              return (
                <g key={s.key}>
                  {areaPath && <path d={areaPath} fill={s.color} opacity="0.1" />}
                  <polyline
                    points={points}
                    fill="none"
                    stroke={s.color}
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={s.axis === 'right' ? '5 4' : undefined}
                  />
                </g>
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
            <text key={idx} x={x(idx)} y={height - 10} textAnchor="middle">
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

  const [overview, setOverview] = useState(null)
  const [rawData, setRawData] = useState(null)
  const [weatherApi, setWeatherApi] = useState(null)
  const [sunwaysWeather, setSunwaysWeather] = useState(null)
  const [showRevenue, setShowRevenue] = useState(false)

  const [period, setPeriod] = useState('day')
  const [summaryPeriod, setSummaryPeriod] = useState('day')
  const [energySummary, setEnergySummary] = useState({})
  const [chartDate, setChartDate] = useState(() => todayStr('day'))
  const [chart, setChart] = useState(null)
  const [chartRaw, setChartRaw] = useState(null)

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
  const [pvForecast, setPvForecast] = useState(null)
  const [mlMessage, setMlMessage] = useState('')
  const [waMessage, setWaMessage] = useState('')
  const [waSending, setWaSending] = useState(false)
  const [waSchedule, setWaSchedule] = useState({ enabled: true, times: ['12:00', '17:00', '20:00'], to: '', configured: false })
  const [newTimeSlot, setNewTimeSlot] = useState('09:00')
  const [waPreview, setWaPreview] = useState('')
  const [waScheduleMsg, setWaScheduleMsg] = useState('')

  const live = overview?.data ?? overview

  const loadEnergySummary = useCallback(async () => {
    try {
      const tz = String(-new Date().getTimezoneOffset() || 330)
      const [mRes, yRes, tRes] = await Promise.all([
        fetch(`/api/session/chart?period=month&date=${todayStr('month')}&tzOffset=${tz}`).then((r) => (r.ok ? r.json() : null)),
        fetch(`/api/session/chart?period=year&date=${todayStr('year')}&tzOffset=${tz}`).then((r) => (r.ok ? r.json() : null)),
        fetch(`/api/session/chart?period=total&date=&tzOffset=${tz}`).then((r) => (r.ok ? r.json() : null)),
      ])
      const sumCurve = (rows) =>
        (rows || []).reduce(
          (acc, r) => ({
            eTotal: acc.eTotal + Number(r.eTotal || 0),
            load: acc.load + Number(r.load || 0),
            chg: acc.chg + Number(r.batteryDischarge || 0), // swapped portal truth
            dis: acc.dis + Number(r.batteryCharge || 0), // swapped portal truth
            eSell: acc.eSell + Number(r.eSell || 0),
            eBuy: acc.eBuy + Number(r.eBuy || 0),
          }),
          { eTotal: 0, load: 0, chg: 0, dis: 0, eSell: 0, eBuy: 0 },
        )
      const monthCurve = mRes?.data?.data?.curve || []
      const todayNum = new Date().getDate()
      const todayRow = monthCurve.find((r) => Number(r.date) === todayNum) || {}
      setEnergySummary({
        day: {
          unit: 'kWh',
          eTotal: Number(todayRow.eTotal || 0),
          load: Number(todayRow.load || 0),
          chg: Number(todayRow.batteryDischarge || 0),
          dis: Number(todayRow.batteryCharge || 0),
          eSell: Number(todayRow.eSell || 0),
          eBuy: Number(todayRow.eBuy || 0),
        },
        month: { unit: 'kWh', ...sumCurve(monthCurve) },
        year: { unit: 'kWh', ...sumCurve(yRes?.data?.data?.curve) },
        total: { unit: 'MWh', ...sumCurve(tRes?.data?.data?.curve) },
      })
    } catch {
      // ignore
    }
  }, [])

  const loadLiveData = useCallback(async () => {
    setState('loading')
    setError('')
    try {
      const [liveRes, wxApiRes] = await Promise.all([
        fetch('/api/session/live'),
        fetch('/api/session/weatherapi').catch(() => null),
        loadEnergySummary(),
      ])
      const json = await liveRes.json()
      setRawData(json)
      if (!liveRes.ok) throw new Error(json.message)
      setOverview(json.data)
      setUpdatedAt(new Date())
      setState('ready')

      if (wxApiRes && wxApiRes.ok) {
        const wxJson = await wxApiRes.json().catch(() => null)
        if (wxJson?.data) setWeatherApi(wxJson.data)
      }

      const basic = json.data?.basic || json.data?.data
      if (basic?.longitude && basic?.latitude) {
        const wRes = await fetch(
          `/api/session/weather?location=${encodeURIComponent(`${basic.longitude},${basic.latitude}`)}&timezone=${encodeURIComponent(basic.timezoneCode || 'Asia/Colombo')}`,
        )
        if (wRes.ok) {
          const wJson = await wRes.json()
          setSunwaysWeather(wJson.data?.data || null)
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
      if (data.pvForecast?.prediction) setPvForecast(data.pvForecast.prediction)
      setMlMessage(`Trained with ${data.backfill?.total_samples ?? data.status?.sample_count ?? 0} samples (${days}d) + ${data.pvForecast?.trained?.hourly_sample_count ?? 0} hourly weather+PV samples.`)
    } catch (err) {
      setMlMessage(err.message)
    }
  }, [])

  const loadPvForecast = useCallback(async () => {
    try {
      const res = await fetch('/api/ml-pv-forecast')
      if (res.ok) {
        const json = await res.json()
        if (json?.data) setPvForecast(json.data)
      }
    } catch {
      // ignore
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
      } else {
        loadPvForecast()
      }
    } catch {
      // ML optional
    }
  }, [syncMl7Days, loadPvForecast])

  const loadWaSchedule = useCallback(async () => {
    try {
      const [sRes, pRes] = await Promise.all([
        fetch('/api/whatsapp/schedule'),
        fetch('/api/whatsapp/report'),
      ])
      if (sRes.ok) setWaSchedule(await sRes.json())
      if (pRes.ok) {
        const pJson = await pRes.json()
        if (pJson?.report) setWaPreview(pJson.report)
      }
    } catch {
      // ignore
    }
  }, [])

  const saveWaSchedule = useCallback(async (nextSchedule) => {
    setWaScheduleMsg('Saving schedule…')
    try {
      const res = await fetch('/api/whatsapp/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nextSchedule),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message || 'Failed to save schedule')
      setWaSchedule(data)
      setWaScheduleMsg('Schedule saved!')
    } catch (err) {
      setWaScheduleMsg(err.message)
    }
  }, [])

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

  const triggerMlAction = useCallback(
    async (endpoint, label) => {
      setMlMessage('')
      try {
        const res = await fetch(`/api/ml/${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data.detail || data.message || `${label} failed`)
        if (endpoint === 'test-trigger') setMlStatus(data)
        else await loadMlStatus()
        setMlMessage(`${label} succeeded.`)
      } catch (err) {
        setMlMessage(err.message)
      }
    },
    [loadMlStatus],
  )

  const refreshAll = useCallback(async () => {
    try {
      const ka = await fetch('/api/session/keepalive')
      if (ka.status === 401) {
        setAuthenticated(false)
        return
      }
    } catch {
      // ignore transient keepalive error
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
    loadWaSchedule()
  }, [authenticated, loadLiveData, loadDevices, loadMlStatus, loadWaSchedule])

  useEffect(() => {
    if (!authenticated || !waSchedule?.enabled || !(waSchedule.times || []).length) return undefined
    const checkBrowserSchedule = () => {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Colombo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date())
      const get = (t) => parts.find((p) => p.type === t)?.value || ''
      const hhmm = `${get('hour')}:${get('minute')}`
      const slotKey = `${get('year')}-${get('month')}-${get('day')} ${hhmm}`
      if ((waSchedule.times || []).includes(hhmm) && window.localStorage.getItem('wa_last_slot') !== slotKey) {
        window.localStorage.setItem('wa_last_slot', slotKey)
        sendWhatsAppReport()
      }
    }
    const timer = window.setInterval(checkBrowserSchedule, 30_000)
    return () => window.clearInterval(timer)
  }, [authenticated, waSchedule, sendWhatsAppReport])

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
    setWeatherApi(null)
    setSunwaysWeather(null)
    setDevices([])
    setDeviceInfo(null)
    setError('')
    setState('disconnected')
  }

  const overviewCurve = chart?.data?.curve || []
  const overviewSeries = useMemo(
    () => (period === 'day' ? OVERVIEW_DAY_SERIES : OVERVIEW_ENERGY_SERIES(period === 'total' ? 'MWh' : 'kWh')),
    [period],
  )
  const activeDeviceGroup =
    DEVICE_METRIC_GROUPS.find((g) => g.id === deviceMetricGroup) || DEVICE_METRIC_GROUPS[0]

  const mlBadgeVariant =
    mlStatus?.status === 'ALERT'
      ? 'danger'
      : mlStatus?.status === 'WARNING'
        ? 'warning'
        : mlStatus?.status === 'NORMAL'
          ? 'success'
          : 'default'

  const hourlyWeather = useMemo(() => {
    const days = weatherApi?.forecast?.forecastday || []
    return days.flatMap((d) => d.hour || []).slice(0, 24)
  }, [weatherApi])

  const forecastDays = weatherApi?.forecast?.forecastday || []
  const curWx = weatherApi?.current

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">☀</div>
          <div>
            <span className="brand-title">Solar Monitor</span>
            <span className="brand-sub">Sunways STH-5KTL-LS-P · Station {form.stationId}</span>
          </div>
        </div>

        {authenticated && (
          <div className="topbar-actions">
            <TabsList>
              <TabsTrigger active={activeTab === 'overview'} onClick={() => setActiveTab('overview')}>
                Overview
              </TabsTrigger>
              <TabsTrigger active={activeTab === 'device'} onClick={() => setActiveTab('device')}>
                Device Info {devices.length ? `(${devices.length})` : ''}
              </TabsTrigger>
              <TabsTrigger active={activeTab === 'autoreport'} onClick={() => { setActiveTab('autoreport'); loadWaSchedule() }}>
                Auto Report
              </TabsTrigger>
            </TabsList>

            <Button size="sm" onClick={() => setAutoRefresh((v) => !v)}>
              {autoRefresh ? `⏱ Auto: ${secondsLeft}s` : '⏱ Auto: Off'}
            </Button>
            <Button size="sm" onClick={sendWhatsAppReport} disabled={waSending}>
              {waSending ? 'Sending…' : '📲 Send WhatsApp'}
            </Button>
            <Button size="sm" onClick={refreshAll}>
              ↻ Refresh
            </Button>
            <Button variant="ghost" size="sm" onClick={signOut}>
              Sign out
            </Button>
          </div>
        )}
      </header>

      {!authenticated ? (
        <Card className="login-card">
          <Badge variant="info">SUNWAYS PORTAL CONNECTOR</Badge>
          <h1>Connect your energy system</h1>
          <p className="muted">Sign in with your Sunways Portal account to view live telemetry, ML diagnostics, and weather forecasts.</p>
          <form className="login-form" onSubmit={signIn}>
            <label>
              Portal Email
              <input required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="username" />
            </label>
            <label>
              Portal Password
              <input required type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="current-password" />
            </label>
            <label>
              Station ID
              <input required value={form.stationId} onChange={(e) => setForm({ ...form, stationId: e.target.value })} />
            </label>
            <Button variant="primary" type="submit" disabled={state === 'loading'}>
              {state === 'loading' ? 'Signing in…' : 'Sign in'}
            </Button>
          </form>
          {error && (
            <div className="alert-banner error" style={{ marginTop: 16 }}>
              <span><strong>Sign-in failed:</strong> {error}</span>
            </div>
          )}
        </Card>
      ) : activeTab === 'overview' ? (
        <div className="dashboard">
          <div className="hero-row">
            <div>
              <Badge variant={live?.allInverterOffline ? 'danger' : 'success'}>
                {live?.allInverterOffline ? '● SYSTEM OFFLINE' : '● SYSTEM ONLINE'} · {live?.timezoneCode || 'Asia/Colombo'}
              </Badge>
              <h1>{live?.name || `Station ${form.stationId}`}</h1>
              <p className="muted">
                {live?.approximateAddress || live?.address || 'Jaffna, Sri Lanka'} · Grid-tied {live?.installTime ? String(live.installTime).slice(0, 10) : '—'} ·{' '}
                {updatedAt ? `Updated ${updatedAt.toLocaleTimeString()}` : 'Refreshing…'}
              </p>
            </div>
            <Badge variant="info">Today: {format(live?.eDay, live?.eDayUnit || 'kWh')} ({live?.currencySymbol || 'රු.'} {format(live?.earningsDay)})</Badge>
          </div>

          {error && <div className="alert-banner error"><strong>Live update failed:</strong> {error}</div>}
          {waMessage && <div className="alert-banner"><span>{waMessage}</span><Button size="sm" variant="ghost" onClick={() => setWaMessage('')}>✕</Button></div>}

          {/* Period Energy Summary (Day / Month / Year / Lifetime) */}
          {(() => {
            const curSum = energySummary[summaryPeriod] || {}
            const u = curSum.unit || (summaryPeriod === 'total' ? 'MWh' : 'kWh')
            const earningMap = {
              day: live?.earningsDay,
              month: live?.earningsMonth,
              year: live?.earningsYear,
              total: live?.earningsTotal,
            }
            const labelMap = { day: 'Today', month: 'This Month', year: 'This Year', total: 'Lifetime' }
            return (
              <Card>
                <CardHeader>
                  <div>
                    <CardTitle>Energy Consumption & Production — {labelMap[summaryPeriod]}</CardTitle>
                    <CardDescription>
                      All energy parameters from Sunways Portal (battery Charge/Discharge corrected).
                    </CardDescription>
                  </div>
                  <div className="chart-controls">
                    <Badge variant="success">
                      {live?.currencySymbol || 'රු.'} {format(earningMap[summaryPeriod])} earned
                    </Badge>
                    <TabsList>
                      {Object.entries(labelMap).map(([k, lbl]) => (
                        <TabsTrigger key={k} active={summaryPeriod === k} onClick={() => setSummaryPeriod(k)}>
                          {lbl}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </div>
                </CardHeader>
                <CardContent>
                  <div className="energy-kpi-grid">
                    <div className="stat-tile">
                      <span>☀ PV Production</span>
                      <strong style={{ color: '#f59e0b' }}>{format(curSum.eTotal, u)}</strong>
                      <small>Solar generated</small>
                    </div>
                    <div className="stat-tile">
                      <span>⌂ Load Consumption</span>
                      <strong style={{ color: '#3b82f6' }}>{format(curSum.load, u)}</strong>
                      <small>Total home usage</small>
                    </div>
                    <div className="stat-tile">
                      <span>🔋 Charging Energy</span>
                      <strong style={{ color: '#10b981' }}>{format(curSum.chg, u)}</strong>
                      <small>Into 16 kWh battery</small>
                    </div>
                    <div className="stat-tile">
                      <span>🔋 Discharging Energy</span>
                      <strong style={{ color: '#a855f7' }}>{format(curSum.dis, u)}</strong>
                      <small>From 16 kWh battery</small>
                    </div>
                    <div className="stat-tile">
                      <span>↑ Grid Feed-in</span>
                      <strong style={{ color: '#06b6d4' }}>{format(curSum.eSell, u)}</strong>
                      <small>Exported to grid</small>
                    </div>
                    <div className="stat-tile">
                      <span>↓ Energy Purchased</span>
                      <strong style={{ color: '#f43f5e' }}>{format(curSum.eBuy, u)}</strong>
                      <small>Imported from grid</small>
                    </div>
                  </div>
                </CardContent>
              </Card>
            )
          })()}

          {/* Energy Flow + Yield Summary */}
          <div className="bento-2col">
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Live Energy Flow</CardTitle>
                  <CardDescription>Real-time power distribution across PV, Battery, Grid & Home Load.</CardDescription>
                </div>
              </CardHeader>
              <CardContent>
                <EnergyFlowDiagram live={live} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Yield & Revenue</CardTitle>
                  <CardDescription>Daily, monthly, and lifetime generation metrics.</CardDescription>
                </div>
                <Button size="sm" variant="ghost" onClick={() => setShowRevenue((v) => !v)}>
                  {showRevenue ? 'Less' : 'More'}
                </Button>
              </CardHeader>
              <CardContent>
                <div className="stat-tiles">
                  <div className="stat-tile">
                    <span>Today’s Yield</span>
                    <strong>{format(live?.eDay, live?.eDayUnit || 'kWh')}</strong>
                    <small>{live?.currencySymbol || 'රු.'} {format(live?.earningsDay)}</small>
                  </div>
                  <div className="stat-tile">
                    <span>This Month</span>
                    <strong>{format(live?.eMonth, live?.eMonthUnit || 'kWh')}</strong>
                    <small>{live?.currencySymbol || 'රු.'} {format(live?.earningsMonth)}</small>
                  </div>
                  <div className="stat-tile">
                    <span>Lifetime Energy</span>
                    <strong>{format(live?.eTotal, live?.eTotalUnit || 'kWh')}</strong>
                    <small>{live?.currencySymbol || 'රු.'} {format(live?.earningsTotal)}</small>
                  </div>
                  <div className="stat-tile">
                    <span>CO₂ & Trees</span>
                    <strong>{format(live?.co2, 't')}</strong>
                    <small>{live?.plantTrees || 0} trees equivalent</small>
                  </div>
                </div>
                {showRevenue && (
                  <div className="stat-tiles" style={{ marginTop: 12 }}>
                    <div className="stat-tile">
                      <span>Annual Yield</span>
                      <strong>{format(live?.eYear, live?.eYearUnit || 'kWh')}</strong>
                      <small>{live?.currencySymbol || 'රු.'} {format(live?.earningsYear)}</small>
                    </div>
                    <div className="stat-tile">
                      <span>Grid-Tied Date</span>
                      <strong>{live?.installTime ? String(live.installTime).slice(0, 10) : '—'}</strong>
                      <small>{live?.powerstationTypeName || 'Hybrid Residential'}</small>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Weather Current + Graphical Forecast */}
          {(curWx || sunwaysWeather) && (
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Weather & Solar Forecast — {weatherApi?.location?.name || 'Manipay, Jaffna'}</CardTitle>
                  <CardDescription>Current conditions, 24-hour cloud/rain/temp chart & 3-day outlook.</CardDescription>
                </div>
                {mlStatus?.weather_pv_check && (
                  <Badge variant={mlStatus.weather_pv_check.pv_health === 'UNDERPERFORMING' ? 'warning' : 'success'}>
                    PV Health: {mlStatus.weather_pv_check.pv_health}
                  </Badge>
                )}
              </CardHeader>
              <CardContent>
                <div className="weather-grid">
                  <div className="weather-hero-box">
                    <div className="weather-temp-row">
                      {curWx?.condition?.icon && <img src={`https:${curWx.condition.icon}`} alt="" width="48" height="48" />}
                      <div>
                        <div className="weather-temp">{curWx?.temp_c ?? sunwaysWeather?.current?.temp ?? '—'}°C</div>
                        <p className="muted">{curWx?.condition?.text || sunwaysWeather?.current?.weather || '—'}</p>
                      </div>
                    </div>
                    <div className="weather-mini-grid">
                      <div><span>Cloud Cover</span><strong>{curWx?.cloud ?? '—'}%</strong></div>
                      <div><span>Precipitation</span><strong>{curWx?.precip_mm ?? 0} mm</strong></div>
                      <div><span>Humidity</span><strong>{curWx?.humidity ?? sunwaysWeather?.current?.humidity ?? '—'}%</strong></div>
                      <div><span>UV Index</span><strong>{curWx?.uv ?? '—'}</strong></div>
                    </div>
                  </div>

                  {hourlyWeather.length > 0 ? (
                    <WeatherForecastChart hours={hourlyWeather} />
                  ) : (
                    <div className="chart-empty">Hourly WeatherAPI chart loading…</div>
                  )}
                </div>

                {forecastDays.length > 0 && (
                  <div className="forecast-strip">
                    {forecastDays.map((fd) => (
                      <div className="forecast-pill" key={fd.date}>
                        <span className="muted">{fd.date}</span>
                        <strong>{fd.day?.condition?.text}</strong>
                        <span>{fd.day?.mintemp_c}° / {fd.day?.maxtemp_c}°C · Rain {fd.day?.daily_chance_of_rain}%</span>
                        <small className="muted">☀ {fd.astro?.sunrise} – {fd.astro?.sunset}</small>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* Intelligent Solar Management (ML) */}
          <Card>
            <CardHeader>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <Badge variant={mlBadgeVariant}>{mlStatus?.status || 'OFFLINE'}</Badge>
                  <Badge variant="info">{mlStatus?.active_mode || 'General Mode'}</Badge>
                </div>
                <CardTitle>Intelligent Solar Management (ML)</CardTitle>
                <CardDescription>{mlStatus?.shading_window?.note || '5.8 kWp PV · 16 kWh Battery · STH-5KTL-LS-P'}</CardDescription>
              </div>
              <div className="chart-controls">
                <Button size="sm" onClick={() => syncMl7Days(7)}>📚 Train 7 Days</Button>
                <Button size="sm" onClick={() => triggerMlAction('test-trigger', 'Test Trigger')}>⚡ Test Trigger</Button>
                <Button size="sm" onClick={() => triggerMlAction('train', 'Retrain Model')}>
                  ↻ Retrain ({mlStatus?.sample_count ?? 0})
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {mlMessage && <p className="muted" style={{ marginBottom: 12 }}>{mlMessage}</p>}
              {mlStatus?.soc_verification && (
                <div className="ml-grid">
                  <div className="stat-tile">
                    <span>Reported vs Calculated SOC</span>
                    <strong>{mlStatus.soc_verification.reported_soc_pct}% / {mlStatus.soc_verification.calculated_soc_pct}%</strong>
                    <small>{mlStatus.soc_verification.soc_status} (Δ {mlStatus.soc_verification.soc_error_pct}%)</small>
                  </div>
                  <div className="stat-tile">
                    <span>DOD Floor</span>
                    <strong>{mlStatus.soc_verification.dod_floor_pct}% min</strong>
                    <small>{mlStatus.mode_check?.dod_pct ?? 80}% DOD limit</small>
                  </div>
                  <div className="stat-tile">
                    <span>True Charging / Discharging</span>
                    <strong>{mlStatus.soc_verification.true_charging_kwh} / {mlStatus.soc_verification.true_discharging_kwh} kWh</strong>
                    <small>Portal swap corrected</small>
                  </div>
                  <div className="stat-tile">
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
                      <div className="stat-tile">
                        <span>Battery Runtime to DOD</span>
                        <strong>{mlStatus.insights.hours_to_dod !== null ? `${mlStatus.insights.hours_to_dod} hrs` : 'Charging / Idle'}</strong>
                        <small>{mlStatus.insights.usable_kwh_remaining} kWh usable</small>
                      </div>
                      <div className="stat-tile">
                        <span>Self-Sufficiency & Forecast</span>
                        <strong>{mlStatus.insights.self_sufficiency_pct !== null ? `${mlStatus.insights.self_sufficiency_pct}%` : '—'}</strong>
                        <small>Exp PV {mlStatus.ml_prediction?.expected_pv_kw ?? '—'} kW · Load {mlStatus.ml_prediction?.expected_load_kw ?? '—'} kW</small>
                      </div>
                    </>
                  )}
                </div>
              )}
              {mlStatus?.insights?.recommendations?.length > 0 && (
                <div className="rec-list">
                  {mlStatus.insights.recommendations.map((rec, i) => (
                    <small key={i}>• {rec}</small>
                  ))}
                </div>
              )}

              <div style={{ marginTop: 18, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
                {pvForecast?.model_trained ? (
                  <>
                    <div className="ml-grid" style={{ marginBottom: 14 }}>
                      <div className="stat-tile">
                        <span>Today Predicted PV</span>
                        <strong>{pvForecast.today_predicted_kwh ?? '—'} kWh</strong>
                        <small>{pvForecast.today_date || 'Today'}</small>
                      </div>
                      <div className="stat-tile">
                        <span>Tomorrow Predicted PV</span>
                        <strong>{pvForecast.tomorrow_predicted_kwh ?? '—'} kWh</strong>
                        <small>{pvForecast.tomorrow_date || 'Tomorrow'}</small>
                      </div>
                      <div className="stat-tile">
                        <span>Hourly Weather+PV Model</span>
                        <strong>
                          {pvForecast.accuracy_pct !== null && pvForecast.accuracy_pct !== undefined
                            ? `${pvForecast.accuracy_pct}% acc`
                            : `${pvForecast.hourly_sample_count ?? 0} hrs`}
                        </strong>
                        <small>
                          {pvForecast.training_days ?? 0}d ({pvForecast.hourly_sample_count ?? 0} hrs) · MAE {pvForecast.mae_kw ?? '—'} kW · Cal ×{pvForecast.calibration_factor ?? 1}
                        </small>
                      </div>
                    </div>
                    {pvForecast.unavailable_reason && (
                      <p className="muted" style={{ marginBottom: 10 }}>
                        ⚠ Forecast note: {pvForecast.unavailable_reason}
                      </p>
                    )}
                    {pvForecast.today_hourly?.length > 0 && (
                      <InteractiveChart
                        curve={(pvForecast.today_hourly || []).map((pt, idx) => ({
                          dateStamp: `${String(pt.hour).padStart(2, '0')}:00`,
                          todayKw: pt.predicted_pv_kw,
                          tomorrowKw: pvForecast.tomorrow_hourly?.[idx]?.predicted_pv_kw ?? null,
                        }))}
                        seriesDefs={[
                          { key: 'todayKw', label: 'Today Predicted PV', unit: 'kW', color: '#f59e0b' },
                          { key: 'tomorrowKw', label: 'Tomorrow Predicted PV', unit: 'kW', color: '#10b981' },
                        ]}
                        mode="line"
                        period="day"
                      />
                    )}
                  </>
                ) : (
                  <div className="alert-banner">
                    <span>
                      <strong>PV Forecast Unavailable:</strong>{' '}
                      {pvForecast?.unavailable_reason || 'Model not trained yet — click Train 7 Days to load Weather+PV history.'}
                    </span>
                    <Button size="sm" onClick={() => syncMl7Days(7)}>📚 Train 7 Days</Button>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Power & Energy History Chart */}
          <Card>
            <CardHeader>
              <div>
                <CardTitle>Power & Energy History</CardTitle>
                <CardDescription>
                  {period === 'day'
                    ? '10-minute PV, Load, Battery, Grid & SOC telemetry.'
                    : 'PV Production, Grid Feed-in, Purchased, Battery & Load energy.'}
                </CardDescription>
              </div>
              <div className="chart-controls">
                <TabsList>
                  {['day', 'month', 'year', 'total'].map((key) => (
                    <TabsTrigger
                      key={key}
                      active={period === key}
                      onClick={() => {
                        setPeriod(key)
                        setChartDate(todayStr(key))
                      }}
                    >
                      {key[0].toUpperCase() + key.slice(1)}
                    </TabsTrigger>
                  ))}
                </TabsList>

                {period !== 'total' && (
                  <div className="date-nav">
                    <Button size="sm" onClick={() => setChartDate((d) => shiftDateStr(period, d, -1))}>‹</Button>
                    {period === 'day' && <input type="date" value={chartDate} onChange={(e) => setChartDate(e.target.value)} />}
                    {period === 'month' && <input type="month" value={chartDate} onChange={(e) => setChartDate(e.target.value)} />}
                    {period === 'year' && <input type="number" min="2015" max="2099" value={chartDate} onChange={(e) => setChartDate(e.target.value)} />}
                    <Button size="sm" onClick={() => setChartDate((d) => shiftDateStr(period, d, 1))}>›</Button>
                    <Button size="sm" onClick={() => setChartDate(todayStr(period))}>Today</Button>
                  </div>
                )}

                <Button
                  size="sm"
                  disabled={!overviewCurve.length}
                  onClick={() => downloadCsv(`sunways-${period}-${chartDate || 'total'}.csv`, overviewCurve)}
                >
                  ↓ CSV
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <InteractiveChart
                curve={overviewCurve}
                seriesDefs={overviewSeries}
                mode={period === 'day' ? 'line' : 'bar'}
                period={period}
              />
            </CardContent>
          </Card>

          <Card className="raw-card">
            <details>
              <summary>Raw Portal & Weather Data</summary>
              <pre>{JSON.stringify({ live: rawData, chart: chartRaw, weatherApi, sunwaysWeather }, null, 2)}</pre>
            </details>
          </Card>
        </div>
      ) : activeTab === 'autoreport' ? (
        <div className="dashboard">
          <div className="hero-row">
            <div>
              <Badge variant={waSchedule.enabled ? 'success' : 'default'}>
                {waSchedule.enabled ? '● AUTO REPORT ENABLED' : '○ AUTO REPORT PAUSED'} · {waSchedule.timezone || 'Asia/Colombo'}
              </Badge>
              <h1>WhatsApp Auto Report</h1>
              <p className="muted">Configure automatic daily report times, recipient number, and preview the live message.</p>
            </div>
            <div className="chart-controls">
              <Button size="sm" onClick={loadWaSchedule}>↻ Refresh Preview</Button>
              <Button variant="primary" size="sm" onClick={sendWhatsAppReport} disabled={waSending}>
                {waSending ? 'Sending…' : '📲 Send Report Now'}
              </Button>
            </div>
          </div>

          {waMessage && <div className="alert-banner"><span>{waMessage}</span><Button size="sm" variant="ghost" onClick={() => setWaMessage('')}>✕</Button></div>}
          {waScheduleMsg && <div className="alert-banner"><span>{waScheduleMsg}</span><Button size="sm" variant="ghost" onClick={() => setWaScheduleMsg('')}>✕</Button></div>}

          <div className="bento-2col">
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Schedule & Trigger Times</CardTitle>
                  <CardDescription>Runs automatically in Sri Lanka time (Asia/Colombo).</CardDescription>
                </div>
                <Button
                  size="sm"
                  variant={waSchedule.enabled ? 'primary' : 'outline'}
                  onClick={() => saveWaSchedule({ ...waSchedule, enabled: !waSchedule.enabled })}
                >
                  {waSchedule.enabled ? 'Enabled' : 'Disabled'}
                </Button>
              </CardHeader>
              <CardContent>
                <div style={{ display: 'grid', gap: 14 }}>
                  <label style={{ display: 'grid', gap: 6, fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                    Recipient WhatsApp Number (E.164 without +)
                    <input
                      value={waSchedule.to || ''}
                      onChange={(e) => setWaSchedule((s) => ({ ...s, to: e.target.value }))}
                      placeholder="94740006798"
                    />
                  </label>

                  <div>
                    <span className="muted" style={{ display: 'block', marginBottom: 8 }}>Configured Trigger Times (HH:MM)</span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                      {(waSchedule.times || []).map((t) => (
                        <span key={t} className="legend-pill">
                          <strong>{t}</strong>
                          <button
                            type="button"
                            style={{ background: 'none', border: 0, color: '#fb7185', cursor: 'pointer', padding: '0 2px' }}
                            onClick={() =>
                              saveWaSchedule({ ...waSchedule, times: (waSchedule.times || []).filter((x) => x !== t) })
                            }
                          >
                            ✕
                          </button>
                        </span>
                      ))}
                    </div>
                    <div className="date-nav">
                      <input
                        type="time"
                        value={newTimeSlot}
                        onChange={(e) => setNewTimeSlot(e.target.value)}
                      />
                      <Button
                        size="sm"
                        onClick={() => {
                          if (!newTimeSlot) return
                          saveWaSchedule({
                            ...waSchedule,
                            times: Array.from(new Set([...(waSchedule.times || []), newTimeSlot])).sort(),
                          })
                        }}
                      >
                        + Add Time
                      </Button>
                      <Button variant="primary" size="sm" onClick={() => saveWaSchedule(waSchedule)}>
                        Save Schedule
                      </Button>
                    </div>
                  </div>

                  <div className="stat-tile">
                    <span>24/7 Cloud Cron URL (for cron-job.org every 5 min)</span>
                    <small style={{ color: '#34d399', wordBreak: 'break-all' }}>
                      {window.location.origin}/api/cron/whatsapp?checkSchedule=1
                    </small>
                    <small>Last sent: {waSchedule.lastSentAt ? new Date(waSchedule.lastSentAt).toLocaleString() : 'Never'}</small>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Live Message Preview</CardTitle>
                  <CardDescription>Exact text delivered to WhatsApp.</CardDescription>
                </div>
              </CardHeader>
              <CardContent>
                <pre style={{
                  margin: 0,
                  padding: 14,
                  borderRadius: 10,
                  background: '#09090b',
                  border: '1px solid var(--border)',
                  color: '#e4e4e7',
                  font: '0.78rem/1.55 JetBrains Mono, monospace',
                  whiteSpace: 'pre-wrap',
                }}>
                  {waPreview || 'Loading preview…'}
                </pre>
              </CardContent>
            </Card>
          </div>
        </div>
      ) : (
        <div className="dashboard">
          <div className="hero-row">
            <div>
              <Badge variant="info">INVERTER TELEMETRY</Badge>
              <h1>{selectedDevice?.deviceName || 'Inverter'}</h1>
              <p className="muted">SN: {selectedDevice?.deviceSn || '—'} · Model: {selectedDevice?.modeltype || '—'}</p>
            </div>
            <div className="chart-controls">
              {devices.length > 1 && (
                <select value={selectedDeviceId} onChange={(e) => setSelectedDeviceId(e.target.value)}>
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>{d.deviceName} ({d.deviceSn})</option>
                  ))}
                </select>
              )}
              <TabsList>
                <TabsTrigger active={deviceSubTab === 'realtime'} onClick={() => setDeviceSubTab('realtime')}>Real-time Info</TabsTrigger>
                <TabsTrigger active={deviceSubTab === 'history'} onClick={() => setDeviceSubTab('history')}>Historical Info</TabsTrigger>
              </TabsList>
            </div>
          </div>

          {deviceSubTab === 'realtime' ? (
            <>
              <div className="kpi-grid">
                <Card className="kpi-card"><div className="kpi-top"><span>PV Power</span></div><div className="kpi-value">{format(deviceInfo?.ppvInput ?? live?.pac, 'W')}</div></Card>
                <Card className="kpi-card"><div className="kpi-top"><span>E-today</span></div><div className="kpi-value">{format(deviceInfo?.eday ?? live?.eDay, 'kWh')}</div></Card>
                <Card className="kpi-card"><div className="kpi-top"><span>E-total</span></div><div className="kpi-value">{format(deviceInfo?.cumulative?.etotal ?? deviceInfo?.etotal ?? live?.eTotal, deviceInfo?.cumulative?.etotalUnit || 'kWh')}</div></Card>
                <Card className="kpi-card"><div className="kpi-top"><span>Battery SOC / SOH</span></div><div className="kpi-value">{format(deviceInfo?.soc ?? live?.soc, '%')} / {format(deviceInfo?.soh, '%')}</div></Card>
              </div>
              <Card>
                <CardHeader><CardTitle>Device & Inverter Details</CardTitle></CardHeader>
                <CardContent>
                  <div className="ml-grid">
                    <div className="stat-tile"><span>Device Name</span><strong>{deviceInfo?.deviceName || selectedDevice?.deviceName || '—'}</strong></div>
                    <div className="stat-tile"><span>Serial Number</span><strong>{deviceInfo?.deviceSn || selectedDevice?.deviceSn || '—'}</strong></div>
                    <div className="stat-tile"><span>Check Code</span><strong>{deviceInfo?.deviceCheckCode || selectedDevice?.deviceCheckCode || '—'}</strong></div>
                    <div className="stat-tile"><span>Operation Mode</span><strong>{deviceInfo?.hybirdWorkModeStr || deviceInfo?.hybirdWorkMode || '—'}</strong></div>
                    <div className="stat-tile"><span>Battery Type</span><strong>{deviceInfo?.batteryTypeCodeStr || '—'}</strong></div>
                    <div className="stat-tile"><span>Battery V / I</span><strong>{format(deviceInfo?.batteryV, 'V')} / {format(deviceInfo?.batteryI, 'A')}</strong></div>
                    <div className="stat-tile"><span>Inverter / Batt Temp</span><strong>{format(deviceInfo?.temperature1, '°C')} / {format(deviceInfo?.bmsPackTemperature, '°C')}</strong></div>
                  </div>
                </CardContent>
              </Card>
            </>
          ) : (
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>{activeDeviceGroup.label}</CardTitle>
                  <CardDescription>Device historical telemetry curves.</CardDescription>
                </div>
                <div className="chart-controls">
                  <TabsList>
                    {DEVICE_METRIC_GROUPS.map((g) => (
                      <TabsTrigger key={g.id} active={deviceMetricGroup === g.id} onClick={() => setDeviceMetricGroup(g.id)}>
                        {g.label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  <div className="date-nav">
                    <Button size="sm" onClick={() => setDeviceDate((d) => shiftDateStr(activeDeviceGroup.period, d, -1))}>‹</Button>
                    <input
                      type={activeDeviceGroup.period === 'month' ? 'month' : 'date'}
                      value={activeDeviceGroup.period === 'month' ? deviceDate.slice(0, 7) : deviceDate}
                      onChange={(e) => setDeviceDate(e.target.value)}
                    />
                    <Button size="sm" onClick={() => setDeviceDate((d) => shiftDateStr(activeDeviceGroup.period, d, 1))}>›</Button>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                <InteractiveChart
                  curve={deviceChart?.curve || []}
                  seriesDefs={activeDeviceGroup.series}
                  mode={activeDeviceGroup.period === 'month' ? 'bar' : 'line'}
                  period={activeDeviceGroup.period}
                />
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </main>
  )
}

createRoot(document.getElementById('root')).render(<App />)
