package models

import (
	"time"

	"github.com/google/uuid"
)

// AssetPrice is one day's price for a security, keyed by symbol rather than by
// holding: a price describes the security, it outlives any one holding row, and
// it can exist for something never held (a benchmark).
//
// Only Close is required. A stock's history comes as full OHLCV bars, but plenty
// of assets - a fund's NAV, a hand-entered valuation - have one figure per day,
// and they fit here with the rest left nil.
//
// Close is expected to be split-adjusted, as Yahoo and most vendors export it.
// Positions are valued in today's shares (see portfolio.Splits), so a close in
// pre-split dollars would misvalue every date before the split.
type AssetPrice struct {
	ID        uuid.UUID `gorm:"type:uuid;default:uuidv7();primaryKey" json:"id"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	Symbol    string    `gorm:"not null;uniqueIndex:idx_asset_price_symbol_date" json:"symbol"`
	AssetType string    `gorm:"not null" json:"asset_type"`
	Date      time.Time `gorm:"type:date;not null;uniqueIndex:idx_asset_price_symbol_date" json:"date"`

	Open     *float64 `json:"open"`
	High     *float64 `json:"high"`
	Low      *float64 `json:"low"`
	Close    float64  `gorm:"not null" json:"close"`
	AdjClose *float64 `json:"adj_close"`
	Volume   *int64   `json:"volume"`

	// UploadID is the import that last wrote this row; nil once prices come
	// from a provider instead.
	UploadID *uuid.UUID `gorm:"type:uuid;index" json:"upload_id"`
} // @name AssetPrice
