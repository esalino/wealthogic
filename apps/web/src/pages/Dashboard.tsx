import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { getValueHistory, type ValueInterval, type ValuePoint, type ValueHistory } from '../api/performance'
import { formatDate } from '../lib/datetime'

const fmtCurrency = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const fmtCompact = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 })

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Point dates are calendar dates serialized as UTC midnight, so they're read
// back with the UTC getters (see lib/datetime).
function periodLabel(p: ValuePoint, interval: ValueInterval, isLast: boolean) {
  const d = new Date(p.date)
  if (interval === 'yearly') return isLast ? `${d.getUTCFullYear()} YTD` : String(d.getUTCFullYear())
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

// Past this many bars, label only quarter starts so the axis doesn't crowd.
const MAX_LABELED_BARS = 18

function axisLabel(p: ValuePoint, i: number, points: ValuePoint[], interval: ValueInterval) {
  const d = new Date(p.date)
  if (interval === 'yearly') return String(d.getUTCFullYear())
  const month = d.getUTCMonth()
  const showYear = month === 0 || i === 0
  if (points.length > MAX_LABELED_BARS && month % 3 !== 0 && i !== 0) return null
  return { month: MONTHS[month], year: showYear ? String(d.getUTCFullYear()) : '' }
}

// Gridline steps: the smallest "nice" step that fits the max in ~4 lines.
function niceTicks(max: number): number[] {
  if (max <= 0) return [0]
  const rough = max / 4
  const mag = Math.pow(10, Math.floor(Math.log10(rough)))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rough) ?? 10 * mag
  const ticks = []
  for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(v)
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step)
  return ticks
}

// Estimated bars carry a stripe texture as well as a lighter fill, so the
// distinction never rests on color alone.
const ESTIMATED_TEXTURE = {
  backgroundImage:
    'repeating-linear-gradient(45deg, rgba(255,255,255,0.55) 0 3px, transparent 3px 7px)',
}

function IntervalToggle({ value, onChange }: { value: ValueInterval; onChange: (v: ValueInterval) => void }) {
  const options: { value: ValueInterval; label: string }[] = [
    { value: 'monthly', label: 'Monthly' },
    { value: 'yearly', label: 'Yearly' },
  ]
  return (
    <div className="inline-flex p-0.5 bg-surface-container-high rounded-lg" role="group" aria-label="Interval">
      {options.map((o) => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          aria-pressed={value === o.value}
          className={`px-3 py-1.5 rounded-md text-label-sm font-semibold transition-colors ${
            value === o.value ? 'bg-surface-container-lowest text-on-surface shadow-sm' : 'text-on-surface-variant hover:text-on-surface'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

function ValueChart({ history }: { history: ValueHistory }) {
  const [hovered, setHovered] = useState<number | null>(null)
  const { points, interval } = history
  const max = Math.max(...points.map((p) => p.value), 0)
  const ticks = niceTicks(max)
  const top = ticks[ticks.length - 1] || 1
  const anyEstimated = points.some((p) => p.estimated)

  return (
    <div>
      <div className="flex">
        {/* Y axis labels */}
        <div className="relative h-56 w-14 flex-shrink-0">
          {ticks.map((t) => (
            <span
              key={t}
              className="absolute right-2 text-label-sm text-on-surface-variant tabular-nums"
              style={{ bottom: `${(t / top) * 100}%`, transform: 'translateY(50%)' }}
            >
              {fmtCompact(t)}
            </span>
          ))}
        </div>

        {/* Plot */}
        <div className="relative flex-1 h-56">
          {ticks.map((t) => (
            <div
              key={t}
              className={`absolute inset-x-0 border-t ${t === 0 ? 'border-outline-variant' : 'border-outline-variant/40'}`}
              style={{ bottom: `${(t / top) * 100}%` }}
            />
          ))}
          <div className="absolute inset-0 flex items-end gap-[2px]">
            {points.map((p, i) => {
              const isLast = i === points.length - 1
              const fill = isLast ? 'bg-secondary' : 'bg-primary-fixed-dim'
              const height = Math.max(0, (p.value / top) * 100)
              return (
                // The whole column is the hit target, not just the bar.
                <div
                  key={p.date}
                  className="relative flex-1 h-full flex items-end cursor-default"
                  onMouseEnter={() => setHovered(i)}
                  onMouseLeave={() => setHovered(null)}
                >
                  <div
                    className={`w-full max-w-12 mx-auto rounded-t ${fill} ${hovered === i ? 'opacity-80' : ''} ${p.estimated ? 'opacity-70' : ''}`}
                    style={{ height: `${height}%`, ...(p.estimated ? ESTIMATED_TEXTURE : {}) }}
                  />
                  {hovered === i && (
                    <div
                      className={`absolute bottom-full mb-2 z-10 w-56 bg-inverse-surface text-white rounded-lg shadow-card p-3 pointer-events-none ${
                        i < points.length / 2 ? 'left-0' : 'right-0'
                      }`}
                    >
                      <p className="text-label-sm text-white/70 mb-1">
                        {isLast ? `Today · ${formatDate(p.date)}` : formatDate(p.date)}
                      </p>
                      <p className="text-body-lg font-semibold tabular-nums mb-2">{fmtCurrency(p.value)}</p>
                      <div className="flex justify-between text-label-sm tabular-nums">
                        <span className="text-white/70">Positions</span>
                        <span>{fmtCurrency(p.positions)}</span>
                      </div>
                      <div className="flex justify-between text-label-sm tabular-nums">
                        <span className="text-white/70">Cash</span>
                        <span>{fmtCurrency(p.cash)}</span>
                      </div>
                      {p.estimated && (
                        <p className="mt-2 text-label-sm text-white/70">Some positions valued at an older price.</p>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {/* X axis labels */}
      <div className="flex ml-14 mt-2 gap-[2px]">
        {points.map((p, i) => {
          const label = axisLabel(p, i, points, interval)
          return (
            <div key={p.date} className="flex-1 min-w-0 text-center overflow-visible whitespace-nowrap">
              {typeof label === 'string' && <span className="text-label-sm text-on-surface-variant">{label}</span>}
              {label && typeof label === 'object' && (
                <>
                  <span className="block text-label-sm text-on-surface-variant">{label.month}</span>
                  <span className="block text-label-sm text-on-surface-variant/70 h-4">{label.year}</span>
                </>
              )}
            </div>
          )
        })}
      </div>

      {anyEstimated && (
        <div className="flex items-center gap-2 mt-4 text-label-sm text-on-surface-variant">
          <span className="inline-block w-3 h-3 rounded-sm bg-primary-fixed-dim opacity-70" style={ESTIMATED_TEXTURE} />
          Estimated - some holdings had no price near that date
        </div>
      )}
    </div>
  )
}

function ValueTable({ history }: { history: ValueHistory }) {
  const { points, interval } = history
  return (
    <div className="overflow-x-auto max-h-80 overflow-y-auto">
      <table className="w-full">
        <thead className="sticky top-0 bg-surface-container-lowest">
          <tr className="border-b border-outline-variant">
            <th className="text-left px-3 py-2 text-label-caps text-on-surface-variant uppercase">Period</th>
            <th className="text-right px-3 py-2 text-label-caps text-on-surface-variant uppercase">Positions</th>
            <th className="text-right px-3 py-2 text-label-caps text-on-surface-variant uppercase">Cash</th>
            <th className="text-right px-3 py-2 text-label-caps text-on-surface-variant uppercase">Total</th>
          </tr>
        </thead>
        <tbody>
          {[...points].reverse().map((p, ri) => (
            <tr key={p.date} className="border-b border-outline-variant last:border-0">
              <td className="px-3 py-2 text-body-md text-on-surface whitespace-nowrap">
                {periodLabel(p, interval, ri === 0)}
                {p.estimated && <span className="ml-2 text-label-sm text-on-surface-variant">est.</span>}
              </td>
              <td className="px-3 py-2 text-right text-data-tabular text-on-surface tabular-nums">{fmtCurrency(p.positions)}</td>
              <td className="px-3 py-2 text-right text-data-tabular text-on-surface tabular-nums">{fmtCurrency(p.cash)}</td>
              <td className="px-3 py-2 text-right text-data-tabular font-medium text-on-surface tabular-nums">{fmtCurrency(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Footnotes({ history }: { history: ValueHistory }) {
  const [showGaps, setShowGaps] = useState(false)
  const { excluded_accounts: excluded, missing_prices: gaps } = history
  if (excluded.length === 0 && gaps.length === 0) return null

  return (
    <div className="mt-6 pt-4 border-t border-outline-variant space-y-3">
      {excluded.length > 0 && (
        <p className="flex items-start gap-2 text-body-md text-on-surface-variant">
          <span className="material-symbols-outlined text-base">info</span>
          <span>
            Not included, since they have no balance history:{' '}
            {excluded.map((a, i) => (
              <span key={a.id}>
                {i > 0 && ', '}
                <span className="text-on-surface">{a.name}</span> ({fmtCurrency(a.balance)})
              </span>
            ))}
          </span>
        </p>
      )}
      {gaps.length > 0 && (
        <div>
          <button
            onClick={() => setShowGaps((v) => !v)}
            className="flex items-center gap-2 text-body-md text-on-surface-variant hover:text-on-surface transition-colors"
          >
            <span className="material-symbols-outlined text-base">{showGaps ? 'expand_less' : 'expand_more'}</span>
            {gaps.length} {gaps.length === 1 ? 'holding needs' : 'holdings need'} price history for some dates
          </button>
          {showGaps && (
            <div className="mt-3 ml-6">
              <table className="text-body-md">
                <tbody>
                  {gaps.map((g) => (
                    <tr key={g.symbol}>
                      <td className="pr-6 py-1 font-medium text-on-surface">{g.symbol}</td>
                      <td className="pr-6 py-1 text-on-surface-variant">{g.asset_type}</td>
                      <td className="py-1 text-on-surface-variant tabular-nums">
                        {formatDate(g.from)}
                        {g.to !== g.from && ` – ${formatDate(g.to)}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Link to="/upload" className="inline-flex items-center gap-1 mt-3 text-body-md text-secondary font-semibold hover:opacity-80">
                Upload price history
                <span className="material-symbols-outlined text-base">arrow_forward</span>
              </Link>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default function Dashboard() {
  const [interval, setValueInterval] = useState<ValueInterval>('monthly')
  const [view, setView] = useState<'chart' | 'table'>('chart')

  const { data: history, isLoading, isError, error } = useQuery({
    queryKey: ['value-history', interval],
    queryFn: () => getValueHistory(interval),
    placeholderData: (prev) => prev,
  })

  const points = history?.points ?? []
  const current = points[points.length - 1]
  const previous = points[points.length - 2]
  const change = current && previous && previous.value !== 0 ? (current.value - previous.value) / Math.abs(previous.value) : null

  return (
    <div className="p-8">
      <div className="mb-8">
        <h1 className="text-headline-lg text-on-surface mb-1">Overview</h1>
        <p className="text-body-md text-on-surface-variant">Portfolio value across your accounts</p>
      </div>

      <div className="bg-surface-container-lowest rounded-xl shadow-card p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
          <div>
            <p className="text-label-caps text-on-surface-variant uppercase mb-1">Total Portfolio Value</p>
            <div className="flex flex-wrap items-baseline gap-3">
              <span className="text-headline-lg text-on-surface tabular-nums">{current ? fmtCurrency(current.value) : '—'}</span>
              {change !== null && previous && (
                <span className={`text-label-sm font-semibold ${change >= 0 ? 'text-secondary' : 'text-error'}`}>
                  {change >= 0 ? '+' : ''}
                  {(change * 100).toFixed(1)}% vs {periodLabel(previous, history!.interval, false)}
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setView(view === 'chart' ? 'table' : 'chart')}
              className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors"
              title={view === 'chart' ? 'View as table' : 'View as chart'}
            >
              <span className="material-symbols-outlined text-xl">{view === 'chart' ? 'table_rows' : 'bar_chart'}</span>
            </button>
            <IntervalToggle value={interval} onChange={setValueInterval} />
          </div>
        </div>

        {isLoading && <p className="py-16 text-center text-body-md text-on-surface-variant">Loading…</p>}
        {isError && <p className="py-16 text-center text-body-md text-error">{(error as Error).message}</p>}
        {history && points.length === 0 && (
          <p className="py-16 text-center text-body-md text-on-surface-variant">
            No history yet. Import transactions from the <Link to="/accounts" className="text-secondary font-semibold">Accounts</Link> page.
          </p>
        )}
        {history && points.length > 0 && (view === 'chart' ? <ValueChart history={history} /> : <ValueTable history={history} />)}
        {history && <Footnotes history={history} />}
      </div>
    </div>
  )
}
