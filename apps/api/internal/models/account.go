package models

import (
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

// Account represents a brokerage or bank account.
type Account struct {
	ID               uuid.UUID      `gorm:"type:uuid;default:uuidv7();primaryKey" json:"id"`
	CreatedAt        time.Time      `json:"created_at"`
	UpdatedAt        time.Time      `json:"updated_at"`
	DeletedAt        gorm.DeletedAt `gorm:"index"                                           json:"-"`
	AccountName      string         `gorm:"not null"                                        json:"account_name"`
	AccountType      string         `gorm:"not null"                                        json:"account_type"`
	TaxType          string         `gorm:"not null"                                        json:"tax_type"`
	DefaultCostBasis string         `gorm:"not null;default:FIFO"                           json:"default_cost_basis"`
	Balance          float64        `json:"balance"`

	// CashHoldingID is the holding the account's cash sits in: its core sweep
	// fund (a Fidelity core money market) once a positions import has named
	// it, or the generic Cash holding until then. Cash is a position like any
	// other, valued by its balance history (see HoldingBalance); this only says
	// which holding an import's cash figure belongs to.
	CashHoldingID *uuid.UUID `gorm:"type:uuid" json:"cash_holding_id"`

	Transactions []Transaction `json:"transactions,omitempty"`
	Owners       []User        `gorm:"many2many:account_owners;"                       json:"owners,omitempty"`
} // @name Account
