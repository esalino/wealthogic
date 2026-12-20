const API_BASE = import.meta.env.API_URL ?? 'http://localhost:8080'

export interface CreateAccountPayload {
  account_name: string
  account_type: string
  tax_type: string
  default_cost_basis: string
  balance: number
  owner_ids: string[]
}

export interface Account {
  id: string
  account_name: string
  account_type: string
  tax_type: string
  default_cost_basis: string
  balance: number
  // The holding the account's cash sits in - its core sweep fund, or the
  // generic Cash holding. Null until an import has reported cash.
  cash_holding_id: string | null
  created_at: string
  updated_at: string
  owners?: { id: string; first_name: string; last_name: string }[]
}

export interface PaginatedAccounts {
  data: Account[]
  total: number
  page: number
  page_size: number
}

export async function getAccounts(page = 1, pageSize = 20): Promise<PaginatedAccounts> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) })
  const res = await fetch(`${API_BASE}/accounts?${params}`)

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to fetch accounts')
  }

  return res.json()
}

export interface UpdateAccountPayload {
  account_name: string
  account_type: string
  tax_type: string
  default_cost_basis: string
  balance: number
  owner_ids: string[]
}

export async function updateAccount(id: string, payload: UpdateAccountPayload): Promise<Account> {
  const res = await fetch(`${API_BASE}/accounts/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to update account')
  }

  return res.json()
}

export async function createAccount(payload: CreateAccountPayload): Promise<Account> {
  const res = await fetch(`${API_BASE}/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to create account')
  }

  return res.json()
}

// A holding an account's cash can sit in: a Cash, Money Market or Savings
// holding, valued by its balance rather than by shares.
export interface CashHoldingOption {
  id: string
  symbol: string
  description: string
  asset_type: string
}

// An account's current cash: the holding it sits in, and its latest balance
// with the date it was recorded. options lists every holding it could sit in.
export interface AccountCash {
  holding: CashHoldingOption | null
  value: number
  date: string | null
  options: CashHoldingOption[]
}

export interface SetAccountCashPayload {
  // Omit to keep the account's current cash holding (or the generic Cash one).
  holding_id?: string
  value: number
  // YYYY-MM-DD; defaults to today.
  date?: string
}

export async function getAccountCash(id: string): Promise<AccountCash> {
  const res = await fetch(`${API_BASE}/accounts/${id}/cash`)
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to fetch account cash')
  }
  return res.json()
}

export async function setAccountCash(id: string, payload: SetAccountCashPayload): Promise<AccountCash> {
  const res = await fetch(`${API_BASE}/accounts/${id}/cash`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to set account cash')
  }
  return res.json()
}
