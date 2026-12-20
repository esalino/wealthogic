package portfolio

import (
	"errors"
	"math"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// CashHolding returns the generic Cash holding, creating it on first use. It
// is shared like every holding; which account's cash a balance is comes from
// the balance row.
func CashHolding(tx *gorm.DB) (*models.Holding, error) {
	var h models.Holding
	err := tx.Where("symbol = ? AND asset_type = ?", models.CashHoldingSymbol, models.AssetTypeCash).First(&h).Error
	if err == nil {
		return &h, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	h = models.Holding{
		AssetType:          models.AssetTypeCash,
		Symbol:             models.CashHoldingSymbol,
		Description:        "Cash",
		ContractMultiplier: 1,
	}
	if err := tx.Create(&h).Error; err != nil {
		return nil, err
	}
	return &h, nil
}

// AccountCashHolding returns the holding an account's cash is recorded
// against: the one the account names, or else the generic Cash holding, which
// the account is then pointed at.
func AccountCashHolding(tx *gorm.DB, accountID uuid.UUID) (uuid.UUID, error) {
	var account models.Account
	if err := tx.Select("id", "cash_holding_id").First(&account, "id = ?", accountID).Error; err != nil {
		return uuid.Nil, err
	}
	if account.CashHoldingID != nil {
		return *account.CashHoldingID, nil
	}
	cash, err := CashHolding(tx)
	if err != nil {
		return uuid.Nil, err
	}
	if err := tx.Model(&models.Account{}).Where("id = ?", accountID).Update("cash_holding_id", cash.ID).Error; err != nil {
		return uuid.Nil, err
	}
	return cash.ID, nil
}

// SetCashHolding names the holding an account's cash sits in - its core sweep
// fund, once a positions file has said which that is. Cash history recorded
// against the previous holding moves with it, since it was always this
// account's cash; on a day both have a row, the new holding's row stands.
func SetCashHolding(tx *gorm.DB, accountID, holdingID uuid.UUID) error {
	var account models.Account
	if err := tx.Select("id", "cash_holding_id").First(&account, "id = ?", accountID).Error; err != nil {
		return err
	}
	previous := account.CashHoldingID
	if previous != nil && *previous == holdingID {
		return nil
	}
	if previous != nil {
		if err := tx.Exec(`
			DELETE FROM holding_balances old
			USING holding_balances cur
			WHERE old.account_id = ? AND old.holding_id = ?
			  AND cur.account_id = old.account_id AND cur.holding_id = ? AND cur.date = old.date`,
			accountID, *previous, holdingID).Error; err != nil {
			return err
		}
		if err := tx.Model(&models.HoldingBalance{}).
			Where("account_id = ? AND holding_id = ?", accountID, *previous).
			Update("holding_id", holdingID).Error; err != nil {
			return err
		}
	}
	if err := tx.Model(&models.Account{}).Where("id = ?", accountID).Update("cash_holding_id", holdingID).Error; err != nil {
		return err
	}
	if previous != nil {
		// Its history just moved, so the old holding is empty - unless
		// another account still keeps cash in it.
		var remaining int64
		if err := tx.Model(&models.HoldingBalance{}).Where("holding_id = ?", *previous).Count(&remaining).Error; err != nil {
			return err
		}
		if remaining == 0 {
			if err := tx.Model(&models.Holding{}).Where("id = ?", *previous).
				Updates(map[string]any{"current_value": 0, "status": models.HoldingStatusClosed}).Error; err != nil {
				return err
			}
		} else if err := RecalcBalanceHolding(tx, *previous); err != nil {
			return err
		}
	}
	return RecalcBalanceHolding(tx, holdingID)
}

// RecordHoldingBalances stores balances an import reported. A day already on
// file is overwritten: the newer import is the one the user just chose to
// load, and overlapping exports agree anyway.
func RecordHoldingBalances(tx *gorm.DB, rows []models.HoldingBalance) error {
	if len(rows) == 0 {
		return nil
	}
	return tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "account_id"}, {Name: "holding_id"}, {Name: "date"}},
		DoUpdates: clause.AssignmentColumns([]string{"value", "quantity", "updated_at"}),
	}).CreateInBatches(rows, 500).Error
}

// RecordCashHistory stores an account's closing cash for each day an import
// reported one, against the account's cash holding.
func RecordCashHistory(tx *gorm.DB, accountID uuid.UUID, daily map[time.Time]float64) error {
	if len(daily) == 0 {
		return nil
	}
	holdingID, err := AccountCashHolding(tx, accountID)
	if err != nil {
		return err
	}
	rows := make([]models.HoldingBalance, 0, len(daily))
	for date, cash := range daily {
		rows = append(rows, models.HoldingBalance{AccountID: accountID, HoldingID: holdingID, Date: date, Value: cash})
	}
	if err := RecordHoldingBalances(tx, rows); err != nil {
		return err
	}
	return RecalcBalanceHolding(tx, holdingID)
}

// RecalcBalanceHolding sets a balance-valued holding's current value to what
// every account holds of it now: each account's latest balance, summed.
// Holdings are shared, so no one account's figure is the holding's. It's open
// while any account holds some, like a position with shares.
//
// A holding with no balances recorded keeps the value it was given by hand.
func RecalcBalanceHolding(tx *gorm.DB, holdingID uuid.UUID) error {
	var result struct {
		N     int64
		Total float64
	}
	if err := tx.Raw(`
		SELECT COUNT(*) AS n, COALESCE(SUM(value), 0) AS total FROM (
			SELECT DISTINCT ON (account_id) value
			FROM holding_balances WHERE holding_id = ?
			ORDER BY account_id, date DESC
		) latest`, holdingID).Scan(&result).Error; err != nil {
		return err
	}
	if result.N == 0 {
		return nil
	}
	status := models.HoldingStatusOpen
	if math.Abs(result.Total) < 0.005 {
		status = models.HoldingStatusClosed
	}
	return tx.Model(&models.Holding{}).Where("id = ?", holdingID).
		Updates(map[string]any{"current_value": result.Total, "status": status}).Error
}

// latestBalanceValues is each balance-valued holding's latest value in one
// account.
func latestBalanceValues(tx *gorm.DB, accountID uuid.UUID) ([]float64, error) {
	var values []float64
	err := tx.Raw(`
		SELECT DISTINCT ON (b.holding_id) b.value
		FROM holding_balances b JOIN holdings h ON h.id = b.holding_id
		WHERE b.account_id = ? AND h.asset_type IN ?
		ORDER BY b.holding_id, b.date DESC`, accountID, models.BalanceAssetTypes).Scan(&values).Error
	return values, err
}

// RecalcAccountBalance derives an account's balance: what its open lots are
// worth at each holding's last price, plus the latest balance of each holding
// valued by balance (its cash, a savings balance). A written option is a
// liability, so a short lot counts against the balance.
//
// Holdings are shared across accounts, so the position is read from the
// account's own lots and balances rather than from a holding's aggregates.
//
// An account with no lots and no balances has nothing to derive a balance
// from - a bank account with no importer - so its hand-entered balance stands.
func RecalcAccountBalance(tx *gorm.DB, accountID uuid.UUID) error {
	var lotCount int64
	if err := tx.Model(&models.TaxLot{}).Where("account_id = ?", accountID).Count(&lotCount).Error; err != nil {
		return err
	}
	balances, err := latestBalanceValues(tx, accountID)
	if err != nil {
		return err
	}
	if lotCount == 0 && len(balances) == 0 {
		return nil
	}

	var lots []models.TaxLot
	if err := tx.Where("account_id = ? AND remaining_quantity > ?", accountID, quantityEpsilon).
		Find(&lots).Error; err != nil {
		return err
	}

	holdingIDs := make([]uuid.UUID, 0, len(lots))
	seen := map[uuid.UUID]bool{}
	for _, lot := range lots {
		if !seen[lot.HoldingID] {
			seen[lot.HoldingID] = true
			holdingIDs = append(holdingIDs, lot.HoldingID)
		}
	}
	holdings := map[uuid.UUID]models.Holding{}
	if len(holdingIDs) > 0 {
		var found []models.Holding
		if err := tx.Find(&found, "id IN ?", holdingIDs).Error; err != nil {
			return err
		}
		for _, h := range found {
			holdings[h.ID] = h
		}
	}

	var balance float64
	for _, v := range balances {
		balance += v
	}
	for _, lot := range lots {
		h, ok := holdings[lot.HoldingID]
		if !ok {
			continue
		}
		value := lot.RemainingQuantity * h.LastPrice * h.Multiplier()
		if lot.Direction == models.DirectionShort {
			balance -= value
			continue
		}
		balance += value
	}

	return tx.Model(&models.Account{}).Where("id = ?", accountID).Update("balance", balance).Error
}

// RecalcAllAccountBalances re-derives every account's balance. A price moves
// every account holding the symbol, so a reprice can't tell which accounts it
// touched without asking each one anyway.
func RecalcAllAccountBalances(tx *gorm.DB) error {
	var ids []uuid.UUID
	if err := tx.Model(&models.Account{}).Pluck("id", &ids).Error; err != nil {
		return err
	}
	for _, id := range ids {
		if err := RecalcAccountBalance(tx, id); err != nil {
			return err
		}
	}
	return nil
}

// RecalcHoldingAccounts re-derives the balance of every account with a stake
// in a holding - lots in it, or balance rows against it. Account balances are
// stored, valued at each holding's last price, so anything that changes how a
// holding is valued (its price, its asset type) leaves them stale until this
// runs.
func RecalcHoldingAccounts(tx *gorm.DB, holdingID uuid.UUID) error {
	var ids []uuid.UUID
	if err := tx.Raw(`
		SELECT account_id FROM tax_lots WHERE holding_id = @id
		UNION
		SELECT account_id FROM holding_balances WHERE holding_id = @id`,
		map[string]any{"id": holdingID}).Scan(&ids).Error; err != nil {
		return err
	}
	for _, id := range ids {
		if err := RecalcAccountBalance(tx, id); err != nil {
			return err
		}
	}
	return nil
}

// ErrNotBalanceHolding is returned when an account's cash is set to a holding
// that is valued by shares, not by balance.
var ErrNotBalanceHolding = errors.New("cash can only sit in a Cash, Money Market or Savings holding")

// SetAccountCash records an account's cash balance as of a date, entered by
// hand rather than imported - for a broker whose export carries no running
// balance. It is one balance row like any import writes, so it's read the same
// way: the account's cash from that date on, until a later row says otherwise.
//
// holdingID names the holding the cash sits in (a money-market sweep fund, a
// broker's cash). Nil keeps the account's current cash holding, or falls back
// to the generic Cash holding. Naming a different holding than the account's
// current one moves the account's cash history to it, as an import that
// learns the account's core fund does.
func SetAccountCash(tx *gorm.DB, accountID uuid.UUID, holdingID *uuid.UUID, date time.Time, value float64) error {
	var target uuid.UUID
	if holdingID != nil {
		var holding models.Holding
		if err := tx.First(&holding, "id = ?", *holdingID).Error; err != nil {
			return err
		}
		if !holding.ValuedByBalance() {
			return ErrNotBalanceHolding
		}
		if err := SetCashHolding(tx, accountID, holding.ID); err != nil {
			return err
		}
		target = holding.ID
	} else {
		id, err := AccountCashHolding(tx, accountID)
		if err != nil {
			return err
		}
		target = id
	}

	if err := RecordHoldingBalances(tx, []models.HoldingBalance{
		{AccountID: accountID, HoldingID: target, Date: date, Value: value},
	}); err != nil {
		return err
	}
	if err := RecalcBalanceHolding(tx, target); err != nil {
		return err
	}
	return RecalcAccountBalance(tx, accountID)
}

// AccountCash is an account's current cash: the holding it sits in and its
// latest recorded balance. Holding is nil for an account with no cash
// holding yet; Date is nil when the holding has no balance for the account.
type AccountCash struct {
	Holding *models.Holding `json:"holding"`
	Value   float64         `json:"value"`
	Date    *time.Time      `json:"date"`
} // @name AccountCash

// GetAccountCash reads an account's current cash.
func GetAccountCash(tx *gorm.DB, accountID uuid.UUID) (*AccountCash, error) {
	var account models.Account
	if err := tx.Select("id", "cash_holding_id").First(&account, "id = ?", accountID).Error; err != nil {
		return nil, err
	}
	cash := &AccountCash{}
	if account.CashHoldingID == nil {
		return cash, nil
	}
	var holding models.Holding
	if err := tx.First(&holding, "id = ?", *account.CashHoldingID).Error; err != nil {
		return nil, err
	}
	cash.Holding = &holding

	var latest models.HoldingBalance
	err := tx.Where("account_id = ? AND holding_id = ?", accountID, holding.ID).
		Order("date DESC").First(&latest).Error
	switch {
	case err == nil:
		cash.Value = latest.Value
		cash.Date = &latest.Date
	case !errors.Is(err, gorm.ErrRecordNotFound):
		return nil, err
	}
	return cash, nil
}
