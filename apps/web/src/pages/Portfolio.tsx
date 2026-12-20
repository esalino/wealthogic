import { Fragment, useRef, useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  createHolding,
  getHoldings,
  updateHolding,
  type CreateHoldingPayload,
  type Holding as ApiHolding,
  type HoldingSortField,
  type HoldingStatusFilter,
  type SortDirection,
  type TaxLot as ApiTaxLot,
} from '../api/holdings'
import { createTaxLot, getTaxLots, updateTaxLot } from '../api/taxLots'
import { createSplit, deleteSplit, getSplits, splitLabel } from '../api/splits'
import { getAllocation, type AllocationSlice } from '../api/holdings'
import { formatDate } from '../lib/datetime'
import { createTransaction, deleteTransaction, getTransactions, updateTransaction, type Transaction as ApiTransaction } from '../api/transactions'
import {
  createDistribution,
  deleteDistribution,
  getDistributions,
  updateDistribution,
  type Distribution as ApiDistribution,
} from '../api/distributions'
import { getJurisdictions } from '../api/tax'
import { getAccounts } from '../api/accounts'
import { getTrades, type Trade as ApiTrade } from '../api/trades'
import StartTradeModal, { type StartTradeTarget } from '../components/StartTradeModal'
import { useNavigate } from 'react-router-dom'

type ChangeDirection = 'positive' | 'negative' | 'neutral'

interface Holding {
  id: string
  symbol: string
  status: string
  // Raw asset_type, kept apart from assetClass (which falls back to the
  // description for display) so records written from here carry the real value.
  assetType: string
  assetClass: string
  price: string
  quantity: string
  marketValue: string
  allocation: string
  averageCostBasis: string
  costBasisTotal: string
  gainUnrealizedPercent: string
  gainUnrealizedAmount: string
  gainRealizedPercent: string
  gainRealizedAmount: string
  dividendIncome: string
}

const fmtCurrency = (n: number) =>
  (n ?? 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' })

const fmtNumber = (n: number) =>
  (n ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// Tax-lot dates are stored as a date at UTC midnight; format in UTC so they
// don't slip to the previous day in western timezones.

function fmtSignedCurrency(n: number) {
  const v = n ?? 0
  return `${v < 0 ? '-' : '+'}${fmtCurrency(Math.abs(v))}`
}

function fmtPercent(n: number) {
  const v = n ?? 0
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
}

// toViewHolding maps an API holding into the display shape used by the table.
// Sub-records (tax lots, transactions, dividends) are intentionally empty for
// now — they'll be lazy-loaded when a row is expanded.
function toViewHolding(h: ApiHolding, totalMarketValue: number): Holding {
  const allocation = totalMarketValue > 0 ? (h.current_value / totalMarketValue) * 100 : 0
  return {
    id: h.id,
    symbol: h.symbol || '—',
    status: h.status,
    assetType: h.asset_type || '',
    assetClass: h.asset_type || h.description || '',
    price: fmtCurrency(h.last_price),
    quantity: fmtNumber(h.purchase_quantity),
    marketValue: fmtCurrency(h.current_value),
    allocation: `${allocation.toFixed(2)}%`,
    averageCostBasis: fmtCurrency(h.average_cost_basis),
    costBasisTotal: fmtCurrency(h.cost_basis_total),
    gainUnrealizedPercent: fmtPercent(h.gain_unrealized_percent),
    gainUnrealizedAmount: fmtSignedCurrency(h.gain_unrealized_amount),
    gainRealizedPercent: fmtPercent(h.gain_realized_percent),
    gainRealizedAmount: fmtSignedCurrency(h.gain_realized_amount),
    dividendIncome: fmtCurrency(h.dividend_income),
  }
}

const subTabs = ['Tax Lots', 'Transactions', 'Trades', 'Dividends'] as const
type SubTab = (typeof subTabs)[number]

// Trades have no add button: one starts from a buy, on the row that bought.
const addLabels: Partial<Record<SubTab, string>> = {
  'Tax Lots': 'Add Lot',
  Transactions: 'Add Transaction',
  Dividends: 'Add Dividend',
}

function gainDir(amount: string): ChangeDirection {
  const n = parseFloat(amount.replace(/[^0-9.-]/g, ''))
  if (n > 0) return 'positive'
  if (n < 0) return 'negative'
  return 'neutral'
}

function gainColor(dir: ChangeDirection) {
  if (dir === 'positive') return 'text-secondary'
  if (dir === 'negative') return 'text-error'
  return 'text-on-surface'
}

function gainCell(amount: string, percent: string) {
  const color = gainColor(gainDir(amount))
  return (
    <td className="px-4 py-4 text-right tabular-nums">
      <div className={`text-data-tabular font-semibold ${color}`}>{amount}</div>
      <div className={`text-label-sm ${color}`}>{percent}</div>
    </td>
  )
}

// Only a closed position is badged. Open is the norm, so badging every row would
// be noise on the common case and would stop the exception from standing out.
function StatusBadge({ status }: { status: string }) {
  if (status !== 'Closed') return null
  return (
    <span className="px-1.5 py-0.5 rounded bg-surface-container-high text-label-caps uppercase text-on-surface-variant">
      Closed
    </span>
  )
}

const STATUS_FILTERS: { value: HoldingStatusFilter; label: string }[] = [
  { value: 'Open', label: 'Open only' },
  { value: 'Closed', label: 'Closed only' },
  { value: 'all', label: 'All holdings' },
]

// A popover for the table's filters, built to hold more than the one it starts
// with. It counts what's active so a non-default filter can't be left on
// invisibly - the whole table would otherwise look like missing data.
function FilterMenu({
  status,
  onStatusChange,
}: {
  status: HoldingStatusFilter
  onStatusChange: (s: HoldingStatusFilter) => void
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ top: 0, right: 0 })
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const activeCount = status === 'Open' ? 0 : 1

  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    function handler(e: MouseEvent) {
      if (btnRef.current?.contains(e.target as Node)) return
      if (menuRef.current?.contains(e.target as Node)) return
      close()
    }
    // Fixed-positioned like RowMenu, so scrolling or resizing has to dismiss it.
    document.addEventListener('mousedown', handler)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', handler)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open])

  function toggle() {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect()
      setPos({ top: rect.bottom + 4, right: window.innerWidth - rect.right })
    }
    setOpen((v) => !v)
  }

  return (
    <div className="relative inline-flex">
      <button
        ref={btnRef}
        onClick={toggle}
        aria-haspopup="true"
        aria-expanded={open}
        className="flex items-center gap-1.5 px-4 py-1.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors"
      >
        <span className="material-symbols-outlined text-lg">filter_list</span>
        Filter
        {activeCount > 0 && (
          <span className="ml-0.5 min-w-5 px-1.5 rounded-full bg-primary text-on-primary text-label-sm font-semibold tabular-nums">
            {activeCount}
          </span>
        )}
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          style={{ top: pos.top, right: pos.right }}
          className="fixed z-40 w-52 bg-surface-container-lowest rounded-lg shadow-card border border-outline-variant py-2"
        >
          <p className="px-3 pb-1.5 text-label-caps uppercase text-on-surface-variant">Status</p>
          {STATUS_FILTERS.map((opt) => (
            <button
              key={opt.value}
              onClick={() => { onStatusChange(opt.value); setOpen(false) }}
              className="w-full flex items-center gap-2 px-3 py-2 text-body-md text-on-surface hover:bg-surface-container-low transition-colors"
            >
              <span
                className={`material-symbols-outlined text-base ${
                  status === opt.value ? 'text-primary' : 'text-transparent'
                }`}
              >
                check
              </span>
              {opt.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  )
}

// A right-aligned column header that toggles its own sort direction. Only the
// active column shows a caret, so the header row reads as one sort, not many.
function SortableHeader({
  label,
  field,
  sort,
  onSort,
}: {
  label: string
  field: HoldingSortField
  sort: { field: HoldingSortField; direction: SortDirection }
  onSort: (field: HoldingSortField) => void
}) {
  const active = sort.field === field
  return (
    <th
      aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className="px-4 py-3 text-right text-label-caps text-on-surface-variant uppercase"
    >
      <button
        onClick={() => onSort(field)}
        className="group inline-flex items-center gap-0.5 text-label-caps uppercase hover:text-primary transition-colors"
      >
        {label}
        <span
          className={`material-symbols-outlined text-lg leading-none transition-opacity ${
            active ? 'text-primary' : 'opacity-0 group-hover:opacity-60'
          }`}
        >
          {active && sort.direction === 'asc' ? 'arrow_drop_up' : 'arrow_drop_down'}
        </span>
      </button>
    </th>
  )
}

function SubPanel({ holding, activeTab, onTabChange, onAddLot, onEditLot, onAddTransaction, onEditTransaction, onAddDividend, onEditDividend, onStartTrade }: { holding: Holding; activeTab: SubTab; onTabChange: (t: SubTab) => void; onAddLot: () => void; onEditLot: (lot: ApiTaxLot) => void; onAddTransaction: () => void; onEditTransaction: (txn: ApiTransaction) => void; onAddDividend: () => void; onEditDividend: (dist: ApiDistribution) => void; onStartTrade: (txn: StartTradeTarget) => void }) {
  const navigate = useNavigate()
  // Lazy-load this holding's tax lots when the row is opened. Keyed by holding
  // id so createTaxLot's invalidation of ['tax-lots'] refetches this list.
  const { data: taxLotsData, isLoading: lotsLoading } = useQuery({
    queryKey: ['tax-lots', holding.id],
    queryFn: () => getTaxLots(holding.id),
  })
  const lots = taxLotsData?.data ?? []

  // Same for transactions. Adding a lot records a buy transaction and
  // invalidates ['transactions'], so this list refreshes then too.
  const { data: txnsData, isLoading: txnsLoading } = useQuery({
    queryKey: ['transactions', holding.id],
    queryFn: () => getTransactions(holding.id),
  })
  const txns = txnsData?.data ?? []

  // Dividends/interest paid on this holding, from the distribution ledger.
  const { data: distsData, isLoading: distsLoading } = useQuery({
    queryKey: ['distributions', holding.id],
    queryFn: () => getDistributions(holding.id),
  })
  const dists = distsData?.data ?? []

  // Journaled trades with a fill in this holding, and how much of each opening
  // transaction they already hold - a buy whose shares are all in trades can't
  // start another.
  const { data: trades = [], isLoading: tradesLoading } = useQuery({
    queryKey: ['trades', 'holding', holding.id],
    queryFn: () => getTrades({ holdingId: holding.id }),
  })
  const tradeOfTxn = new Map<string, ApiTrade>()
  const inTrades = new Map<string, number>()
  for (const t of trades) {
    for (const f of t.fills) {
      if (f.detached) continue
      tradeOfTxn.set(f.transaction_id, t)
      inTrades.set(f.transaction_id, (inTrades.get(f.transaction_id) ?? 0) + f.quantity)
    }
  }
  const canStartTrade = (txnId: string, quantity: number | null) =>
    quantity != null && Math.abs(quantity) - (inTrades.get(txnId) ?? 0) > 1e-9
  const openInJournal = (tradeId: string) => navigate(`/trades?trade=${tradeId}`)

  const queryClient = useQueryClient()
  const deleteTxn = useMutation({
    mutationFn: deleteTransaction,
    onSuccess: () => {
      // Deleting a sell returns shares to the lots and recomputes the holding.
      queryClient.invalidateQueries({ queryKey: ['transactions'] })
      queryClient.invalidateQueries({ queryKey: ['tax-lots'] })
      queryClient.invalidateQueries({ queryKey: ['trades'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
    },
  })
  const deleteDist = useMutation({
    mutationFn: deleteDistribution,
    onSuccess: () => {
      // The realized event and its tax treatment are derived from the payment,
      // so removing it replays both.
      queryClient.invalidateQueries({ queryKey: ['distributions'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      queryClient.invalidateQueries({ queryKey: ['tax'] })
    },
  })

  return (
    <div className="p-6 space-y-4">
      {/* Tab bar */}
      <div className="flex items-center justify-between border-b border-outline-variant">
        <div className="flex gap-6">
          {subTabs.map((tab) => {
            const active = tab === activeTab
            return (
              <button
                key={tab}
                onClick={() => onTabChange(tab)}
                className={`pb-2 text-label-sm transition-colors ${
                  active
                    ? 'border-b-2 border-primary font-bold text-primary'
                    : 'text-on-surface-variant hover:text-primary'
                }`}
              >
                {tab}
              </button>
            )
          })}
        </div>
        {addLabels[activeTab] && (
          <button
            onClick={activeTab === 'Tax Lots' ? onAddLot : activeTab === 'Transactions' ? onAddTransaction : onAddDividend}
            className="flex items-center gap-1 pb-2 text-label-sm font-semibold text-secondary hover:opacity-80 transition-opacity"
          >
            <span className="material-symbols-outlined text-base">add</span>
            {addLabels[activeTab]}
          </button>
        )}
      </div>

      {/* A split resizes lots, so it's recorded where lots are read. Only
          shares split - an option contract or a bill doesn't. */}
      {activeTab === 'Tax Lots' && holding.assetType !== 'Option' && holding.assetType !== 'Treasury' && (
        <SplitsStrip holdingId={holding.id} />
      )}

      {/* Tab content */}
      <div className="overflow-hidden rounded-lg border border-outline-variant">
        <table className="w-full text-left border-collapse">
          {activeTab === 'Tax Lots' && (
            <>
              <thead className="bg-surface-container-low">
                <tr className="text-[10px] text-label-caps text-on-surface-variant uppercase">
                  <th className="px-4 py-2">Date Acquired</th>
                  <th className="px-4 py-2 text-right">Quantity</th>
                  <th className="px-4 py-2 text-right">Remaining</th>
                  <th className="px-4 py-2 text-right">Purchase Price</th>
                  <th className="px-4 py-2 text-right">Cost Basis</th>
                  <th className="px-4 py-2 text-right">Market Value</th>
                  <th className="px-4 py-2 text-right">Unrealized</th>
                  <th className="px-4 py-2 w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {lotsLoading && (
                  <tr>
                    <td colSpan={8} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">Loading tax lots…</td>
                  </tr>
                )}
                {!lotsLoading && lots.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">No tax lots yet.</td>
                  </tr>
                )}
                {!lotsLoading && lots.map((lot) => {
                  const closed = lot.remaining_quantity <= 0
                  const short = lot.direction === 'short'
                  // Lots are sized in today's shares; flag the ones a split
                  // has resized so the price isn't mistaken for the fill.
                  const split = Math.abs(lot.split_factor - 1) > 1e-9
                  // Unpriced lots report null rather than zero, so show that
                  // they're unknown instead of implying a total loss.
                  const unrealized = lot.gain_unrealized_amount
                  const gainCls = unrealized == null
                    ? 'text-on-surface-variant'
                    : gainColor(unrealized > 0 ? 'positive' : unrealized < 0 ? 'negative' : 'neutral')
                  return (
                    <tr key={lot.id} className={`text-data-tabular text-on-surface tabular-nums ${closed ? 'opacity-50' : ''}`}>
                      <td className="px-4 py-3">{formatDate(lot.purchase_date)}</td>
                      <td className="px-4 py-3 text-right">{fmtNumber(lot.quantity)}</td>
                      <td className="px-4 py-3 text-right">
                        {fmtNumber(lot.remaining_quantity)}
                        {short && <span className="ml-2 text-[10px] font-bold text-on-surface-variant uppercase">Short</span>}
                        {closed && <span className="ml-2 text-[10px] font-bold text-on-surface-variant uppercase">Closed</span>}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {split ? (
                          <span title={`Split-adjusted. Bought ${fmtNumber(lot.purchase_quantity)} @ ${fmtCurrency(lot.purchase_price)}`}>
                            {fmtCurrency(lot.adjusted_price)}
                            <span className="ml-2 text-[10px] font-bold text-on-surface-variant uppercase">Split</span>
                          </span>
                        ) : fmtCurrency(lot.purchase_price)}
                      </td>
                      <td className="px-4 py-3 text-right">{fmtCurrency(lot.cost_basis)}</td>
                      <td className="px-4 py-3 text-right">
                        {lot.market_value == null
                          ? <span className="text-on-surface-variant">—</span>
                          : fmtCurrency(lot.market_value)}
                      </td>
                      <td className={`px-4 py-3 text-right ${gainCls}`}>
                        {unrealized == null ? (
                          <span title="No current price for this holding yet">—</span>
                        ) : (
                          <>
                            <div className="font-semibold">{fmtSignedCurrency(unrealized)}</div>
                            {lot.gain_unrealized_percent != null && (
                              <div className="text-label-sm">{fmtPercent(lot.gain_unrealized_percent)}</div>
                            )}
                          </>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right w-10">
                        <RowMenu
                          onEdit={() => onEditLot(lot)}
                          extra={canStartTrade(lot.opening_transaction_id, lot.purchase_quantity) ? [{
                            icon: 'candlestick_chart',
                            label: 'Start trade',
                            onClick: () => onStartTrade({
                              id: lot.opening_transaction_id,
                              symbol: lot.symbol,
                              action: lot.direction === 'short' ? 'Sell' : 'Buy',
                              date: lot.purchase_date,
                              quantity: lot.purchase_quantity,
                              price: lot.purchase_price,
                              direction: lot.direction,
                              asset_type: lot.asset_type,
                            }),
                          }] : undefined}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </>
          )}

          {activeTab === 'Transactions' && (
            <>
              <thead className="bg-surface-container-low">
                <tr className="text-[10px] text-label-caps text-on-surface-variant uppercase">
                  <th className="px-4 py-2">Date</th>
                  <th className="px-4 py-2">Action</th>
                  <th className="px-4 py-2 text-right">Quantity</th>
                  <th className="px-4 py-2 text-right">Price</th>
                  <th className="px-4 py-2 text-right">Amount</th>
                  <th className="px-4 py-2 text-right">Realized Gain</th>
                  <th className="px-4 py-2 w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {txnsLoading && (
                  <tr>
                    <td colSpan={7} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">Loading transactions…</td>
                  </tr>
                )}
                {!txnsLoading && txns.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">No transactions yet.</td>
                  </tr>
                )}
                {!txnsLoading && txns.map((txn) => (
                  <tr key={txn.id} className="text-data-tabular text-on-surface tabular-nums">
                    <td className="px-4 py-3">{formatDate(txn.date)}</td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-surface-container-high text-on-surface-variant text-[10px] font-bold">
                        {txn.action}
                      </span>
                      {tradeOfTxn.has(txn.id) && (
                        <button
                          onClick={() => openInJournal(tradeOfTxn.get(txn.id)!.id)}
                          title={`Part of a ${tradeOfTxn.get(txn.id)!.strategy?.name ?? ''} trade - open in the journal`}
                          className="ml-2 inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full bg-secondary/10 text-secondary text-[10px] font-bold hover:opacity-80"
                        >
                          <span className="material-symbols-outlined text-xs">candlestick_chart</span>
                          Trade
                        </button>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">{txn.quantity != null ? fmtNumber(txn.quantity) : '—'}</td>
                    <td className="px-4 py-3 text-right">{txn.price != null ? fmtCurrency(txn.price) : '—'}</td>
                    <td className={`px-4 py-3 text-right ${txn.amount < 0 ? 'text-error' : txn.amount > 0 ? 'text-secondary' : 'text-on-surface'}`}>
                      {fmtSignedCurrency(txn.amount)}
                    </td>
                    <td className={`px-4 py-3 text-right ${txn.realized_gains < 0 ? 'text-error' : txn.realized_gains > 0 ? 'text-secondary' : 'text-on-surface-variant'}`}>
                      {txn.realized_gains !== 0 ? fmtSignedCurrency(txn.realized_gains) : '—'}
                    </td>
                    <td className="px-4 py-3 text-right w-10">
                      <RowMenu
                        onEdit={() => onEditTransaction(txn)}
                        onDelete={() => deleteTxn.mutate(txn.id)}
                        extra={txn.effect === 'open' && canStartTrade(txn.id, txn.quantity)
                          ? [{ icon: 'candlestick_chart', label: 'Start trade', onClick: () => onStartTrade(txn) }]
                          : undefined}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </>
          )}

          {activeTab === 'Trades' && (
            <>
              <thead className="bg-surface-container-low">
                <tr className="text-[10px] text-label-caps text-on-surface-variant uppercase">
                  <th className="px-4 py-2">Opened</th>
                  <th className="px-4 py-2">Strategy</th>
                  <th className="px-4 py-2">Status</th>
                  <th className="px-4 py-2 text-right">Avg Entry</th>
                  <th className="px-4 py-2 text-right">Avg Exit</th>
                  <th className="px-4 py-2 text-right">Net P&amp;L</th>
                  <th className="px-4 py-2 text-right">R</th>
                  <th className="px-4 py-2 w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {tradesLoading && (
                  <tr>
                    <td colSpan={8} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">Loading trades…</td>
                  </tr>
                )}
                {!tradesLoading && trades.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">
                      No trades yet. Start one from a buy on the Transactions or Tax Lots tab.
                    </td>
                  </tr>
                )}
                {!tradesLoading && trades.map((t) => (
                  <tr key={t.id} className="text-data-tabular text-on-surface tabular-nums">
                    <td className="px-4 py-3">{t.opened_on ? formatDate(t.opened_on) : '—'}</td>
                    <td className="px-4 py-3">{t.strategy?.name ?? <span className="text-on-surface-variant">—</span>}</td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-surface-container-high text-on-surface-variant text-[10px] font-bold uppercase">
                        {t.status === 'open' ? `Open · ${fmtNumber(t.open_quantity)}` : `Closed ${t.closed_on ? formatDate(t.closed_on) : ''}`}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">{fmtCurrency(t.avg_entry_price)}</td>
                    <td className="px-4 py-3 text-right">{t.avg_exit_price ? fmtCurrency(t.avg_exit_price) : '—'}</td>
                    <td className={`px-4 py-3 text-right font-semibold ${t.net_pnl < 0 ? 'text-error' : t.net_pnl > 0 ? 'text-secondary' : 'text-on-surface'}`}>
                      {fmtSignedCurrency(t.net_pnl)}
                    </td>
                    <td className="px-4 py-3 text-right">{t.r_multiple != null ? `${t.r_multiple.toFixed(2)}R` : '—'}</td>
                    <td className="px-4 py-3 text-right w-10">
                      <button onClick={() => openInJournal(t.id)} title="Open in the journal" className="text-on-surface-variant hover:text-primary">
                        <span className="material-symbols-outlined text-lg align-middle">open_in_new</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </>
          )}

          {activeTab === 'Dividends' && (
            <>
              <thead className="bg-surface-container-low">
                <tr className="text-[10px] text-label-caps text-on-surface-variant uppercase">
                  <th className="px-4 py-2">Date</th>
                  <th className="px-4 py-2">Type</th>
                  <th className="px-4 py-2 text-right">Amount</th>
                  <th className="px-4 py-2 w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {distsLoading && (
                  <tr>
                    <td colSpan={4} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">Loading dividends…</td>
                  </tr>
                )}
                {!distsLoading && dists.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-6 text-center text-body-sm text-on-surface-variant">No dividends yet.</td>
                  </tr>
                )}
                {!distsLoading && dists.map((dist) => (
                  <tr key={dist.id} className="text-data-tabular text-on-surface tabular-nums">
                    <td className="px-4 py-3">{formatDate(dist.payment_date)}</td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-surface-container-high text-on-surface-variant text-[10px] font-bold capitalize">
                        {dist.category}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right text-secondary">{fmtSignedCurrency(dist.amount)}</td>
                    <td className="px-4 py-3 text-right w-10">
                      <RowMenu onEdit={() => onEditDividend(dist)} onDelete={() => deleteDist.mutate(dist.id)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </>
          )}
        </table>
      </div>
    </div>
  )
}

// One colour per allocation slice, reused by the doughnut and its legend so the
// two can't drift apart. Cycles if there are ever more slices than colours.
const SLICE_COLORS = ['#091426', '#006c49', '#bcc7de', '#7a5900', '#8c4a60']

function sliceColor(i: number) {
  return SLICE_COLORS[i % SLICE_COLORS.length]
}

// doughnutGradient turns the slices into a conic-gradient, each colour running
// from where the previous one stopped.
function doughnutGradient(slices: AllocationSlice[]): string {
  if (slices.length === 0) return 'conic-gradient(var(--color-surface-container-high) 0% 100%)'
  const stops: string[] = []
  let at = 0
  slices.forEach((slice, i) => {
    const end = i === slices.length - 1 ? 100 : at + slice.percent
    stops.push(`${sliceColor(i)} ${at}% ${end}%`)
    at = end
  })
  return `conic-gradient(${stops.join(', ')})`
}

const ASSET_TYPES = ['Stock', 'ETF', 'Mutual Fund', 'Bond', 'Money Market', 'Savings', 'Cash', 'Crypto', 'Other']

// Asset types whose worth is a balance rather than a share count at a price. A
// money-market fund holds a stable $1 NAV, so quantity * price is a roundabout
// way to state a number the statement already gives you - and leaving the price
// blank silently values the whole position at zero. The holdings importer draws
// the same line (its "value-only" rows) and takes the value straight from the
// broker, so the manual form has to be able to say the same thing. A bank
// savings account is the same shape with no shares at all - just a balance.
const VALUE_ONLY_ASSET_TYPES = new Set(['Money Market', 'Savings', 'Cash'])

function isValueOnly(assetType: string): boolean {
  return VALUE_ONLY_ASSET_TYPES.has(assetType)
}

// ── Shared holding form ───────────────────────────────────────────────────────

// Tax classes describe what an asset pays, not how it's taxed - the
// jurisdiction rules decide that from this plus the issuer. 'auto' derives the
// class from the asset type.
const TAX_CLASSES = [
  { value: 'auto', label: 'Auto' },
  { value: 'equity', label: 'Equity' },
  { value: 'government_bond', label: 'Government bond (e.g. U.S. Treasury)' },
  { value: 'municipal_bond', label: 'Municipal bond' },
  { value: 'corporate_bond', label: 'Corporate bond' },
  { value: 'money_market', label: 'Money market' },
  { value: 'other', label: 'Other' },
] as const

// Only the bond classes have an issuing government for the rules to compare
// against a jurisdiction.
const ISSUER_CLASSES = new Set(['government_bond', 'municipal_bond'])

interface HoldingFields {
  assetType: string
  symbol: string
  description: string
  quantity: string
  lastPrice: string
  // Entered directly, and only for a value-only asset type. See isValueOnly.
  marketValue: string
  avgCostBasis: string
  dividendIncome: string
  taxClass: string // 'auto' or a tax class
  issuerJurisdiction: string // '' = none
}

const emptyHoldingFields: HoldingFields = {
  assetType: 'Stock',
  symbol: '',
  description: '',
  quantity: '',
  lastPrice: '',
  marketValue: '',
  avgCostBasis: '',
  dividendIncome: '',
  taxClass: 'auto',
  issuerJurisdiction: '',
}

// Mirror of the backend's asset-type default, only to label what "Auto"
// resolves to. The backend stays the source of truth for the classification.
function defaultTaxClass(assetType: string): string {
  switch (assetType) {
    case 'Treasury':
      return 'government_bond'
    case 'Money Market':
      return 'money_market'
    case 'Stock':
    case 'ETF':
    case 'Mutual Fund':
      return 'equity'
    case 'Bond':
      return 'corporate_bond'
  }
  return 'other'
}

function taxClassLabel(value: string): string {
  return TAX_CLASSES.find((c) => c.value === value)?.label ?? value
}

function fieldsFromHolding(h: ApiHolding): HoldingFields {
  return {
    assetType: h.asset_type || 'Stock',
    symbol: h.symbol ?? '',
    description: h.description ?? '',
    quantity: String(h.purchase_quantity ?? ''),
    lastPrice: String(h.last_price ?? ''),
    marketValue: String(h.current_value ?? ''),
    avgCostBasis: String(h.average_cost_basis ?? ''),
    dividendIncome: String(h.dividend_income ?? ''),
    taxClass: h.tax_class_override ?? 'auto',
    issuerJurisdiction: h.issuer_jurisdiction ?? '',
  }
}

function fieldsToPayload(f: HoldingFields): CreateHoldingPayload {
  const qty = parseFloat(f.quantity) || 0
  const price = parseFloat(f.lastPrice) || 0
  const avgCost = parseFloat(f.avgCostBasis) || 0
  const value = parseFloat(f.marketValue) || 0

  // A balance is stated, not derived. Quantity stays zero, which is what marks
  // the holding as value-only everywhere else - the importer writes it the same
  // way, and RecalcHolding leaves a holding with no lots alone. Cost basis is
  // the balance itself: a dollar in a $1-NAV fund has no unrealized gain, and
  // the interest it pays is income, which dividend_income already carries.
  const position = isValueOnly(f.assetType)
    ? {
        last_price: 0,
        purchase_quantity: 0,
        current_value: value,
        average_cost_basis: 0,
        cost_basis_total: value,
      }
    : {
        last_price: price,
        purchase_quantity: qty,
        // Derived from the entered quantity, price, and average cost rather
        // than asked for directly.
        current_value: price * qty,
        average_cost_basis: avgCost,
        cost_basis_total: avgCost * qty,
      }

  return {
    asset_type: f.assetType,
    symbol: f.symbol.trim(),
    description: f.description.trim(),
    ...position,
    // 'auto' clears the override back to the asset-type default. An issuer is
    // only meaningful for the bond classes, so it's dropped otherwise rather
    // than left behind by a class change.
    tax_class_override: f.taxClass === 'auto' ? null : f.taxClass,
    issuer_jurisdiction: issuerAppliesTo(f) && f.issuerJurisdiction ? f.issuerJurisdiction : null,
  }
}

// issuerAppliesTo reports whether the resolved class is one with an issuing
// government, so the form only asks for an issuer when it means something.
function issuerAppliesTo(f: HoldingFields): boolean {
  const resolved = f.taxClass === 'auto' ? defaultTaxClass(f.assetType) : f.taxClass
  return ISSUER_CLASSES.has(resolved)
}

const modalInputCls = 'w-full px-3 py-2.5 bg-surface-container-low border border-outline-variant rounded-lg text-body-md text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors'
const modalNumInputCls = `${modalInputCls} tabular-nums`

function HoldingFormFields({
  fields,
  set,
}: {
  fields: HoldingFields
  set: <K extends keyof HoldingFields>(key: K, value: HoldingFields[K]) => void
}) {
  const valueOnly = isValueOnly(fields.assetType)
  return (
    <div className="space-y-4">
      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Symbol</label>
        <input
          type="text"
          value={fields.symbol}
          onChange={(e) => set('symbol', e.target.value)}
          placeholder="e.g. AAPL"
          className={modalInputCls}
        />
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Description</label>
        <input
          type="text"
          value={fields.description}
          onChange={(e) => set('description', e.target.value)}
          placeholder="e.g. Apple Inc."
          className={modalInputCls}
        />
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Asset Type</label>
        <select value={fields.assetType} onChange={(e) => set('assetType', e.target.value)} className={modalInputCls}>
          {ASSET_TYPES.map((t) => <option key={t}>{t}</option>)}
        </select>
      </div>

      {valueOnly ? (
        <div>
          <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Market Value</label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
            <input
              type="number"
              value={fields.marketValue}
              onChange={(e) => set('marketValue', e.target.value)}
              placeholder="0.00"
              className={`${modalNumInputCls} pl-7`}
            />
          </div>
          <p className="mt-1 text-label-sm text-on-surface-variant">
            {fields.assetType === 'Savings'
              ? "The account balance. A savings account has no shares or price, and no unrealized gain."
              : `The balance itself. A ${fields.assetType.toLowerCase()} holds a stable $1 value per
            share, so there's no share count or price to derive it from — and no unrealized gain.`}{' '}
            Interest it pays belongs in Dividend Income.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Quantity</label>
            <input
              type="number"
              value={fields.quantity}
              onChange={(e) => set('quantity', e.target.value)}
              placeholder="0.00"
              className={modalNumInputCls}
            />
          </div>
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Last Price</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
              <input
                type="number"
                value={fields.lastPrice}
                onChange={(e) => set('lastPrice', e.target.value)}
                placeholder="0.00"
                className={`${modalNumInputCls} pl-7`}
              />
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-4">
        {/* Average cost per unit says nothing about a balance with no units. */}
        {!valueOnly && (
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Avg Cost Basis</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
              <input
                type="number"
                value={fields.avgCostBasis}
                onChange={(e) => set('avgCostBasis', e.target.value)}
                placeholder="0.00"
                className={`${modalNumInputCls} pl-7`}
              />
            </div>
          </div>
        )}
        <div>
          <label className="block text-label-sm font-semibold text-on-surface mb-1.5">
            {valueOnly ? 'Interest / Dividend Income' : 'Dividend Income'}
          </label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
            {/* Totalled from the holding's recorded distributions, so it's shown, not entered. */}
            <input
              type="number"
              value={fields.dividendIncome}
              readOnly
              placeholder="0.00"
              title="Totalled from recorded dividends and interest"
              className={`${modalNumInputCls} pl-7 opacity-70 cursor-not-allowed`}
            />
          </div>
        </div>
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Tax Class</label>
        <select value={fields.taxClass} onChange={(e) => set('taxClass', e.target.value)} className={modalInputCls}>
          {TAX_CLASSES.map((c) => (
            <option key={c.value} value={c.value}>
              {c.value === 'auto'
                ? `Auto — ${taxClassLabel(defaultTaxClass(fields.assetType))} for ${fields.assetType}`
                : c.label}
            </option>
          ))}
        </select>
        <p className="mt-1 text-label-sm text-on-surface-variant">
          What this asset pays, not how it's taxed — each jurisdiction's rules decide that. Override
          for a fund that holds something other than its asset type suggests, like a Treasury ETF.
        </p>
      </div>

      {issuerAppliesTo(fields) && (
        <div>
          <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Issuing Government</label>
          <IssuerSelect value={fields.issuerJurisdiction} onChange={(v) => set('issuerJurisdiction', v)} />
          <p className="mt-1 text-label-sm text-on-surface-variant">
            Which government issued the debt. This is what decides exemptions — federal debt is
            exempt from state tax, and a state's own municipal debt is exempt in that state.
          </p>
        </div>
      )}
    </div>
  )
}

// IssuerSelect lists the jurisdictions the API knows about, so the set grows
// with the seeded jurisdictions rather than a hardcoded list here.
function IssuerSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { data: jurisdictions } = useQuery({
    queryKey: ['tax', 'jurisdictions'],
    queryFn: getJurisdictions,
    staleTime: Infinity,
  })

  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={modalInputCls}>
      <option value="">Not specified</option>
      {(jurisdictions ?? []).map((j) => (
        <option key={j.code} value={j.code}>
          {j.name}
        </option>
      ))}
    </select>
  )
}

// ── Add holding modal ─────────────────────────────────────────────────────────

function AddHoldingModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [fields, setFields] = useState<HoldingFields>(emptyHoldingFields)
  const set = <K extends keyof HoldingFields>(key: K, value: HoldingFields[K]) =>
    setFields((f) => ({ ...f, [key]: value }))

  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: createHolding,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      setFields(emptyHoldingFields)
      reset()
      onClose()
    },
  })

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-headline-sm text-on-surface">Add Holding</h2>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <HoldingFormFields fields={fields} set={set} />

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={() => mutate(fieldsToPayload(fields))}
            disabled={isPending || !fields.description.trim()}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Add Holding'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Edit holding modal ────────────────────────────────────────────────────────

function EditHoldingModal({ holding, onClose }: { holding: ApiHolding | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  // Initialized once from the holding; the parent remounts this modal per
  // holding via a `key`, so no effect is needed to sync when it changes.
  const [fields, setFields] = useState<HoldingFields>(() =>
    holding ? fieldsFromHolding(holding) : emptyHoldingFields,
  )
  const set = <K extends keyof HoldingFields>(key: K, value: HoldingFields[K]) =>
    setFields((f) => ({ ...f, [key]: value }))

  const { mutate, isPending, error } = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof updateHolding>[1] }) =>
      updateHolding(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      onClose()
    },
  })

  if (!holding) return null

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-headline-sm text-on-surface">Edit Holding</h2>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <HoldingFormFields fields={fields} set={set} />

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={() => mutate({ id: holding.id, payload: fieldsToPayload(fields) })}
            disabled={isPending || !fields.description.trim()}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Row action menu ───────────────────────────────────────────────────────────

function RowMenu({ onEdit, onDelete, extra }: { onEdit: () => void; onDelete?: () => void; extra?: { icon: string; label: string; onClick: () => void }[] }) {
  const [open, setOpen] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [pos, setPos] = useState({ top: 0, right: 0 })
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const closeMenu = () => { setOpen(false); setConfirmingDelete(false) }

  useEffect(() => {
    if (!open) return
    function handler(e: MouseEvent) {
      if (btnRef.current?.contains(e.target as Node)) return
      if (menuRef.current?.contains(e.target as Node)) return
      closeMenu()
    }
    // The menu is fixed-positioned, so close it if the page scrolls or resizes
    document.addEventListener('mousedown', handler)
    window.addEventListener('scroll', closeMenu, true)
    window.addEventListener('resize', closeMenu)
    return () => {
      document.removeEventListener('mousedown', handler)
      window.removeEventListener('scroll', closeMenu, true)
      window.removeEventListener('resize', closeMenu)
    }
  }, [open])

  function toggle() {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect()
      setPos({ top: rect.bottom + 4, right: window.innerWidth - rect.right })
    }
    setConfirmingDelete(false)
    setOpen((v) => !v)
  }

  return (
    <div className="relative inline-flex">
      <button
        ref={btnRef}
        onClick={toggle}
        className="text-on-surface-variant hover:text-primary transition-colors"
        aria-label="More actions"
      >
        <span className="material-symbols-outlined text-lg align-middle">more_vert</span>
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          style={{ top: pos.top, right: pos.right }}
          className="fixed z-40 w-40 bg-surface-container-lowest rounded-lg shadow-card border border-outline-variant py-1"
        >
          <button
            onClick={() => { closeMenu(); onEdit() }}
            className="w-full flex items-center gap-2 px-3 py-2 text-body-md text-on-surface hover:bg-surface-container-low transition-colors"
          >
            <span className="material-symbols-outlined text-base">edit</span>
            Edit
          </button>
          {extra?.map((item) => (
            <button
              key={item.label}
              onClick={() => { closeMenu(); item.onClick() }}
              className="w-full flex items-center gap-2 px-3 py-2 text-body-md text-on-surface hover:bg-surface-container-low transition-colors"
            >
              <span className="material-symbols-outlined text-base">{item.icon}</span>
              {item.label}
            </button>
          ))}
          {onDelete && (
            <button
              onClick={() => {
                if (confirmingDelete) { closeMenu(); onDelete() }
                else setConfirmingDelete(true)
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-body-md text-error hover:bg-surface-container-low transition-colors"
            >
              <span className="material-symbols-outlined text-base">delete</span>
              {confirmingDelete ? 'Confirm delete' : 'Delete'}
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  )
}

// ── Add tax lot modal ─────────────────────────────────────────────────────────

function AddTaxLotModal({ holding, onClose }: { holding: { id: string; symbol: string } | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const { data: accountsData } = useQuery({
    queryKey: ['accounts', 'select'],
    queryFn: () => getAccounts(1, 100),
    enabled: holding !== null,
  })
  const accounts = accountsData?.data ?? []

  const [accountId, setAccountId] = useState('')
  const [purchaseDate, setPurchaseDate] = useState('')
  const [quantity, setQuantity] = useState('')
  const [price, setPrice] = useState('')
  const [commission, setCommission] = useState('')
  const [fees, setFees] = useState('')

  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: createTaxLot,
    onSuccess: () => {
      // The lot creates a buy transaction and may shift holding totals, so
      // refresh all three.
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      queryClient.invalidateQueries({ queryKey: ['tax-lots'] })
      queryClient.invalidateQueries({ queryKey: ['trades'] })
      queryClient.invalidateQueries({ queryKey: ['transactions'] })
      setAccountId(''); setPurchaseDate(''); setQuantity(''); setPrice(''); setCommission(''); setFees('')
      reset()
      onClose()
    },
  })

  if (!holding) return null

  const holdingId = holding.id
  // Fall back to the first account until the user picks one, so the select
  // shows a real value without needing an effect to seed it.
  const effectiveAccountId = accountId || accounts[0]?.id || ''
  const canSubmit =
    effectiveAccountId !== '' && purchaseDate !== '' && parseFloat(quantity) > 0 && parseFloat(price) > 0

  function submit() {
    mutate({
      holding_id: holdingId,
      account_id: effectiveAccountId,
      purchase_date: purchaseDate,
      purchase_quantity: parseFloat(quantity) || 0,
      purchase_price: parseFloat(price) || 0,
      commission: parseFloat(commission) || 0,
      fees: parseFloat(fees) || 0,
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-start justify-between mb-6">
          <div>
            <h2 className="text-headline-sm text-on-surface">Add Tax Lot</h2>
            <p className="text-label-sm text-on-surface-variant">{holding.symbol}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account</label>
            {accounts.length === 0 ? (
              <p className="text-body-sm text-on-surface-variant">No accounts yet — create one first.</p>
            ) : (
              <select value={effectiveAccountId} onChange={(e) => setAccountId(e.target.value)} className={modalInputCls}>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
              </select>
            )}
          </div>

          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Purchase Date</label>
            <input type="date" value={purchaseDate} onChange={(e) => setPurchaseDate(e.target.value)} className={modalInputCls} />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Quantity</label>
              <input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="0.00" className={modalNumInputCls} />
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Purchase Price</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Commission</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={commission} onChange={(e) => setCommission(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Fees</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={fees} onChange={(e) => setFees(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
          </div>
        </div>

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={isPending || !canSubmit}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Add Lot'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Edit tax lot modal ────────────────────────────────────────────────────────

// SplitsStrip lists a holding's splits and records new ones. Any change
// rebuilds the holding's lots and realized gains, so everything derived from
// them is refetched.
function SplitsStrip({ holdingId }: { holdingId: string }) {
  const queryClient = useQueryClient()
  const { data: splits = [] } = useQuery({
    queryKey: ['splits', holdingId],
    queryFn: () => getSplits(holdingId),
  })

  const [adding, setAdding] = useState(false)
  const [date, setDate] = useState('')
  const [oldShares, setOldShares] = useState('')
  const [newShares, setNewShares] = useState('')

  const invalidate = () => {
    for (const key of ['splits', 'tax-lots', 'holdings', 'transactions', 'tax', 'trades']) {
      queryClient.invalidateQueries({ queryKey: [key] })
    }
  }
  const create = useMutation({
    mutationFn: createSplit,
    onSuccess: () => {
      invalidate()
      setAdding(false)
      setDate('')
      setOldShares('')
      setNewShares('')
    },
  })
  const remove = useMutation({ mutationFn: deleteSplit, onSuccess: invalidate })

  const oldN = parseFloat(oldShares)
  const newN = parseFloat(newShares)
  const canSubmit = date !== '' && oldN > 0 && newN > 0 && oldN !== newN
  const error = (create.error ?? remove.error) as Error | null

  if (splits.length === 0 && !adding) {
    return (
      <div className="flex justify-end">
        <button onClick={() => setAdding(true)} className="flex items-center gap-1 text-label-sm font-semibold text-secondary hover:opacity-80 transition-opacity">
          <span className="material-symbols-outlined text-base">call_split</span>
          Record Split
        </button>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-outline-variant bg-surface-container-low px-4 py-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[10px] text-label-caps text-on-surface-variant uppercase mr-2">Splits</span>
        {splits.map((s) => (
          <span key={s.id} className="inline-flex items-center gap-1 rounded-full border border-outline-variant bg-surface-container-lowest px-3 py-1 text-label-sm text-on-surface tabular-nums">
            {splitLabel(s)} on {formatDate(s.effective_date)}
            <button
              onClick={() => { if (window.confirm(`Delete the ${splitLabel(s)} split? Lots will be rebuilt without it.`)) remove.mutate(s.id) }}
              disabled={remove.isPending}
              className="ml-1 text-on-surface-variant hover:text-error disabled:opacity-50"
              aria-label="Delete split"
            >
              <span className="material-symbols-outlined text-sm leading-none">close</span>
            </button>
          </span>
        ))}
        {!adding && (
          <button onClick={() => setAdding(true)} className="ml-auto flex items-center gap-1 text-label-sm font-semibold text-secondary hover:opacity-80 transition-opacity">
            <span className="material-symbols-outlined text-base">add</span>
            Record Split
          </button>
        )}
      </div>

      {adding && (
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Effective (ex-) date</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={modalInputCls} />
          </div>
          <div className="w-28">
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">New shares</label>
            <input type="number" value={newShares} onChange={(e) => setNewShares(e.target.value)} placeholder="1" className={modalNumInputCls} />
          </div>
          <span className="pb-3 text-label-sm text-on-surface-variant">for every</span>
          <div className="w-28">
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Old shares</label>
            <input type="number" value={oldShares} onChange={(e) => setOldShares(e.target.value)} placeholder="8" className={modalNumInputCls} />
          </div>
          <div className="flex gap-2 pb-0.5">
            <button onClick={() => { setAdding(false); create.reset() }} disabled={create.isPending} className="px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
              Cancel
            </button>
            <button
              onClick={() => create.mutate({ holding_id: holdingId, effective_date: date, old_shares: oldN, new_shares: newN })}
              disabled={create.isPending || !canSubmit}
              className="px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              {create.isPending ? 'Saving…' : 'Save Split'}
            </button>
          </div>
        </div>
      )}

      {error && <p className="text-body-sm text-error">{error.message}</p>}
    </div>
  )
}

function EditTaxLotModal({ lot, onClose }: { lot: ApiTaxLot | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const { data: accountsData } = useQuery({
    queryKey: ['accounts', 'select'],
    queryFn: () => getAccounts(1, 100),
    enabled: lot !== null,
  })
  const accounts = accountsData?.data ?? []

  // Seeded from the lot; the parent remounts this modal per lot via a `key`, so
  // no effect is needed to sync when a different lot is picked.
  const [accountId, setAccountId] = useState(lot?.account_id ?? '')
  const [purchaseDate, setPurchaseDate] = useState(lot ? lot.purchase_date.slice(0, 10) : '')
  const [quantity, setQuantity] = useState(lot ? String(lot.purchase_quantity) : '')
  const [price, setPrice] = useState(lot ? String(lot.purchase_price) : '')

  const { mutate, isPending, error } = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof updateTaxLot>[1] }) =>
      updateTaxLot(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      queryClient.invalidateQueries({ queryKey: ['tax-lots'] })
      queryClient.invalidateQueries({ queryKey: ['trades'] })
      onClose()
    },
  })

  if (!lot) return null

  const lotId = lot.id
  const canSubmit =
    accountId !== '' && purchaseDate !== '' && parseFloat(quantity) > 0 && parseFloat(price) > 0

  function submit() {
    mutate({
      id: lotId,
      payload: {
        account_id: accountId,
        purchase_date: purchaseDate,
        purchase_quantity: parseFloat(quantity) || 0,
        purchase_price: parseFloat(price) || 0,
      },
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-start justify-between mb-6">
          <div>
            <h2 className="text-headline-sm text-on-surface">Edit Tax Lot</h2>
            <p className="text-label-sm text-on-surface-variant">{lot.symbol}</p>
            {Math.abs(lot.split_factor - 1) > 1e-9 && (
              <p className="mt-1 text-label-sm text-on-surface-variant">
                Enter the buy as it was traded, before any split. The lot is resized from it.
              </p>
            )}
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account</label>
            {accounts.length === 0 ? (
              <p className="text-body-sm text-on-surface-variant">No accounts yet — create one first.</p>
            ) : (
              <select value={accountId} onChange={(e) => setAccountId(e.target.value)} className={modalInputCls}>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
              </select>
            )}
          </div>

          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Purchase Date</label>
            <input type="date" value={purchaseDate} onChange={(e) => setPurchaseDate(e.target.value)} className={modalInputCls} />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Quantity</label>
              <input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="0.00" className={modalNumInputCls} />
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Purchase Price</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
          </div>
        </div>

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={isPending || !canSubmit}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Add transaction modal ─────────────────────────────────────────────────────

const TRANSACTION_ACTIONS = ['Buy', 'Sell', 'Dividend', 'Interest', 'Fee', 'Deposit', 'Withdrawal', 'Other']

// The add form only handles trades for now (buy/sell of an asset), where the
// amount is derived from quantity x price rather than entered directly.
const TRADE_ACTIONS = ['Buy', 'Sell']

function AddTransactionModal({ holding, onClose }: { holding: { id: string; symbol: string } | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const { data: accountsData } = useQuery({
    queryKey: ['accounts', 'select'],
    queryFn: () => getAccounts(1, 100),
    enabled: holding !== null,
  })
  const accounts = accountsData?.data ?? []

  const [accountId, setAccountId] = useState('')
  const [action, setAction] = useState('Buy')
  const [date, setDate] = useState('')
  const [quantity, setQuantity] = useState('')
  const [price, setPrice] = useState('')
  const [commission, setCommission] = useState('')
  const [fees, setFees] = useState('')

  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: createTransaction,
    onSuccess: () => {
      // A buy also opens a tax lot and recomputes the holding, so refresh all
      // three lists.
      queryClient.invalidateQueries({ queryKey: ['transactions'] })
      queryClient.invalidateQueries({ queryKey: ['tax-lots'] })
      queryClient.invalidateQueries({ queryKey: ['trades'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      setAccountId(''); setAction('Buy'); setDate('')
      setQuantity(''); setPrice(''); setCommission(''); setFees('')
      reset()
      onClose()
    },
  })

  if (!holding) return null

  const holdingId = holding.id
  const symbol = holding.symbol === '—' ? '' : holding.symbol
  const effectiveAccountId = accountId || accounts[0]?.id || ''
  const qtyNum = parseFloat(quantity) || 0
  const priceNum = parseFloat(price) || 0
  // Buy is cash out (negative); sell is cash in (positive).
  const computedAmount = action === 'Sell' ? qtyNum * priceNum : -(qtyNum * priceNum)
  const canSubmit = effectiveAccountId !== '' && date !== '' && qtyNum > 0 && priceNum > 0

  function submit() {
    mutate({
      account_id: effectiveAccountId,
      holding_id: holdingId,
      symbol,
      action,
      date,
      quantity: qtyNum,
      price: priceNum,
      amount: computedAmount,
      commission: parseFloat(commission) || 0,
      fees: parseFloat(fees) || 0,
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-start justify-between mb-6">
          <div>
            <h2 className="text-headline-sm text-on-surface">Add Transaction</h2>
            <p className="text-label-sm text-on-surface-variant">{holding.symbol}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account</label>
            {accounts.length === 0 ? (
              <p className="text-body-sm text-on-surface-variant">No accounts yet — create one first.</p>
            ) : (
              <select value={effectiveAccountId} onChange={(e) => setAccountId(e.target.value)} className={modalInputCls}>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
              </select>
            )}
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Action</label>
              <select value={action} onChange={(e) => setAction(e.target.value)} className={modalInputCls}>
                {TRADE_ACTIONS.map((a) => <option key={a}>{a}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Date</label>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={modalInputCls} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Quantity</label>
              <input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="0.00" className={modalNumInputCls} />
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Price</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
          </div>

          <div className="rounded-lg bg-surface-container-low px-3 py-2.5 flex items-center justify-between">
            <span className="text-label-sm font-semibold text-on-surface">Amount <span className="font-normal text-on-surface-variant">(qty × price)</span></span>
            <span className={`text-data-tabular font-semibold tabular-nums ${computedAmount < 0 ? 'text-error' : computedAmount > 0 ? 'text-secondary' : 'text-on-surface'}`}>
              {fmtSignedCurrency(computedAmount)}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Commission</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={commission} onChange={(e) => setCommission(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Fees</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={fees} onChange={(e) => setFees(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
          </div>
        </div>

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={isPending || !canSubmit}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Add Transaction'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Edit transaction modal ────────────────────────────────────────────────────

function EditTransactionModal({ txn, onClose }: { txn: ApiTransaction | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const { data: accountsData } = useQuery({
    queryKey: ['accounts', 'select'],
    queryFn: () => getAccounts(1, 100),
    enabled: txn !== null,
  })
  const accounts = accountsData?.data ?? []

  // Seeded from the txn; parent remounts per txn via a `key`, so no sync effect.
  const [accountId, setAccountId] = useState(txn?.account_id ?? '')
  const [action, setAction] = useState(txn?.action ?? 'Buy')
  const [date, setDate] = useState(txn ? txn.date.slice(0, 10) : '')
  const [quantity, setQuantity] = useState(txn?.quantity != null ? String(txn.quantity) : '')
  const [price, setPrice] = useState(txn?.price != null ? String(txn.price) : '')
  const [amount, setAmount] = useState(txn != null ? String(txn.amount) : '')
  const [commission, setCommission] = useState(txn != null ? String(txn.commission) : '')
  const [fees, setFees] = useState(txn != null ? String(txn.fees) : '')

  const { mutate, isPending, error } = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof updateTransaction>[1] }) =>
      updateTransaction(id, payload),
    onSuccess: () => {
      // Editing a sell re-derives lot depletion and the holding aggregates.
      queryClient.invalidateQueries({ queryKey: ['transactions'] })
      queryClient.invalidateQueries({ queryKey: ['tax-lots'] })
      queryClient.invalidateQueries({ queryKey: ['trades'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      onClose()
    },
  })

  if (!txn) return null

  const txnId = txn.id
  // Keep the current action selectable even if it isn't one of the presets
  // (e.g. an imported "YOU BOUGHT ..." action).
  const actionOptions = TRANSACTION_ACTIONS.includes(action) ? TRANSACTION_ACTIONS : [action, ...TRANSACTION_ACTIONS]
  const canSubmit = accountId !== '' && action !== '' && date !== '' && amount.trim() !== ''

  function submit() {
    mutate({
      id: txnId,
      payload: {
        account_id: accountId,
        action,
        date,
        quantity: quantity.trim() === '' ? null : parseFloat(quantity),
        price: price.trim() === '' ? null : parseFloat(price),
        amount: parseFloat(amount) || 0,
        commission: parseFloat(commission) || 0,
        fees: parseFloat(fees) || 0,
      },
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-start justify-between mb-6">
          <div>
            <h2 className="text-headline-sm text-on-surface">Edit Transaction</h2>
            <p className="text-label-sm text-on-surface-variant">{txn.symbol || '—'}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account</label>
            {accounts.length === 0 ? (
              <p className="text-body-sm text-on-surface-variant">No accounts yet — create one first.</p>
            ) : (
              <select value={accountId} onChange={(e) => setAccountId(e.target.value)} className={modalInputCls}>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
              </select>
            )}
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Action</label>
              <select value={action} onChange={(e) => setAction(e.target.value)} className={modalInputCls}>
                {actionOptions.map((a) => <option key={a}>{a}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Date</label>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={modalInputCls} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Quantity</label>
              <input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="—" className={modalNumInputCls} />
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Price</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="—" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
          </div>

          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Amount</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
              <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
            </div>
            <p className="mt-1 text-label-sm text-on-surface-variant">Negative for cash out (buys, fees); positive for cash in.</p>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Commission</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={commission} onChange={(e) => setCommission(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Fees</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
                <input type="number" value={fees} onChange={(e) => setFees(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
              </div>
            </div>
          </div>
        </div>

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={isPending || !canSubmit}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Dividend modals ──────────────────────────────────────────────────────────

// What the payment is, not how it's taxed: the jurisdiction rules turn a
// category plus the holding's tax class into qualified, ordinary, or exempt.
const INCOME_CATEGORIES = [
  { value: 'dividend', label: 'Dividend' },
  { value: 'interest', label: 'Interest' },
]

// A dividend defaults to the category its payer would pay. A money-market or
// savings balance pays interest; a security pays a dividend.
function defaultIncomeCategory(assetType: string): string {
  return isValueOnly(assetType) ? 'interest' : 'dividend'
}

type DividendTarget = { id: string; symbol: string; assetType: string }

function AddDividendModal({ holding, onClose }: { holding: DividendTarget | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const { data: accountsData } = useQuery({
    queryKey: ['accounts', 'select'],
    queryFn: () => getAccounts(1, 100),
    enabled: holding !== null,
  })
  const accounts = accountsData?.data ?? []

  const [accountId, setAccountId] = useState('')
  const [category, setCategory] = useState('')
  const [date, setDate] = useState('')
  const [amount, setAmount] = useState('')

  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: createDistribution,
    onSuccess: () => {
      // Income feeds the realized ledger and the tax summary, so both go stale.
      queryClient.invalidateQueries({ queryKey: ['distributions'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      queryClient.invalidateQueries({ queryKey: ['tax'] })
      setAccountId(''); setCategory(''); setDate(''); setAmount('')
      reset()
      onClose()
    },
  })

  if (!holding) return null

  const holdingId = holding.id
  const symbol = holding.symbol === '—' ? '' : holding.symbol
  const assetType = holding.assetType
  const effectiveAccountId = accountId || accounts[0]?.id || ''
  const effectiveCategory = category || defaultIncomeCategory(assetType)
  const amountNum = parseFloat(amount) || 0
  // Income is cash in. A negative payment isn't a dividend - a return of
  // capital or a reversal is a different record - so it's rejected here.
  const canSubmit = effectiveAccountId !== '' && date !== '' && amountNum > 0

  function submit() {
    mutate({
      account_id: effectiveAccountId,
      holding_id: holdingId,
      symbol,
      asset_type: assetType || null,
      category: effectiveCategory,
      payment_date: date,
      amount: amountNum,
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-start justify-between mb-6">
          <div>
            <h2 className="text-headline-sm text-on-surface">Add Dividend</h2>
            <p className="text-label-sm text-on-surface-variant">{holding.symbol}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account</label>
            {accounts.length === 0 ? (
              <p className="text-body-sm text-on-surface-variant">No accounts yet — create one first.</p>
            ) : (
              <select value={effectiveAccountId} onChange={(e) => setAccountId(e.target.value)} className={modalInputCls}>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
              </select>
            )}
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Type</label>
              <select value={effectiveCategory} onChange={(e) => setCategory(e.target.value)} className={modalInputCls}>
                {INCOME_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Payment Date</label>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={modalInputCls} />
            </div>
          </div>

          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Amount</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
              <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
            </div>
            <p className="mt-1 text-label-sm text-on-surface-variant">
              The cash actually paid. How it splits into qualified, ordinary, or exempt is a
              jurisdiction's rule, worked out from this and the holding's tax class.
            </p>
          </div>
        </div>

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={isPending || !canSubmit}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Add Dividend'}
          </button>
        </div>
      </div>
    </div>
  )
}

function EditDividendModal({ dist, onClose }: { dist: ApiDistribution | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const { data: accountsData } = useQuery({
    queryKey: ['accounts', 'select'],
    queryFn: () => getAccounts(1, 100),
    enabled: dist !== null,
  })
  const accounts = accountsData?.data ?? []

  const [accountId, setAccountId] = useState(dist?.account_id ?? '')
  const [category, setCategory] = useState(dist?.category ?? 'dividend')
  // The API returns a timestamp; the date input wants the day alone.
  const [date, setDate] = useState(dist?.payment_date?.slice(0, 10) ?? '')
  const [amount, setAmount] = useState(String(dist?.amount ?? ''))

  const { mutate, isPending, error } = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof updateDistribution>[1] }) =>
      updateDistribution(id, payload),
    onSuccess: () => {
      // The realized event and its treatment are rebuilt from the payment, so
      // the income lists and the tax summary both go stale.
      queryClient.invalidateQueries({ queryKey: ['distributions'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      queryClient.invalidateQueries({ queryKey: ['tax'] })
      onClose()
    },
  })

  if (!dist) return null

  // The paying security isn't editable here - moving a payment to a different
  // holding is a different operation - so these ride along unchanged.
  const { id, holding_id, symbol, asset_type } = dist
  const amountNum = parseFloat(amount) || 0
  const canSubmit = accountId !== '' && date !== '' && amountNum > 0

  function submit() {
    mutate({
      id,
      payload: {
        account_id: accountId,
        holding_id,
        symbol,
        asset_type,
        category,
        payment_date: date,
        amount: amountNum,
      },
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-start justify-between mb-6">
          <div>
            <h2 className="text-headline-sm text-on-surface">Edit Dividend</h2>
            <p className="text-label-sm text-on-surface-variant">{dist.symbol || '—'}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account</label>
            <select value={accountId} onChange={(e) => setAccountId(e.target.value)} className={modalInputCls}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Type</label>
              <select value={category} onChange={(e) => setCategory(e.target.value)} className={modalInputCls}>
                {INCOME_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Payment Date</label>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={modalInputCls} />
            </div>
          </div>

          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Amount</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
              <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className={`${modalNumInputCls} pl-7`} />
            </div>
          </div>
        </div>

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={isPending || !canSubmit}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  )
}

export default function Portfolio() {
  const [mounted, setMounted] = useState(false)
  const [sort, setSort] = useState<{ field: HoldingSortField; direction: SortDirection }>({
    field: 'market_value',
    direction: 'desc',
  })
  const [statusFilter, setStatusFilter] = useState<HoldingStatusFilter>('Open')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<SubTab>('Tax Lots')
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: 10 })
  const [addOpen, setAddOpen] = useState(false)
  const [editingHolding, setEditingHolding] = useState<ApiHolding | null>(null)
  const [addLotHolding, setAddLotHolding] = useState<{ id: string; symbol: string } | null>(null)
  const [editingLot, setEditingLot] = useState<ApiTaxLot | null>(null)
  const [addTxnHolding, setAddTxnHolding] = useState<{ id: string; symbol: string } | null>(null)
  const [editingTxn, setEditingTxn] = useState<ApiTransaction | null>(null)
  const [addDistHolding, setAddDistHolding] = useState<DividendTarget | null>(null)
  const [editingDist, setEditingDist] = useState<ApiDistribution | null>(null)
  const [startTradeTxn, setStartTradeTxn] = useState<StartTradeTarget | null>(null)

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['holdings', pagination.pageIndex, pagination.pageSize, sort.field, sort.direction, statusFilter],
    queryFn: () =>
      getHoldings(pagination.pageIndex + 1, pagination.pageSize, sort.field, sort.direction, statusFilter),
  })

  // Narrowing the set changes how many pages there are, so the current page
  // index may no longer exist. Page 1 is the only index always valid.
  function changeStatusFilter(next: HoldingStatusFilter) {
    setStatusFilter(next)
    setPagination((p) => ({ ...p, pageIndex: 0 }))
    setExpandedId(null)
  }

  // Clicking the active column flips it; a new column starts descending, which
  // is the useful end of every money figure. Re-sorting reshuffles every page,
  // so page 1 is the only honest place to land.
  function toggleSort(field: HoldingSortField) {
    setSort((prev) =>
      prev.field === field
        ? { field, direction: prev.direction === 'desc' ? 'asc' : 'desc' }
        : { field, direction: 'desc' },
    )
    setPagination((p) => ({ ...p, pageIndex: 0 }))
  }

  useEffect(() => {
    const t1 = setTimeout(() => setMounted(true), 100)
    return () => clearTimeout(t1)
  }, [])

  function toggleRow(id: string) {
    if (expandedId === id) {
      setExpandedId(null)
    } else {
      setExpandedId(id)
      setActiveTab('Tax Lots')
    }
  }

  const holdings = data?.data ?? []
  // Allocation covers the whole portfolio, so it has its own query rather than
  // being derived from the table's current page.
  const { data: allocationData } = useQuery({
    queryKey: ['holdings', 'allocation'],
    queryFn: getAllocation,
  })
  const allocation = allocationData?.asset_classes ?? []
  const sectors = allocationData?.equity_sectors ?? []
  const equityValue = allocationData?.equity_value ?? 0
  const equityPct = allocationData?.equity_percent ?? 0
  // The market value of every holding, not just the page on screen - the
  // allocation endpoint already sums the whole portfolio to weight its slices.
  const portfolioValue = allocationData?.total_value ?? 0
  // Allocation is computed relative to the market value of the holdings on the
  // current page — a stand-in until a portfolio-total endpoint exists.
  const totalMarketValue = holdings.reduce((sum, h) => sum + (h.current_value ?? 0), 0)
  const pageHoldings = holdings.map((h) => toViewHolding(h, totalMarketValue))
  const pageCount = Math.max(1, Math.ceil((data?.total ?? 0) / pagination.pageSize))
  const canPrev = pagination.pageIndex > 0
  const canNext = pagination.pageIndex < pageCount - 1

  return (
    <>
      <div className="p-8">
        {/* Page header */}
        <div className="flex items-start justify-between mb-8">
          <div>
            <h1 className="text-headline-lg text-on-surface mb-1">Portfolio Breakdown</h1>
            <p className="text-body-lg text-on-surface-variant">
              Detailed analysis of your {fmtCurrency(portfolioValue)} portfolio.
            </p>
          </div>
          <div className="flex gap-3">
            <button className="flex items-center gap-2 px-4 py-2 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors">
              <span className="material-symbols-outlined text-xl">picture_as_pdf</span>
              Export PDF
            </button>
            <button className="flex items-center gap-2 px-4 py-2 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity">
              <span className="material-symbols-outlined text-xl">tune</span>
              Adjust Weights
            </button>
          </div>
        </div>

        {/* Bento grid */}
        <div className="grid grid-cols-12 gap-6 mb-6">
          {/* Asset Allocation */}
          <div className="col-span-12 lg:col-span-5 bg-surface-container-lowest rounded-xl shadow-card p-6">
            <h2 className="text-headline-sm text-on-surface mb-1">Asset Allocation</h2>
            <p className="text-body-md text-on-surface-variant mb-6">Portfolio composition by asset class</p>

            {/* Doughnut chart. The centre reads out equity, since "how much is
                actually in stocks" is the question the split exists to answer. */}
            <div className="flex justify-center mb-6">
              <div className="relative w-48 h-48">
                <div className="w-48 h-48 rounded-full" style={{ background: doughnutGradient(allocation) }} />
                <div className="absolute inset-0 flex items-center justify-center">
                  <div className="w-28 h-28 rounded-full bg-surface-container-lowest flex flex-col items-center justify-center">
                    <span className="text-headline-sm text-on-surface font-bold">{equityPct.toFixed(1)}%</span>
                    <span className="text-label-caps text-on-surface-variant uppercase">Equity</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Legend */}
            <div className="space-y-3">
              {allocation.length === 0 && (
                <p className="text-body-md text-on-surface-variant">No valued holdings yet.</p>
              )}
              {allocation.map((slice, i) => (
                <div key={slice.label} className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-3 h-3 rounded-full" style={{ backgroundColor: sliceColor(i) }} />
                    <span className="text-body-md text-on-surface">{slice.label}</span>
                  </div>
                  <div className="flex items-center gap-4">
                    <span className="text-body-md font-semibold text-on-surface tabular-nums">
                      {fmtCurrency(slice.value)}
                    </span>
                    <span className="text-label-sm text-on-surface-variant w-12 text-right tabular-nums">
                      {slice.percent.toFixed(1)}%
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Sector Exposure */}
          <div className="col-span-12 lg:col-span-7 bg-surface-container-lowest rounded-xl shadow-card p-6">
            <h2 className="text-headline-sm text-on-surface mb-1">Sector Exposure</h2>
            <p className="text-body-md text-on-surface-variant mb-6">
              Within equities only — {fmtCurrency(equityValue)}
              {equityPct > 0 && <span> · {equityPct.toFixed(1)}% of the portfolio</span>}
            </p>

            <div className="space-y-5">
              {sectors.length === 0 && (
                <p className="text-body-md text-on-surface-variant">No equity holdings with a value yet.</p>
              )}
              {sectors.map((sector, i) => (
                <div key={sector.label}>
                  <div className="flex justify-between mb-1.5">
                    <span className="text-body-md text-on-surface">{sector.label}</span>
                    <span className="text-body-md text-on-surface-variant tabular-nums">
                      {fmtCurrency(sector.value)}
                      <span className="ml-3 font-semibold text-on-surface">{sector.percent.toFixed(1)}%</span>
                    </span>
                  </div>
                  <div className="w-full bg-surface-container-high rounded-full h-2">
                    <div
                      className="h-2 rounded-full bg-primary transition-all duration-700 ease-out"
                      style={{
                        width: mounted ? `${sector.percent}%` : '0%',
                        transitionDelay: `${i * 80}ms`,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Holdings table */}
        <div className="bg-surface-container-lowest rounded-xl shadow-card">
          <div className="flex items-center justify-between px-6 py-4 border-b border-outline-variant">
            <h2 className="text-headline-sm text-on-surface">Current Holdings</h2>
            <div className="flex items-center gap-3">
              <FilterMenu status={statusFilter} onStatusChange={changeStatusFilter} />
              <button
                onClick={() => setAddOpen(true)}
                className="flex items-center gap-1.5 px-4 py-1.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity"
              >
                <span className="material-symbols-outlined text-lg">add</span>
                Add Holding
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-outline-variant">
                  <th className="text-left px-4 py-3 text-label-caps text-on-surface-variant uppercase">Symbol</th>
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Price</th>
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Quantity</th>
                  <SortableHeader label="Market Value" field="market_value" sort={sort} onSort={toggleSort} />
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Avg Cost</th>
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Cost Basis</th>
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Unrealized Gain</th>
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Realized Gain</th>
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Dividend Income</th>
                  <th className="text-right px-4 py-3 text-label-caps text-on-surface-variant uppercase">Allocation</th>
                </tr>
              </thead>
              <tbody>
                {isLoading && (
                  <tr>
                    <td colSpan={10} className="px-4 py-10 text-center text-body-md text-on-surface-variant">
                      Loading holdings…
                    </td>
                  </tr>
                )}
                {!isLoading && isError && (
                  <tr>
                    <td colSpan={10} className="px-4 py-10 text-center text-body-md text-error">
                      {error instanceof Error ? error.message : 'Failed to load holdings'}
                    </td>
                  </tr>
                )}
                {!isLoading && !isError && pageHoldings.length === 0 && (
                  <tr>
                    <td colSpan={10} className="px-4 py-10 text-center text-body-md text-on-surface-variant">
                      {statusFilter === 'Open' ? 'No holdings yet.' : `No ${statusFilter === 'all' ? '' : statusFilter.toLowerCase() + ' '}holdings match this filter.`}
                    </td>
                  </tr>
                )}
                {!isLoading && !isError && pageHoldings.map((h) => {
                  const expanded = expandedId === h.id
                  return (
                    <Fragment key={h.id}>
                      <tr
                        onClick={() => toggleRow(h.id)}
                        className="group border-b border-outline-variant hover:bg-surface-container-low transition-colors cursor-pointer"
                      >
                        <td className="px-4 py-4">
                          <div className="flex items-center gap-3">
                            <span
                              className={`material-symbols-outlined text-lg text-on-surface-variant transition-transform group-hover:text-primary ${
                                expanded ? 'rotate-90' : ''
                              }`}
                            >
                              chevron_right
                            </span>
                            <div>
                              <div className="flex items-center gap-2">
                                <p className="text-body-md font-semibold text-on-surface">{h.symbol}</p>
                                <StatusBadge status={h.status} />
                              </div>
                              <p className="text-label-sm text-on-surface-variant">{h.assetClass}</p>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-4 text-right text-data-tabular text-on-surface tabular-nums">{h.price}</td>
                        <td className="px-4 py-4 text-right text-data-tabular text-on-surface tabular-nums">{h.quantity}</td>
                        <td className="px-4 py-4 text-right text-data-tabular font-semibold text-on-surface tabular-nums">{h.marketValue}</td>
                        <td className="px-4 py-4 text-right text-data-tabular text-on-surface tabular-nums">{h.averageCostBasis}</td>
                        <td className="px-4 py-4 text-right text-data-tabular text-on-surface tabular-nums">{h.costBasisTotal}</td>
                        {gainCell(h.gainUnrealizedAmount, h.gainUnrealizedPercent)}
                        {gainCell(h.gainRealizedAmount, h.gainRealizedPercent)}
                        <td className="px-4 py-4 text-right text-data-tabular text-on-surface tabular-nums">{h.dividendIncome}</td>
                        <td className="px-4 py-4 text-right text-data-tabular text-on-surface-variant tabular-nums">
                          <span className="inline-flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                            {h.allocation}
                            <RowMenu
                              onEdit={() => {
                                const raw = holdings.find((x) => x.id === h.id)
                                if (raw) setEditingHolding(raw)
                              }}
                            />
                          </span>
                        </td>
                      </tr>
                      {expanded && (
                        <tr className="bg-surface-container-lowest border-b border-outline-variant">
                          <td className="p-0" colSpan={10}>
                            <SubPanel
                              holding={h}
                              activeTab={activeTab}
                              onTabChange={setActiveTab}
                              onAddLot={() => setAddLotHolding({ id: h.id, symbol: h.symbol })}
                              onEditLot={setEditingLot}
                              onAddTransaction={() => setAddTxnHolding({ id: h.id, symbol: h.symbol })}
                              onEditTransaction={setEditingTxn}
                              onAddDividend={() => setAddDistHolding({ id: h.id, symbol: h.symbol, assetType: h.assetType })}
                              onEditDividend={setEditingDist}
                              onStartTrade={setStartTradeTxn}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
          {/* Pagination */}
          <div className="flex items-center justify-between px-6 py-4 border-t border-outline-variant">
            <div className="flex items-center gap-2">
              <span className="text-label-sm text-on-surface-variant">Rows per page</span>
              <select
                value={pagination.pageSize}
                onChange={(e) => setPagination({ pageIndex: 0, pageSize: Number(e.target.value) })}
                className="px-2 py-1 bg-surface-container-low border border-outline-variant rounded-lg text-label-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors"
              >
                {[10, 20, 50].map((size) => <option key={size} value={size}>{size}</option>)}
              </select>
            </div>
            <div className="flex items-center gap-3">
              <p className="text-label-sm text-on-surface-variant">
                Page {pagination.pageIndex + 1} of {pageCount}
              </p>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setPagination((p) => ({ ...p, pageIndex: p.pageIndex - 1 }))}
                  disabled={!canPrev}
                  className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors disabled:opacity-40"
                >
                  <span className="material-symbols-outlined text-xl">chevron_left</span>
                </button>
                <button
                  onClick={() => setPagination((p) => ({ ...p, pageIndex: p.pageIndex + 1 }))}
                  disabled={!canNext}
                  className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors disabled:opacity-40"
                >
                  <span className="material-symbols-outlined text-xl">chevron_right</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <AddHoldingModal isOpen={addOpen} onClose={() => setAddOpen(false)} />
      <EditHoldingModal key={editingHolding?.id} holding={editingHolding} onClose={() => setEditingHolding(null)} />
      <AddTaxLotModal key={addLotHolding?.id} holding={addLotHolding} onClose={() => setAddLotHolding(null)} />
      <EditTaxLotModal key={editingLot?.id} lot={editingLot} onClose={() => setEditingLot(null)} />
      <AddTransactionModal key={addTxnHolding?.id} holding={addTxnHolding} onClose={() => setAddTxnHolding(null)} />
      <EditTransactionModal key={editingTxn?.id} txn={editingTxn} onClose={() => setEditingTxn(null)} />
      <AddDividendModal key={addDistHolding?.id} holding={addDistHolding} onClose={() => setAddDistHolding(null)} />
      <EditDividendModal key={editingDist?.id} dist={editingDist} onClose={() => setEditingDist(null)} />
      <StartTradeModal
        key={startTradeTxn?.id}
        txn={startTradeTxn}
        onClose={() => setStartTradeTxn(null)}
        onStarted={() => setActiveTab('Trades')}
      />
    </>
  )
}
