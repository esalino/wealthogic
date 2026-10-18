package portfolio

import (
	"math"
	"sort"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// PositionIssue is a position where the broker and the lot ledger disagree on
// what an account held on a date. Quantities are in that date's shares, as
// the broker's file states them; a written option is negative.
//
// The usual causes are trades the ledger never saw - a position bought before
// the first imported transaction file - or a trade the ledger mis-applied.
type PositionIssue struct {
	HoldingID      uuid.UUID `json:"holding_id"`
	Symbol         string    `json:"symbol"`
	AssetType      string    `json:"asset_type"`
	BrokerQuantity float64   `json:"broker_quantity"`
	LedgerQuantity float64   `json:"ledger_quantity"`
} // @name PositionIssue

// reconcileTolerance absorbs float noise from split conversions, and nothing
// more: a real discrepancy is at least a fraction of a share.
const reconcileTolerance = 1e-6

// ReconcilePositions compares the positions a broker reported for an account
// on date (the HoldingBalance rows a positions import recorded with a
// quantity) against what the lot ledger says the account held at the end of
// that day. Every holding either side has is compared, so a ledger position
// the broker doesn't list is an issue too. Balance-valued holdings have no
// lots and aren't compared.
func ReconcilePositions(tx *gorm.DB, accountID uuid.UUID, date time.Time) ([]PositionIssue, error) {
	var snapshot []models.HoldingBalance
	if err := tx.Joins("JOIN holdings ON holdings.id = holding_balances.holding_id").
		Where("holding_balances.account_id = ? AND holding_balances.date = ? AND holding_balances.quantity IS NOT NULL", accountID, date).
		Where("holdings.asset_type NOT IN ?", models.BalanceAssetTypes).
		Find(&snapshot).Error; err != nil {
		return nil, err
	}

	var lots []models.TaxLot
	if err := tx.Where("account_id = ? AND acquired_date <= ?", accountID, date).Find(&lots).Error; err != nil {
		return nil, err
	}

	holdingIDs := map[uuid.UUID]bool{}
	for _, b := range snapshot {
		holdingIDs[b.HoldingID] = true
	}
	lotIDs := make([]uuid.UUID, 0, len(lots))
	for _, lot := range lots {
		holdingIDs[lot.HoldingID] = true
		lotIDs = append(lotIDs, lot.ID)
	}
	if len(holdingIDs) == 0 {
		return []PositionIssue{}, nil
	}
	ids := make([]uuid.UUID, 0, len(holdingIDs))
	for id := range holdingIDs {
		ids = append(ids, id)
	}

	var holdings []models.Holding
	if err := tx.Unscoped().Find(&holdings, "id IN ?", ids).Error; err != nil {
		return nil, err
	}
	var allSplits []models.StockSplit
	if err := tx.Where("holding_id IN ?", ids).Order("effective_date").Find(&allSplits).Error; err != nil {
		return nil, err
	}
	splits := map[uuid.UUID]Splits{}
	for _, s := range allSplits {
		splits[s.HoldingID] = append(splits[s.HoldingID], s)
	}

	var events []models.RealizedEvent
	if len(lotIDs) > 0 {
		if err := tx.Select("tax_lot_id", "event_date", "quantity").
			Where("origin = ? AND tax_lot_id IN ? AND event_date <= ? AND quantity IS NOT NULL", models.OriginDisposal, lotIDs, date).
			Find(&events).Error; err != nil {
			return nil, err
		}
	}

	byHolding := map[uuid.UUID]models.Holding{}
	for _, h := range holdings {
		byHolding[h.ID] = h
	}
	broker := map[uuid.UUID]float64{}
	for _, b := range snapshot {
		broker[b.HoldingID] += *b.Quantity
	}
	ledger := ledgerQuantities(lots, events, splits, date)

	issues := []PositionIssue{}
	for _, id := range ids {
		h := byHolding[id]
		if h.ValuedByBalance() {
			continue
		}
		if math.Abs(broker[id]-ledger[id]) <= reconcileTolerance {
			continue
		}
		issues = append(issues, PositionIssue{
			HoldingID:      id,
			Symbol:         h.Symbol,
			AssetType:      h.AssetType,
			BrokerQuantity: broker[id],
			LedgerQuantity: ledger[id],
		})
	}
	sort.Slice(issues, func(i, j int) bool { return issues[i].Symbol < issues[j].Symbol })
	return issues, nil
}

// ledgerQuantities nets each holding's lots open at the end of date - long
// less short - in that date's shares. Lots and closes are in today's shares,
// so the net is converted back through the holding's splits.
func ledgerQuantities(lots []models.TaxLot, events []models.RealizedEvent, splits map[uuid.UUID]Splits, date time.Time) map[uuid.UUID]float64 {
	closed := map[uuid.UUID]float64{}
	holdingOfLot := map[uuid.UUID]uuid.UUID{}
	for _, lot := range lots {
		holdingOfLot[lot.ID] = lot.HoldingID
	}
	for _, e := range events {
		if e.TaxLotID == nil {
			continue
		}
		s := splits[holdingOfLot[*e.TaxLotID]]
		closed[*e.TaxLotID] += s.ToCurrent(*e.Quantity, e.EventDate)
	}

	net := map[uuid.UUID]float64{}
	for _, lot := range lots {
		if lot.AcquiredDate.After(date) {
			continue
		}
		open := lot.Quantity - closed[lot.ID]
		if open <= quantityEpsilon {
			continue
		}
		if lot.Direction == models.DirectionShort {
			open = -open
		}
		net[lot.HoldingID] += open
	}
	for id, q := range net {
		net[id] = splits[id].FromCurrent(q, date)
	}
	return net
}

// AccountPositionCheck is one account's latest reconciliation: its positions
// as of the most recent positions import, against the ledger on that date.
type AccountPositionCheck struct {
	AccountID   uuid.UUID       `json:"account_id"`
	AccountName string          `json:"account_name"`
	AsOf        time.Time       `json:"as_of"`
	Issues      []PositionIssue `json:"issues"`
} // @name AccountPositionCheck

// ReconcileAllAccounts checks every account that has had a positions import,
// against its most recent one. It's computed, not stored, so fixing the
// ledger clears an issue without anyone having to dismiss it.
func ReconcileAllAccounts(tx *gorm.DB) ([]AccountPositionCheck, error) {
	var latest []struct {
		AccountID   uuid.UUID
		AccountName string
		AsOf        time.Time
	}
	if err := tx.Raw(`
		SELECT b.account_id, a.account_name, MAX(b.date) AS as_of
		FROM holding_balances b JOIN accounts a ON a.id = b.account_id AND a.deleted_at IS NULL
		WHERE b.quantity IS NOT NULL
		GROUP BY b.account_id, a.account_name
		ORDER BY a.account_name`).Scan(&latest).Error; err != nil {
		return nil, err
	}

	checks := make([]AccountPositionCheck, 0, len(latest))
	for _, l := range latest {
		issues, err := ReconcilePositions(tx, l.AccountID, l.AsOf)
		if err != nil {
			return nil, err
		}
		checks = append(checks, AccountPositionCheck{AccountID: l.AccountID, AccountName: l.AccountName, AsOf: l.AsOf, Issues: issues})
	}
	return checks, nil
}
