const API_BASE = import.meta.env.API_URL ?? 'http://localhost:8080'

// A position the broker and the lot ledger disagree on. Quantities are in the
// shares of the positions file's date; a written option is negative.
export interface PositionIssue {
  holding_id: string
  symbol: string
  asset_type: string
  broker_quantity: number
  ledger_quantity: number
}

// One account's positions as of its latest positions import, against the
// ledger on that date. Recomputed on every request, so fixing the ledger
// clears an issue.
export interface AccountPositionCheck {
  account_id: string
  account_name: string
  // The positions file's date. A calendar date - format with formatDate.
  as_of: string
  issues: PositionIssue[]
}

export async function getPositionChecks(): Promise<AccountPositionCheck[]> {
  const res = await fetch(`${API_BASE}/reconciliation/positions`)

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to fetch position checks')
  }

  return res.json()
}
