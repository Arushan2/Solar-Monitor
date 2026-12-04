import React from 'react'

export function Card({ className = '', children, ...props }) {
  return (
    <section className={`ui-card ${className}`} {...props}>
      {children}
    </section>
  )
}

export function CardHeader({ className = '', children }) {
  return <div className={`ui-card-header ${className}`}>{children}</div>
}

export function CardTitle({ className = '', children }) {
  return <h3 className={`ui-card-title ${className}`}>{children}</h3>
}

export function CardDescription({ className = '', children }) {
  return <p className={`ui-card-desc ${className}`}>{children}</p>
}

export function CardContent({ className = '', children }) {
  return <div className={`ui-card-content ${className}`}>{children}</div>
}

export function Badge({ variant = 'default', className = '', children }) {
  return <span className={`ui-badge ui-badge-${variant} ${className}`}>{children}</span>
}

export function Button({ variant = 'outline', size = 'default', className = '', children, ...props }) {
  return (
    <button
      type={props.type || 'button'}
      className={`ui-btn ui-btn-${variant} ui-btn-${size} ${className}`}
      {...props}
    >
      {children}
    </button>
  )
}

export function Progress({ value = 0, className = '' }) {
  const pct = Math.max(0, Math.min(100, Number(value) || 0))
  return (
    <div className={`ui-progress ${className}`} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className="ui-progress-indicator" style={{ width: `${pct}%` }} />
    </div>
  )
}

export function TabsList({ className = '', children }) {
  return <div className={`ui-tabs-list ${className}`}>{children}</div>
}

export function TabsTrigger({ active = false, className = '', children, ...props }) {
  return (
    <button
      type="button"
      className={`ui-tabs-trigger ${active ? 'active' : ''} ${className}`}
      {...props}
    >
      {children}
    </button>
  )
}

export function Separator({ className = '' }) {
  return <hr className={`ui-separator ${className}`} />
}

export function Table({ className = '', children }) {
  return (
    <div className="ui-table-wrap">
      <table className={`ui-table ${className}`}>{children}</table>
    </div>
  )
}

export function TableHeader({ className = '', children }) {
  return <thead className={`ui-table-header ${className}`}>{children}</thead>
}

export function TableBody({ className = '', children }) {
  return <tbody className={`ui-table-body ${className}`}>{children}</tbody>
}

export function TableRow({ className = '', children, ...props }) {
  return (
    <tr className={`ui-table-row ${className}`} {...props}>
      {children}
    </tr>
  )
}

export function TableHead({ className = '', children }) {
  return <th className={`ui-table-head ${className}`}>{children}</th>
}

export function TableCell({ className = '', children }) {
  return <td className={`ui-table-cell ${className}`}>{children}</td>
}
