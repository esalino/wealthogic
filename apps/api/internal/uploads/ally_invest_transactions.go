package uploads

import (
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// Ally Invest (Ally's brokerage, not Ally Bank) lists account activity as nine
// columns, newest first:
//
//	DATE,ACTIVITY,QTY,SYM,DESCRIPTION,PRICE,COMMISSION,FEES,AMOUNT
//	12/04/2026,Dividend,0,TLT,ISHARES 20 PLUS YEAR TREASURY BOND ETF,0.00,0.00,0.00,32.53
//	07/30/2026,Sold,-500,QS,QUANTUMSCAPE CORPORATION,5.14,0.00,0.16,2567.34
//	01/26/2026,Cash Movement,0,T009041,TD AMERITRADE HLDG CORP Litigation payment_2,0.00,0.00,0.00,2.43
//
// Money columns may or may not carry "$" and thousands separators. There is no
// running cash balance, so unlike a Fidelity import this one records no cash
// history.
//
// Each row is read into the same parsedRow a Fidelity history produces and
// written by the same code (importTradeRows), so trades open and close lots,
// dividends and interest become income, and re-importing an overlapping file
// adds only the rows that are new.

var allyInvestHeaderMarkers = []string{"activity", "qty", "sym"}

const (
	aiColDate        = "date"
	aiColActivity    = "activity"
	aiColQty         = "qty"
	aiColSym         = "sym"
	aiColDescription = "description"
	aiColPrice       = "price"
	aiColCommission  = "commission"
	aiColFees        = "fees"
	aiColAmount      = "amount"
)

// mapAllyActivity normalizes an Ally Invest activity into the app's action
// vocabulary and its lot effect. Only stock and ETF trades are mapped; an
// activity not recognized here (a cash movement, a journal, a fee) passes
// through raw with no lot effect, as an unmapped Fidelity action does.
func mapAllyActivity(activity string) (action, effect, direction string) {
	switch strings.ToUpper(strings.TrimSpace(activity)) {
	case "BOUGHT", "BUY":
		return actionBuy, effectOpen, directionLong
	case "SOLD", "SELL":
		return actionSell, effectClose, directionLong
	case "DIVIDEND", "QUALIFIED DIVIDEND", "NON-QUALIFIED DIVIDEND":
		return actionDividend, "", ""
	case "INTEREST":
		return actionInterest, "", ""
	}
	return strings.TrimSpace(activity), "", ""
}

// allyInvestAssetType classifies a security from its description. Ally's
// descriptions are full names ("ISHARES 20 PLUS YEAR TREASURY BOND ETF"), so
// an ETF is checked first: a bond ETF names the treasuries it holds, and
// assetTypeFor would take it for a treasury.
func allyInvestAssetType(description string) string {
	desc := strings.ToUpper(description)
	switch {
	case strings.Contains(desc, "ETF"):
		return etfAssetType
	case strings.Contains(desc, "MONEY MARKET"):
		return cashAssetType
	}
	return defaultAssetType
}

// parseAllyInvestFile reads an Ally Invest activity export into rows, newest
// first (the file's order, which importTradeRows expects), along with the
// date range they cover. Every line that isn't a usable row is counted in
// result.Skipped.
func parseAllyInvestFile(r io.Reader, accountID uuid.UUID, result *Result) (rows []parsedRow, minDate, maxDate time.Time, err error) {
	reader := csv.NewReader(r)
	reader.FieldsPerRecord = -1
	reader.TrimLeadingSpace = true

	var cols columnIndex
	for {
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, minDate, maxDate, fmt.Errorf("failed to parse csv: %w", err)
		}

		if cols == nil {
			switch {
			case matchesHeader(record, allyInvestHeaderMarkers):
				cols = indexColumns(record)
				for _, name := range []string{aiColDate, aiColActivity, aiColQty, aiColSym, aiColAmount} {
					if _, ok := cols[name]; !ok {
						return nil, minDate, maxDate, fmt.Errorf("this Ally Invest export is missing the %s column", strings.ToUpper(name))
					}
				}
			case matchesHeader(record, allyHeaderMarkers):
				return nil, minDate, maxDate, errors.New("this is an Ally Bank (savings) export, not an Ally Invest one - " +
					"upload it with Ally Bank as the institution")
			case matchesHeader(record, transactionsHeaderMarkers):
				return nil, minDate, maxDate, errors.New("this is a Fidelity history, not an Ally Invest one - " +
					"upload it with Fidelity as the institution")
			default:
				result.Skipped++
			}
			continue
		}

		date, err := time.Parse(fidelityDateLayout, field(record, cols[aiColDate]))
		activity := field(record, cols[aiColActivity])
		if err != nil || activity == "" {
			result.Skipped++
			continue
		}
		amount := parseDollarPtr(field(record, cols[aiColAmount]))
		if amount == nil {
			result.Skipped++
			continue
		}

		if minDate.IsZero() || date.Before(minDate) {
			minDate = date
		}
		if maxDate.IsZero() || date.After(maxDate) {
			maxDate = date
		}

		rows = append(rows, allyInvestRow(accountID, date, activity,
			field(record, cols[aiColSym]),
			field(record, optionalColumn(cols, aiColDescription)),
			parseDollar(field(record, cols[aiColQty])),
			parseDollar(field(record, optionalColumn(cols, aiColPrice))),
			parseDollar(field(record, optionalColumn(cols, aiColCommission))),
			parseDollar(field(record, optionalColumn(cols, aiColFees))),
			*amount))
	}
	if cols == nil {
		return nil, minDate, maxDate, errors.New("this doesn't look like an Ally Invest activity export - " +
			"no DATE, ACTIVITY, QTY, SYM, DESCRIPTION, PRICE, COMMISSION, FEES, AMOUNT header row found")
	}

	// Already newest first; a stable sort keeps a day's rows in file order and
	// only matters if a file was assembled out of order.
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].txn.Date.After(rows[j].txn.Date) })
	return rows, minDate, maxDate, nil
}

// allyInvestRow turns one activity line into a parsedRow.
//
// Signs follow the Fidelity import, which the lot ledger is built on: a buy is
// positive shares and negative cash, a sale the reverse. They're set from the
// action rather than trusted from the file, so an export that lists every
// amount as positive still lands the right way round.
func allyInvestRow(accountID uuid.UUID, date time.Time, activity, symbol, description string,
	quantity, price, commission, fees, amount float64) parsedRow {
	action, effect, direction := mapAllyActivity(activity)
	_, income := incomeCategory(action)
	trade := effect != ""

	txn := models.Transaction{
		AccountID:  accountID,
		Symbol:     symbol,
		Action:     action,
		Effect:     effect,
		Direction:  direction,
		Date:       date,
		Amount:     amount,
		Commission: commission,
		Fees:       fees,
	}

	// Only a security - something traded or paying income - gets an asset
	// type. A cash movement names a symbol at times (a litigation payout's
	// CUSIP), but there's no position behind it to classify.
	if symbol != "" && description != "" && (trade || income) {
		t := allyInvestAssetType(description)
		txn.AssetType = &t
		txn.AssetDescription = &description
	}

	if trade {
		q := abs(quantity)
		if action == actionSell {
			q = -q
			txn.Amount = abs(amount)
		} else {
			txn.Amount = -abs(amount)
		}
		txn.Quantity = &q
		// The export's price is per share. If it's missing, the trade's own
		// figures give it: cash moved net of costs, per share.
		p := price
		if p == 0 && q != 0 {
			p = (abs(amount) + signedCosts(action, commission, fees)) / abs(q)
		}
		txn.Price = &p
	}

	return parsedRow{txn: txn, rawAction: activity}
}

// signedCosts is what to add back to a trade's net cash to reach its gross
// value: a sale's proceeds were reduced by its costs, a buy's outlay increased.
func signedCosts(action string, commission, fees float64) float64 {
	if action == actionSell {
		return commission + fees
	}
	return -(commission + fees)
}

func abs(v float64) float64 {
	if v < 0 {
		return -v
	}
	return v
}

// allyInvestTransactionsHandler imports an Ally Invest activity export.
type allyInvestTransactionsHandler struct{}

func (h *allyInvestTransactionsHandler) Process(db *gorm.DB, file io.Reader, opts Options) (*Result, error) {
	if opts.AccountID == uuid.Nil {
		return nil, fmt.Errorf("account_id is required for transaction uploads")
	}
	var account models.Account
	if err := db.First(&account, "id = ?", opts.AccountID).Error; err != nil {
		return nil, fmt.Errorf("account %s not found", opts.AccountID)
	}

	result := &Result{}
	rows, minDate, maxDate, err := parseAllyInvestFile(file, opts.AccountID, result)
	if err != nil {
		return nil, err
	}
	return importTradeRows(db, opts, rows, minDate, maxDate, map[time.Time]float64{}, result)
}
