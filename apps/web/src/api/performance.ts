const API_BASE = import.meta.env.API_URL ?? 'http://localhost:8080'

export type ValueInterval = 'monthly' | 'yearly'

export interface ValuePoint {
  // A period end (last day of the month or year), or today for the period in
  // progress. A calendar date - format with formatDate.
  date: string
  value: number
  cash: number
  positions: number
  // Some position held on this date had no price near it and was valued at an
  // older one.
  estimated: boolean
}

export interface PriceGap {
  symbol: string
  asset_type: string
  // The first and last period ends that needed a price for this symbol.
  from: string
  to: string
}

export interface ExcludedAccount {
  id: string
  name: string
  balance: number
}

export interface ValueHistory {
  interval: ValueInterval
  points: ValuePoint[]
  excluded_accounts: ExcludedAccount[]
  missing_prices: PriceGap[]
}

export async function getValueHistory(interval: ValueInterval): Promise<ValueHistory> {
  const res = await fetch(`${API_BASE}/performance/value-history?interval=${interval}`)

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to fetch value history')
  }

  return res.json()
}
