package models

import (
	"time"

	"github.com/google/uuid"
)

// HoldingBalance is what one account held of one holding at the end of a day,
// as the broker reported it. Holdings are shared across accounts, so the
// account is part of the key.
//
// It is how a position that isn't a share count at a price gets a history: a
// money-market sweep, a savings balance. For those (see Holding.ValuedByBalance)
// the latest balance on or before a date is the position's value then.
//
// A positions import also records a row for every other position it lists,
// with Quantity set. Those rows are never used to value anything - the lot
// ledger does that - but they are the broker's word on what the account held
// that day, which is what the ledger is reconciled against.
//
// Derived from imports; re-importing a day overwrites that day's row.
type HoldingBalance struct {
	ID        uuid.UUID `gorm:"type:uuid;default:uuidv7();primaryKey" json:"id"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	AccountID uuid.UUID `gorm:"type:uuid;not null;uniqueIndex:idx_holding_balance_day,priority:1" json:"account_id"`
	HoldingID uuid.UUID `gorm:"type:uuid;not null;uniqueIndex:idx_holding_balance_day,priority:2;index" json:"holding_id"`
	Date      time.Time `gorm:"type:date;not null;uniqueIndex:idx_holding_balance_day,priority:3" json:"date"`

	Value float64 `gorm:"not null" json:"value"`

	// Quantity is the share count the broker reported, in the shares of Date.
	// Nil for a balance with no shares behind it.
	Quantity *float64 `json:"quantity"`
} // @name HoldingBalance
