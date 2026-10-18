import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getUploads, getUploadTransactions } from '../api/uploads'
import { deletePrices, getPriceCoverage, uploadPrices } from '../api/assetPrices'
import { formatDate, formatDateTime } from '../lib/datetime'

const PAGE_SIZES = [10, 20, 50]

interface Pagination {
  pageIndex: number
  pageSize: number
}


function fmtRange(start: string | null, end: string | null) {
  if (!start && !end) return '—'
  if (start && end) return `${formatDate(start)} – ${formatDate(end)}`
  return formatDate((start ?? end)!)
}

const fmtCurrency = (n: number) => (n ?? 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const fmtNumber = (n: number) => (n ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtSignedCurrency = (n: number) => `${(n ?? 0) < 0 ? '-' : '+'}${fmtCurrency(Math.abs(n ?? 0))}`

// Data types the import records. A row from before the kind was recorded has an
// empty file_type, which reads as unknown rather than being guessed at.
const DATA_TYPE_LABELS: Record<string, string> = {
  holdings: 'Positions',
  transactions: 'Transactions',
  prices: 'Prices',
}

function dataTypeChip(fileType: string) {
  const label = DATA_TYPE_LABELS[fileType]
  if (!label) return <span className="text-body-md text-on-surface-variant">—</span>

  // Positions and transactions are different kinds of import, not a ranking, so
  // the two chips differ in hue only - neither reads as better than the other.
  const tone =
    fileType === 'transactions'
      ? 'bg-secondary-container text-on-secondary-container'
      : fileType === 'prices'
        ? 'bg-primary-fixed text-on-primary-fixed'
        : 'bg-surface-container-high text-on-surface-variant'
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-label-sm font-semibold ${tone}`}>
      {label}
    </span>
  )
}

function amountColor(n: number) {
  if (n < 0) return 'text-error'
  if (n > 0) return 'text-secondary'
  return 'text-on-surface'
}

function TablePagination({ page, setPage, total }: { page: Pagination; setPage: (p: Pagination) => void; total: number }) {
  const pageCount = Math.max(1, Math.ceil(total / page.pageSize))
  const canPrev = page.pageIndex > 0
  const canNext = page.pageIndex < pageCount - 1

  return (
    <div className="flex items-center justify-between px-6 py-4 border-t border-outline-variant">
      <div className="flex items-center gap-2">
        <span className="text-label-sm text-on-surface-variant">Rows per page</span>
        <select
          value={page.pageSize}
          onChange={(e) => setPage({ pageIndex: 0, pageSize: Number(e.target.value) })}
          className="px-2 py-1 bg-surface-container-low border border-outline-variant rounded-lg text-label-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors"
        >
          {PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
        </select>
      </div>
      <div className="flex items-center gap-3">
        <p className="text-label-sm text-on-surface-variant">
          Page {page.pageIndex + 1} of {pageCount}
        </p>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setPage({ ...page, pageIndex: page.pageIndex - 1 })}
            disabled={!canPrev}
            className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors disabled:opacity-40"
          >
            <span className="material-symbols-outlined text-xl">chevron_left</span>
          </button>
          <button
            onClick={() => setPage({ ...page, pageIndex: page.pageIndex + 1 })}
            disabled={!canNext}
            className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors disabled:opacity-40"
          >
            <span className="material-symbols-outlined text-xl">chevron_right</span>
          </button>
        </div>
      </div>
    </div>
  )
}

function StateRow({ colSpan, children }: { colSpan: number; children: React.ReactNode }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-6 py-10 text-center text-body-md text-on-surface-variant">{children}</td>
    </tr>
  )
}

// ── Price history ─────────────────────────────────────────────────────────────

const PRICE_ASSET_TYPES = ['Stock', 'ETF', 'Mutual Fund', 'Option', 'Bond', 'Crypto', 'Other']

// A Yahoo download is named for its ticker ("AAPL.csv"), so the file name is a
// good first guess at the symbol.
function symbolFromFileName(name: string) {
  const base = name.replace(/\.[^.]+$/, '').trim()
  return /^[A-Za-z0-9.^-]{1,12}$/.test(base) ? base.toUpperCase() : ''
}

function PriceHistoryCard() {
  const queryClient = useQueryClient()
  const [file, setFile] = useState<File | null>(null)
  const [symbol, setSymbol] = useState('')
  const [assetType, setAssetType] = useState('Stock')

  const coverageQuery = useQuery({ queryKey: ['price-coverage'], queryFn: getPriceCoverage })
  const coverage = coverageQuery.data ?? []

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['price-coverage'] })
    queryClient.invalidateQueries({ queryKey: ['value-history'] })
    queryClient.invalidateQueries({ queryKey: ['uploads'] })
  }

  const upload = useMutation({ mutationFn: uploadPrices, onSuccess: invalidate })
  const remove = useMutation({ mutationFn: deletePrices, onSuccess: invalidate })

  const inputCls = 'w-full px-3 py-2.5 bg-surface-container-low border border-outline-variant rounded-lg text-body-md text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors'

  function chooseFile(f: File | null) {
    setFile(f)
    upload.reset()
    if (f) {
      const guess = symbolFromFileName(f.name)
      if (guess) setSymbol(guess)
    }
  }

  function submit() {
    if (!file || !symbol.trim()) return
    upload.mutate({ file, symbol: symbol.trim().toUpperCase(), assetType })
  }

  function confirmDelete(sym: string) {
    if (window.confirm(`Delete all price history for ${sym}?`)) remove.mutate(sym)
  }

  return (
    <div className="bg-surface-container-lowest rounded-xl shadow-card">
      <div className="px-6 py-4 border-b border-outline-variant">
        <h2 className="text-headline-sm text-on-surface">Price History</h2>
        <p className="text-body-md text-on-surface-variant mt-1">
          Daily prices for valuing past dates on the dashboard. One symbol per file, with a header row; Date and Close are
          required, and Open, High, Low, Adj Close and Volume are kept when present. Use split-adjusted closes (Yahoo&apos;s
          Close column is).
        </p>
      </div>

      <div className="px-6 py-4 border-b border-outline-variant">
        <div className="grid grid-cols-1 md:grid-cols-[2fr_1fr_1fr_auto] gap-4 items-end">
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">File</label>
            <label className="flex items-center gap-2 px-3 py-2.5 border border-dashed border-outline-variant rounded-lg cursor-pointer hover:bg-surface-container-low transition-colors">
              <span className="material-symbols-outlined text-xl text-on-surface-variant">folder_open</span>
              <span className="text-body-md text-on-surface-variant truncate">{file ? file.name : 'Choose a CSV file'}</span>
              <input
                type="file"
                accept=".csv,.tsv,.txt"
                className="hidden"
                onChange={(e) => { chooseFile(e.target.files?.[0] ?? null); e.target.value = '' }}
              />
            </label>
          </div>
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Symbol</label>
            <input value={symbol} onChange={(e) => { setSymbol(e.target.value); upload.reset() }} placeholder="AAPL" className={`${inputCls} uppercase`} />
          </div>
          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Asset Type</label>
            <select value={assetType} onChange={(e) => setAssetType(e.target.value)} className={inputCls}>
              {PRICE_ASSET_TYPES.map((t) => <option key={t}>{t}</option>)}
            </select>
          </div>
          <button
            onClick={submit}
            disabled={upload.isPending || !file || !symbol.trim()}
            className="px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {upload.isPending ? 'Importing…' : 'Import'}
          </button>
        </div>
        {upload.data && (
          <div className="mt-3 rounded-lg bg-secondary-container px-3 py-2.5 text-body-md text-on-secondary-container">
            Imported: {upload.data.created} new days, {upload.data.updated} updated, {upload.data.skipped} rows skipped.
          </div>
        )}
        {upload.error && <p className="mt-3 text-body-md text-error">{(upload.error as Error).message}</p>}
        {remove.error && <p className="mt-3 text-body-md text-error">{(remove.error as Error).message}</p>}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-outline-variant">
              <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Symbol</th>
              <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Asset Type</th>
              <th className="text-right px-6 py-3 text-label-caps text-on-surface-variant uppercase">Date Range</th>
              <th className="text-right px-6 py-3 text-label-caps text-on-surface-variant uppercase">Days</th>
              <th className="w-12" />
            </tr>
          </thead>
          <tbody>
            {coverageQuery.isLoading && <StateRow colSpan={5}>Loading price history…</StateRow>}
            {coverageQuery.isError && <StateRow colSpan={5}><span className="text-error">Failed to load price history.</span></StateRow>}
            {!coverageQuery.isLoading && !coverageQuery.isError && coverage.length === 0 && <StateRow colSpan={5}>No price history uploaded yet.</StateRow>}
            {coverage.map((row) => (
              <tr key={row.symbol} className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low transition-colors">
                <td className="px-6 py-3 text-body-md font-medium text-on-surface">{row.symbol}</td>
                <td className="px-6 py-3 text-body-md text-on-surface-variant">{row.asset_type}</td>
                <td className="px-6 py-3 text-right text-body-md text-on-surface-variant tabular-nums whitespace-nowrap">{fmtRange(row.first_date, row.last_date)}</td>
                <td className="px-6 py-3 text-right text-data-tabular text-on-surface tabular-nums">{row.days.toLocaleString('en-US')}</td>
                <td className="px-3 py-3 text-right">
                  <button
                    onClick={() => confirmDelete(row.symbol)}
                    disabled={remove.isPending}
                    title={`Delete ${row.symbol} prices`}
                    className="w-8 h-8 inline-flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high hover:text-error transition-colors disabled:opacity-40"
                  >
                    <span className="material-symbols-outlined text-xl">delete</span>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export default function UploadCenter() {
  const [historyPage, setHistoryPage] = useState<Pagination>({ pageIndex: 0, pageSize: 10 })
  const [txnPage, setTxnPage] = useState<Pagination>({ pageIndex: 0, pageSize: 10 })

  const uploadsQuery = useQuery({
    queryKey: ['uploads', historyPage.pageIndex, historyPage.pageSize],
    queryFn: () => getUploads(historyPage.pageIndex + 1, historyPage.pageSize),
  })
  const txnsQuery = useQuery({
    queryKey: ['upload-transactions', txnPage.pageIndex, txnPage.pageSize],
    queryFn: () => getUploadTransactions(txnPage.pageIndex + 1, txnPage.pageSize),
  })

  const uploads = uploadsQuery.data?.data ?? []
  const txns = txnsQuery.data?.data ?? []

  return (
    <div className="p-8">
      {/* Page header */}
      <div className="mb-8">
        <h1 className="text-headline-lg text-on-surface mb-2">Upload Center</h1>
        <p className="text-body-lg text-on-surface-variant max-w-2xl">
          Review your imported files and the transactions they contained, and upload price history.
        </p>
      </div>

      <div className="space-y-6">
        <PriceHistoryCard />

        {/* Upload History table */}
        <div className="bg-surface-container-lowest rounded-xl shadow-card">
          <div className="px-6 py-4 border-b border-outline-variant">
            <h2 className="text-headline-sm text-on-surface">Upload History</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-outline-variant">
                  <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Uploaded</th>
                  <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">File Name</th>
                  <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Account</th>
                  <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Data Type</th>
                  <th className="text-right px-6 py-3 text-label-caps text-on-surface-variant uppercase">Date Range</th>
                </tr>
              </thead>
              <tbody>
                {uploadsQuery.isLoading && <StateRow colSpan={5}>Loading uploads…</StateRow>}
                {uploadsQuery.isError && <StateRow colSpan={5}><span className="text-error">Failed to load uploads.</span></StateRow>}
                {!uploadsQuery.isLoading && !uploadsQuery.isError && uploads.length === 0 && <StateRow colSpan={5}>No uploads yet.</StateRow>}
                {uploads.map((row) => (
                  <tr key={row.id} className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low transition-colors">
                    <td className="px-6 py-4 text-body-md text-on-surface-variant tabular-nums whitespace-nowrap">{formatDateTime(row.created_at)}</td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-on-surface-variant text-base">description</span>
                        <span className="text-body-md text-on-surface">{row.file_name}</span>
                      </div>
                    </td>
                    <td className="px-6 py-4 text-body-md text-on-surface whitespace-nowrap">{row.account_name || '—'}</td>
                    <td className="px-6 py-4">{dataTypeChip(row.file_type)}</td>
                    <td className="px-6 py-4 text-right text-body-md text-on-surface-variant tabular-nums whitespace-nowrap">{fmtRange(row.start_date, row.end_date)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <TablePagination page={historyPage} setPage={setHistoryPage} total={uploadsQuery.data?.total ?? 0} />
        </div>

        {/* Upload Transactions table */}
        <div className="bg-surface-container-lowest rounded-xl shadow-card">
          <div className="flex items-center justify-between px-6 py-4 border-b border-outline-variant">
            <h2 className="text-headline-sm text-on-surface">Upload Transactions</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-outline-variant">
                  <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Date</th>
                  <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Symbol</th>
                  <th className="text-left px-6 py-3 text-label-caps text-on-surface-variant uppercase">Action</th>
                  <th className="text-right px-6 py-3 text-label-caps text-on-surface-variant uppercase">Quantity</th>
                  <th className="text-right px-6 py-3 text-label-caps text-on-surface-variant uppercase">Price</th>
                  <th className="text-right px-6 py-3 text-label-caps text-on-surface-variant uppercase">Amount</th>
                </tr>
              </thead>
              <tbody>
                {txnsQuery.isLoading && <StateRow colSpan={6}>Loading transactions…</StateRow>}
                {txnsQuery.isError && <StateRow colSpan={6}><span className="text-error">Failed to load transactions.</span></StateRow>}
                {!txnsQuery.isLoading && !txnsQuery.isError && txns.length === 0 && <StateRow colSpan={6}>No upload transactions yet.</StateRow>}
                {txns.map((row) => (
                  <tr key={row.id} className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low transition-colors">
                    <td className="px-6 py-4 text-body-md text-on-surface-variant tabular-nums whitespace-nowrap">{formatDate(row.date)}</td>
                    <td className="px-6 py-4 text-body-md font-medium text-on-surface">{row.symbol || '—'}</td>
                    <td className="px-6 py-4">
                      <span className="text-body-md text-on-surface-variant block max-w-[22rem] truncate" title={row.action}>{row.action}</span>
                    </td>
                    <td className="px-6 py-4 text-right text-data-tabular text-on-surface tabular-nums">{row.quantity != null ? fmtNumber(row.quantity) : '—'}</td>
                    <td className="px-6 py-4 text-right text-data-tabular text-on-surface tabular-nums">{row.price != null ? fmtCurrency(row.price) : '—'}</td>
                    <td className={`px-6 py-4 text-right text-data-tabular font-semibold tabular-nums ${amountColor(row.amount)}`}>{fmtSignedCurrency(row.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <TablePagination page={txnPage} setPage={setTxnPage} total={txnsQuery.data?.total ?? 0} />
        </div>
      </div>
    </div>
  )
}
