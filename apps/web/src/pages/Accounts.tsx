import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useOutletContext } from 'react-router-dom'
import { type Account, createAccount, getAccountCash, getAccounts, setAccountCash, updateAccount } from '../api/accounts'
import { createUser, getUsers } from '../api/users'
import { uploadFile } from '../api/uploads'
import PositionIssues from '../components/PositionIssues'

interface OutletCtx {
  addAccountOpen: boolean
  setAddAccountOpen: (v: boolean) => void
}

const ACCOUNT_TYPES = ['Brokerage', 'Savings', 'Checking', 'Credit Card', 'Crypto']
const TAX_TYPES = ['Personal', 'IRA', 'Roth']
const COST_BASIS_METHODS = ['FIFO', 'LIFO']

// ── Shared form fields ────────────────────────────────────────────────────────

interface AccountFormFieldsProps {
  nickname: string
  setNickname: (v: string) => void
  accountType: string
  setAccountType: (v: string) => void
  taxType: string
  setTaxType: (v: string) => void
  defaultCostBasis: string
  setDefaultCostBasis: (v: string) => void
  balance: string
  setBalance: (v: string) => void
  ownerIds: string[]
  toggleOwner: (id: string) => void
  users: { id: string; first_name: string; last_name: string }[]
}

function AccountFormFields({
  nickname, setNickname,
  accountType, setAccountType,
  taxType, setTaxType,
  defaultCostBasis, setDefaultCostBasis,
  balance, setBalance,
  ownerIds, toggleOwner,
  users,
}: AccountFormFieldsProps) {
  const inputCls = 'w-full px-3 py-2.5 bg-surface-container-low border border-outline-variant rounded-lg text-body-md text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors'

  const queryClient = useQueryClient()
  const [showAddOwner, setShowAddOwner] = useState(false)
  const [newFirst, setNewFirst] = useState('')
  const [newLast, setNewLast] = useState('')

  const createUserMut = useMutation({
    mutationFn: createUser,
    onSuccess: (user) => {
      queryClient.invalidateQueries({ queryKey: ['users'] })
      toggleOwner(user.id) // auto-select the newly added owner
      setNewFirst(''); setNewLast(''); setShowAddOwner(false)
    },
  })

  return (
    <div className="space-y-4">
      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account Name</label>
        <input
          type="text"
          value={nickname}
          onChange={(e) => setNickname(e.target.value)}
          placeholder="e.g. My Fidelity IRA"
          className={inputCls}
        />
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Account Type</label>
        <select value={accountType} onChange={(e) => setAccountType(e.target.value)} className={inputCls}>
          {ACCOUNT_TYPES.map((t) => <option key={t}>{t}</option>)}
        </select>
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Tax Type</label>
        <select value={taxType} onChange={(e) => setTaxType(e.target.value)} className={inputCls}>
          {TAX_TYPES.map((t) => <option key={t}>{t}</option>)}
        </select>
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Default Cost Basis</label>
        <select value={defaultCostBasis} onChange={(e) => setDefaultCostBasis(e.target.value)} className={inputCls}>
          {COST_BASIS_METHODS.map((m) => <option key={m}>{m}</option>)}
        </select>
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Owners</label>
        {users.length > 0 && (
          <div className="space-y-1.5">
            {users.map((user) => (
              <label
                key={user.id}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-surface-container-low transition-colors"
              >
                <input
                  type="checkbox"
                  checked={ownerIds.includes(user.id)}
                  onChange={() => toggleOwner(user.id)}
                  className="w-4 h-4 accent-secondary"
                />
                <span className="text-body-md text-on-surface">{user.first_name} {user.last_name}</span>
              </label>
            ))}
          </div>
        )}

        {showAddOwner ? (
          <div className="mt-2 space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={newFirst}
                onChange={(e) => setNewFirst(e.target.value)}
                placeholder="First name"
                className={inputCls}
              />
              <input
                type="text"
                value={newLast}
                onChange={(e) => setNewLast(e.target.value)}
                placeholder="Last name"
                className={inputCls}
              />
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => createUserMut.mutate({ first_name: newFirst.trim(), last_name: newLast.trim() })}
                disabled={createUserMut.isPending || !newFirst.trim() || !newLast.trim()}
                className="px-3 py-1.5 bg-primary text-on-primary rounded-lg text-label-sm font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
              >
                {createUserMut.isPending ? 'Adding…' : 'Add'}
              </button>
              <button
                type="button"
                onClick={() => { setShowAddOwner(false); setNewFirst(''); setNewLast('') }}
                className="px-3 py-1.5 border border-outline-variant rounded-lg text-label-sm text-on-surface hover:bg-surface-container-high transition-colors"
              >
                Cancel
              </button>
            </div>
            {createUserMut.error && <p className="text-body-sm text-error">{(createUserMut.error as Error).message}</p>}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setShowAddOwner(true)}
            className="mt-1 flex items-center gap-1 text-label-sm font-semibold text-secondary hover:opacity-80 transition-opacity"
          >
            <span className="material-symbols-outlined text-base">add</span>
            Add owner
          </button>
        )}
      </div>

      <div>
        <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Balance</label>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-body-md text-on-surface-variant">$</span>
          <input
            type="number"
            value={balance}
            onChange={(e) => setBalance(e.target.value)}
            placeholder="0.00"
            className="w-full pl-7 pr-3 py-2.5 bg-surface-container-low border border-outline-variant rounded-lg text-body-md text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors tabular-nums"
          />
        </div>
      </div>
    </div>
  )
}

// ── Add modal ─────────────────────────────────────────────────────────────────

interface AddAccountModalProps {
  isOpen: boolean
  onClose: () => void
}

function AddAccountModal({ isOpen, onClose }: AddAccountModalProps) {
  const queryClient = useQueryClient()
  const [nickname, setNickname] = useState('')
  const [accountType, setAccountType] = useState('Brokerage')
  const [taxType, setTaxType] = useState('Personal')
  const [defaultCostBasis, setDefaultCostBasis] = useState('FIFO')
  const [balance, setBalance] = useState('')
  const [ownerIds, setOwnerIds] = useState<string[]>([])

  const { data: users = [] } = useQuery({ queryKey: ['users'], queryFn: getUsers })

  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: createAccount,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] })
      setNickname(''); setAccountType('Brokerage'); setTaxType('Personal')
      setDefaultCostBasis('FIFO')
      setBalance(''); setOwnerIds([])
      reset(); onClose()
    },
  })

  function toggleOwner(id: string) {
    setOwnerIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id])
  }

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
          <h2 className="text-headline-sm text-on-surface">Add New Account</h2>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <AccountFormFields
          nickname={nickname} setNickname={setNickname}
          accountType={accountType} setAccountType={setAccountType}
          taxType={taxType} setTaxType={setTaxType}
          defaultCostBasis={defaultCostBasis} setDefaultCostBasis={setDefaultCostBasis}
          balance={balance} setBalance={setBalance}
          ownerIds={ownerIds} toggleOwner={toggleOwner}
          users={users}
        />

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={() => mutate({ account_name: nickname, account_type: accountType, tax_type: taxType, default_cost_basis: defaultCostBasis, balance: parseFloat(balance) || 0, owner_ids: ownerIds })}
            disabled={isPending}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Add Account'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Edit modal ────────────────────────────────────────────────────────────────

interface EditAccountModalProps {
  account: Account | null
  onClose: () => void
}

function EditAccountModal({ account, onClose }: EditAccountModalProps) {
  const queryClient = useQueryClient()
  const [nickname, setNickname] = useState('')
  const [accountType, setAccountType] = useState('Brokerage')
  const [taxType, setTaxType] = useState('Personal')
  const [defaultCostBasis, setDefaultCostBasis] = useState('FIFO')
  const [balance, setBalance] = useState('')
  const [ownerIds, setOwnerIds] = useState<string[]>([])

  const { data: users = [] } = useQuery({ queryKey: ['users'], queryFn: getUsers })

  useEffect(() => {
    if (account) {
      setNickname(account.account_name)
      setAccountType(account.account_type)
      setTaxType(account.tax_type ?? 'Personal')
      setDefaultCostBasis(account.default_cost_basis ?? 'FIFO')
      setBalance(String(account.balance))
      setOwnerIds((account.owners ?? []).map((o) => o.id))
    }
  }, [account])

  const { mutate, isPending, error } = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof updateAccount>[1] }) =>
      updateAccount(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] })
      onClose()
    },
  })

  function toggleOwner(id: string) {
    setOwnerIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id])
  }

  if (!account) return null

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative bg-surface-container-lowest rounded-xl shadow-card w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: 'slideUp 0.25s ease-out' }}
      >
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-headline-sm text-on-surface">Edit Account</h2>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <AccountFormFields
          nickname={nickname} setNickname={setNickname}
          accountType={accountType} setAccountType={setAccountType}
          taxType={taxType} setTaxType={setTaxType}
          defaultCostBasis={defaultCostBasis} setDefaultCostBasis={setDefaultCostBasis}
          balance={balance} setBalance={setBalance}
          ownerIds={ownerIds} toggleOwner={toggleOwner}
          users={users}
        />

        {error && <p className="mt-4 text-body-sm text-error">{(error as Error).message}</p>}

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={() => mutate({ id: account.id, payload: { account_name: nickname, account_type: accountType, tax_type: taxType, default_cost_basis: defaultCostBasis, balance: parseFloat(balance) || 0, owner_ids: ownerIds } })}
            disabled={isPending}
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

function RowMenu({ onEdit, onUpload, onSetCash }: { onEdit: () => void; onUpload: () => void; onSetCash: () => void }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ top: 0, right: 0 })
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function handler(e: MouseEvent) {
      if (btnRef.current?.contains(e.target as Node)) return
      if (menuRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }
    // The menu is fixed-positioned, so close it if the page scrolls or resizes
    function close() { setOpen(false) }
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
    <div className="relative flex justify-end">
      <button
        ref={btnRef}
        onClick={toggle}
        className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors"
      >
        <span className="material-symbols-outlined text-xl">more_vert</span>
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          style={{ top: pos.top, right: pos.right }}
          className="fixed z-40 w-44 bg-surface-container-lowest rounded-lg shadow-card border border-outline-variant py-1"
        >
          <button
            onClick={() => { setOpen(false); onEdit() }}
            className="w-full flex items-center gap-2 px-3 py-2 text-body-md text-on-surface hover:bg-surface-container-low transition-colors"
          >
            <span className="material-symbols-outlined text-base">edit</span>
            Edit
          </button>
          <button
            onClick={() => { setOpen(false); onUpload() }}
            className="w-full flex items-center gap-2 px-3 py-2 text-body-md text-on-surface hover:bg-surface-container-low transition-colors"
          >
            <span className="material-symbols-outlined text-base">upload_file</span>
            Upload data
          </button>
          <button
            onClick={() => { setOpen(false); onSetCash() }}
            className="w-full flex items-center gap-2 px-3 py-2 text-body-md text-on-surface hover:bg-surface-container-low transition-colors"
          >
            <span className="material-symbols-outlined text-base">payments</span>
            Set cash balance
          </button>
        </div>,
        document.body,
      )}
    </div>
  )
}

// ── Cash balance modal ────────────────────────────────────────────────────────

// Today as YYYY-MM-DD in the user's own time zone, which is what a date input
// shows - toISOString would give tomorrow's date on a US evening.
function todayISO() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const usd = (v: number) => v.toLocaleString('en-US', { style: 'currency', currency: 'USD' })

// Sets an account's cash by hand, for a broker whose export carries no running
// cash balance. The amount is recorded as of the date and stands until it's set
// again or an import records a later balance.
function CashBalanceModal({ account, onClose }: { account: Account | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  // Null until the user picks one, meaning "the account's current cash holding".
  const [holdingId, setHoldingId] = useState<string | null>(null)
  const [value, setValue] = useState('')
  const [date, setDate] = useState(todayISO)

  const { data: cash, isLoading } = useQuery({
    queryKey: ['account-cash', account?.id],
    queryFn: () => getAccountCash(account!.id),
    enabled: !!account,
  })

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => setAccountCash(account!.id, {
      holding_id: selected || undefined,
      value: parseFloat(value),
      date,
    }),
    onSuccess: () => {
      // The balance row moves the account's balance, the cash holding's total
      // and the value history.
      queryClient.invalidateQueries({ queryKey: ['accounts'] })
      queryClient.invalidateQueries({ queryKey: ['account-cash'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      queryClient.invalidateQueries({ queryKey: ['value-history'] })
      onClose()
    },
  })

  if (!account) return null

  const options = cash?.options ?? []
  const selected = holdingId ?? cash?.holding?.id ?? ''
  // The generic Cash holding is created on first use, so offer it before it
  // exists; once it does, it's one of the options.
  const offerGeneric = !options.some((o) => o.symbol === '$CASH')
  const amount = parseFloat(value)
  const valid = value.trim() !== '' && !Number.isNaN(amount) && date !== ''

  const inputCls = 'w-full px-3 py-2.5 bg-surface-container-low border border-outline-variant rounded-lg text-body-md text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors'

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
            <h2 className="text-headline-sm text-on-surface">Set Cash Balance</h2>
            <p className="text-label-sm text-on-surface-variant">{account.account_name}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <p className="text-body-md text-on-surface-variant">
            {isLoading ? 'Loading…'
              : cash?.holding && cash.date
                ? <>Currently {usd(cash.value)} in {cash.holding.symbol}, as of {cash.date.slice(0, 10)}.</>
                : 'No cash recorded for this account yet.'}
          </p>

          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Held in</label>
            <select value={selected} onChange={(e) => setHoldingId(e.target.value)} className={inputCls}>
              {offerGeneric && <option value="">Cash (no fund)</option>}
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.symbol}{o.description && o.description !== o.symbol ? ` – ${o.description}` : ''} ({o.asset_type})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Amount</label>
              <input type="number" step="0.01" value={value} onChange={(e) => setValue(e.target.value)} placeholder="0.00" className={inputCls} />
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">As of</label>
              <input type="date" value={date} max={todayISO()} onChange={(e) => setDate(e.target.value)} className={inputCls} />
            </div>
          </div>

          <p className="text-body-sm text-on-surface-variant">
            The account&apos;s cash stays at this amount from that date until you set it again or an import records a newer balance.
            Choosing a different holding moves the account&apos;s earlier cash history to it.
          </p>

          {error && <p className="text-body-sm text-error">{(error as Error).message}</p>}
        </div>

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            Cancel
          </button>
          <button
            onClick={() => mutate()}
            disabled={isPending || !valid}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Upload modal ──────────────────────────────────────────────────────────────

const FILE_TYPES = [
  { value: 'holdings', label: 'Holdings' },
  { value: 'transactions', label: 'Transactions' },
]
// Which file types each institution's importer reads. A bank export is only
// ever account activity.
const INSTITUTIONS = [
  { value: 'fidelity', label: 'Fidelity', fileTypes: ['holdings', 'transactions'] },
  { value: 'netbenefits', label: 'Fidelity NetBenefits (401k)', fileTypes: ['holdings', 'transactions'] },
  { value: 'ally', label: 'Ally Bank', fileTypes: ['transactions'] },
  { value: 'ally-invest', label: 'Ally Invest (Brokerage)', fileTypes: ['transactions'] },
]

function UploadAccountModal({ account, onClose }: { account: Account | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [fileType, setFileType] = useState('holdings')
  const [institution, setInstitution] = useState('fidelity')
  const [file, setFile] = useState<File | null>(null)

  const { mutate, isPending, error, data: result, reset } = useMutation({
    mutationFn: uploadFile,
    onSuccess: () => {
      // An import creates an upload + upload transactions, and can create
      // holdings, transactions and tax lots - and it moves account balances.
      queryClient.invalidateQueries({ queryKey: ['accounts'] })
      queryClient.invalidateQueries({ queryKey: ['holdings'] })
      queryClient.invalidateQueries({ queryKey: ['transactions'] })
      queryClient.invalidateQueries({ queryKey: ['tax-lots'] })
      queryClient.invalidateQueries({ queryKey: ['uploads'] })
      queryClient.invalidateQueries({ queryKey: ['upload-transactions'] })
      queryClient.invalidateQueries({ queryKey: ['value-history'] })
      queryClient.invalidateQueries({ queryKey: ['position-checks'] })
    },
  })

  if (!account) return null

  const inputCls = 'w-full px-3 py-2.5 bg-surface-container-low border border-outline-variant rounded-lg text-body-md text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors'

  const fileTypes = INSTITUTIONS.find((i) => i.value === institution)?.fileTypes ?? []

  function chooseInstitution(value: string) {
    setInstitution(value)
    reset()
    const types = INSTITUTIONS.find((i) => i.value === value)?.fileTypes ?? []
    if (!types.includes(fileType)) setFileType(types[0])
  }

  function submit() {
    if (!file) return
    mutate({ file, fileType, accountType: institution, accountId: account!.id })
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
            <h2 className="text-headline-sm text-on-surface">Upload Data</h2>
            <p className="text-label-sm text-on-surface-variant">{account.account_name}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Data Type</label>
              <select value={fileType} onChange={(e) => { setFileType(e.target.value); reset() }} className={inputCls}>
                {FILE_TYPES.filter((t) => fileTypes.includes(t.value)).map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-label-sm font-semibold text-on-surface mb-1.5">Institution</label>
              <select value={institution} onChange={(e) => chooseInstitution(e.target.value)} className={inputCls}>
                {INSTITUTIONS.map((i) => <option key={i.value} value={i.value}>{i.label}</option>)}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-label-sm font-semibold text-on-surface mb-1.5">File</label>
            <label className="flex items-center gap-2 px-3 py-2.5 border border-dashed border-outline-variant rounded-lg cursor-pointer hover:bg-surface-container-low transition-colors">
              <span className="material-symbols-outlined text-xl text-on-surface-variant">folder_open</span>
              <span className="text-body-md text-on-surface-variant truncate">{file ? file.name : 'Choose a CSV file'}</span>
              <input
                type="file"
                accept=".csv"
                className="hidden"
                onChange={(e) => { setFile(e.target.files?.[0] ?? null); reset() }}
              />
            </label>
          </div>

          {institution === 'ally' && !result && (
            <p className="text-body-md text-on-surface-variant">
              Interest is recorded as income; other activity only moves the balance. On the first import, the account&apos;s
              current balance ({account.balance.toLocaleString('en-US', { style: 'currency', currency: 'USD' })}) is taken as the balance the day before the file&apos;s first row.
            </p>
          )}
          {result && (
            <div className="rounded-lg bg-secondary-container px-3 py-2.5 text-body-sm text-on-secondary-container">
              Imported: {result.created} created, {result.updated} updated, {result.skipped} skipped.
            </div>
          )}
          {result?.issues && result.issues.length > 0 && (
            <div className="rounded-lg border border-error/40 px-3 py-2.5">
              <p className="flex items-center gap-2 text-body-md font-semibold text-error mb-2">
                <span className="material-symbols-outlined text-xl">warning</span>
                {result.issues.length} {result.issues.length === 1 ? 'position doesn\'t' : 'positions don\'t'} match the transaction ledger
              </p>
              <div className="max-h-48 overflow-y-auto">
                <PositionIssues issues={result.issues} />
              </div>
            </div>
          )}
          {error && <p className="text-body-sm text-error">{(error as Error).message}</p>}
        </div>

        <div className="flex gap-3 mt-6">
          <button onClick={onClose} disabled={isPending} className="flex-1 px-4 py-2.5 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50">
            {result ? 'Close' : 'Cancel'}
          </button>
          <button
            onClick={submit}
            disabled={isPending || !file}
            className="flex-1 px-4 py-2.5 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {isPending ? 'Importing…' : 'Import'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Page ──────────────────────────────────────────────────────────────────────

const columnHelper = createColumnHelper<Account>()

export default function Accounts() {
  const { addAccountOpen, setAddAccountOpen } = useOutletContext<OutletCtx>()
  const [editingAccount, setEditingAccount] = useState<Account | null>(null)
  const [uploadAccount, setUploadAccount] = useState<Account | null>(null)
  const [cashAccount, setCashAccount] = useState<Account | null>(null)
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: 20 })

  const { data, isLoading, isError } = useQuery({
    queryKey: ['accounts', pagination.pageIndex, pagination.pageSize],
    queryFn: () => getAccounts(pagination.pageIndex + 1, pagination.pageSize),
  })

  const accounts = data?.data ?? []
  const totalBalance = accounts.reduce((sum, acc) => sum + acc.balance, 0)
  const pageCount = data ? Math.ceil(data.total / pagination.pageSize) : 0

  const columns = [
    columnHelper.accessor('account_name', {
      header: 'Account',
      cell: (info) => (
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-primary-container flex items-center justify-center flex-shrink-0">
            <span className="material-symbols-outlined text-xl text-on-surface">account_balance</span>
          </div>
          <span className="text-body-md font-medium text-on-surface">{info.getValue()}</span>
        </div>
      ),
    }),
    columnHelper.accessor('account_type', {
      header: 'Type',
      cell: (info) => <span className="text-body-md text-on-surface-variant">{info.getValue()}</span>,
    }),
    columnHelper.accessor('owners', {
      header: 'Owners',
      cell: (info) => (
        <span className="text-body-md text-on-surface-variant">
          {(info.getValue() ?? []).map((o) => o.first_name).join(', ') || '—'}
        </span>
      ),
    }),
    columnHelper.accessor('balance', {
      header: () => <span className="block text-right">Balance</span>,
      cell: (info) => (
        <span className="block text-right text-data-tabular font-semibold text-on-surface tabular-nums">
          {info.getValue().toLocaleString('en-US', { style: 'currency', currency: 'USD' })}
        </span>
      ),
    }),
    columnHelper.display({
      id: 'actions',
      cell: (info) => (
        <RowMenu
          onEdit={() => setEditingAccount(info.row.original)}
          onUpload={() => setUploadAccount(info.row.original)}
          onSetCash={() => setCashAccount(info.row.original)}
        />
      ),
    }),
  ]

  const table = useReactTable({
    data: accounts,
    columns,
    pageCount,
    state: { pagination },
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
  })

  return (
    <>
      <div className="p-8">
        {/* Page header */}
        <div className="flex items-start justify-between mb-8">
          <div>
            <h1 className="text-headline-lg text-on-surface mb-1">Accounts</h1>
            <p className="text-body-md text-on-surface-variant">Manage and monitor all your financial institutions.</p>
          </div>
          <div className="flex gap-3">
            <button className="flex items-center gap-2 px-4 py-2 border border-outline-variant rounded-lg text-body-md text-on-surface hover:bg-surface-container-high transition-colors">
              <span className="material-symbols-outlined text-xl">download</span>
              Export CSV
            </button>
            <button
              onClick={() => setAddAccountOpen(true)}
              className="flex items-center gap-2 px-4 py-2 bg-primary text-on-primary rounded-lg text-body-md font-semibold hover:opacity-90 transition-opacity"
            >
              <span className="material-symbols-outlined text-xl">add</span>
              Add New Account
            </button>
          </div>
        </div>

        {/* Stats bento */}
        <div className="grid grid-cols-12 gap-6 mb-6">
          <div className="col-span-12 lg:col-span-8 bg-surface-container-lowest rounded-xl shadow-card p-6">
            <p className="text-label-caps text-on-surface-variant uppercase mb-1">Total Managed Balance</p>
            <div className="flex items-baseline gap-3 mb-1">
              <span className="text-headline-lg text-on-surface tabular-nums">
                {totalBalance.toLocaleString('en-US', { style: 'currency', currency: 'USD' })}
              </span>
            </div>
            <p className="text-body-md text-on-surface-variant">
              Across {data?.total ?? 0} account{data?.total !== 1 ? 's' : ''}
            </p>
          </div>

          <div className="col-span-12 lg:col-span-4 bg-primary-container rounded-xl shadow-card p-6">
            <p className="text-label-caps text-on-primary-container uppercase mb-3">Active Connections</p>
            <p className="text-headline-md text-on-primary font-bold mb-1">
              {data?.total ?? 0} Account{data?.total !== 1 ? 's' : ''}
            </p>
          </div>
        </div>

        {/* Accounts table */}
        <div className="bg-surface-container-lowest rounded-xl shadow-card mb-6">
          <div className="flex items-center justify-between px-6 py-4 border-b border-outline-variant">
            <h2 className="text-headline-sm text-on-surface">Account List</h2>
            <button className="text-body-md text-secondary font-semibold hover:opacity-80 transition-opacity">Manage All</button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id} className="border-b border-outline-variant">
                    {headerGroup.headers.map((header) => (
                      <th key={header.id} className="px-6 py-3 text-label-caps text-on-surface-variant uppercase text-left">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody>
                {isLoading && (
                  <tr><td colSpan={columns.length} className="px-6 py-8 text-center text-body-md text-on-surface-variant">Loading accounts…</td></tr>
                )}
                {isError && (
                  <tr><td colSpan={columns.length} className="px-6 py-8 text-center text-body-md text-error">Failed to load accounts.</td></tr>
                )}
                {!isLoading && !isError && accounts.length === 0 && (
                  <tr><td colSpan={columns.length} className="px-6 py-8 text-center text-body-md text-on-surface-variant">No accounts yet. Add one to get started.</td></tr>
                )}
                {table.getRowModel().rows.map((row) => (
                  <tr key={row.id} className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low transition-colors">
                    {row.getVisibleCells().map((cell) => (
                      <td key={cell.id} className="px-6 py-4">
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          <div className="flex items-center justify-between px-6 py-4 border-t border-outline-variant">
            <div className="flex items-center gap-2">
              <span className="text-label-sm text-on-surface-variant">Rows per page</span>
              <select
                value={pagination.pageSize}
                onChange={(e) => table.setPageSize(Number(e.target.value))}
                className="px-2 py-1 bg-surface-container-low border border-outline-variant rounded-lg text-label-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/30 focus:border-secondary transition-colors"
              >
                {[10, 20, 50].map((size) => <option key={size} value={size}>{size}</option>)}
              </select>
            </div>
            <div className="flex items-center gap-3">
              <p className="text-label-sm text-on-surface-variant">
                Page {table.getState().pagination.pageIndex + 1} of {Math.max(pageCount, 1)}
              </p>
              <div className="flex items-center gap-1">
                <button onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors disabled:opacity-40">
                  <span className="material-symbols-outlined text-xl">chevron_left</span>
                </button>
                <button onClick={() => table.nextPage()} disabled={!table.getCanNextPage()} className="w-8 h-8 flex items-center justify-center rounded-lg text-on-surface-variant hover:bg-surface-container-high transition-colors disabled:opacity-40">
                  <span className="material-symbols-outlined text-xl">chevron_right</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <AddAccountModal isOpen={addAccountOpen} onClose={() => setAddAccountOpen(false)} />
      <EditAccountModal account={editingAccount} onClose={() => setEditingAccount(null)} />
      <UploadAccountModal key={uploadAccount?.id} account={uploadAccount} onClose={() => setUploadAccount(null)} />
      <CashBalanceModal key={cashAccount?.id} account={cashAccount} onClose={() => setCashAccount(null)} />

      <style>{`
        @keyframes slideUp {
          from { opacity: 0; transform: translateY(24px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </>
  )
}
