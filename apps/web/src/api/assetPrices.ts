import type { UploadResult } from './uploads'

const API_BASE = import.meta.env.API_URL ?? 'http://localhost:8080'

export interface PriceCoverage {
  symbol: string
  asset_type: string
  first_date: string
  last_date: string
  days: number
}

export interface PriceUploadParams {
  file: File
  symbol: string
  assetType: string
}

export async function getPriceCoverage(): Promise<PriceCoverage[]> {
  const res = await fetch(`${API_BASE}/asset-prices/coverage`)

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to fetch price coverage')
  }

  return res.json()
}

export async function uploadPrices({ file, symbol, assetType }: PriceUploadParams): Promise<UploadResult> {
  const form = new FormData()
  form.append('file', file)
  form.append('symbol', symbol)
  form.append('asset_type', assetType)

  const res = await fetch(`${API_BASE}/asset-prices/upload`, { method: 'POST', body: form })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to upload prices')
  }

  return res.json()
}

export async function deletePrices(symbol: string): Promise<void> {
  const res = await fetch(`${API_BASE}/asset-prices/${encodeURIComponent(symbol)}`, { method: 'DELETE' })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? 'Failed to delete prices')
  }
}
