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
	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/eriksalino/wealthogic/api/internal/tax"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// An Ally savings export lists the account's activity - "Date, Time, Amount,
// Type, Description" - with no running balance. The app tracks the portfolio,
// not cash flow, so the rows themselves aren't kept: interest is recorded as
// income (it's taxable), and everything else only moves the balance.
//
// The balance history is rebuilt forward from a known balance: the last one on
// file before the export starts, or - on an account's first import - the
// balance the account already has, which is taken to be what it held the day
// before the file's first row.

const (
	allyHeaderDate        = "date"
	allyHeaderAmount      = "amount"
	allyHeaderType        = "type"
	allyHeaderDescription = "description"

	allyDateLayout = "2006-01-02"

	// allySavingsSymbol identifies the holding an Ally savings balance sits
	// in. Not a ticker, so no security's trade or dividend can match it.
	allySavingsSymbol      = "$ALLY-SAVINGS"
	allySavingsDescription = "Ally Savings"
)

var allyHeaderMarkers = []string{"date", "amount", "type", "description"}

// allyRow is one line of activity.
type allyRow struct {
	date     time.Time
	amount   float64
	interest bool
	raw      string // the description, for the import record
}

// parseAllyFile reads an Ally export into rows, oldest first, counting lines
// it couldn't use.
func parseAllyFile(r io.Reader) ([]allyRow, int, error) {
	reader := csv.NewReader(r)
	reader.FieldsPerRecord = -1
	reader.TrimLeadingSpace = true

	var cols columnIndex
	var rows []allyRow
	skipped := 0
	for {
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, 0, fmt.Errorf("failed to parse csv: %w", err)
		}
		if cols == nil {
			if matchesHeader(record, allyInvestHeaderMarkers) {
				return nil, 0, errors.New("this is an Ally Invest (brokerage) export, not an Ally Bank one - " +
					"upload it with Ally Invest as the institution")
			}
			if !matchesHeader(record, allyHeaderMarkers) {
				skipped++
				continue
			}
			cols = indexColumns(record)
			continue
		}

		date, err := time.Parse(allyDateLayout, field(record, cols[allyHeaderDate]))
		amount := parseDollarPtr(field(record, cols[allyHeaderAmount]))
		if err != nil || amount == nil {
			skipped++
			continue
		}
		description := field(record, cols[allyHeaderDescription])
		rows = append(rows, allyRow{
			date:   date,
			amount: *amount,
			interest: strings.EqualFold(field(record, cols[allyHeaderType]), "Deposit") &&
				strings.Contains(strings.ToLower(description), "interest"),
			raw: description,
		})
	}
	if cols == nil {
		return nil, 0, fmt.Errorf("this doesn't look like an Ally export - no Date, Time, Amount, Type, Description header found")
	}
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].date.Before(rows[j].date) })
	return rows, skipped, nil
}

// dayBalance is the balance at the end of one day.
type dayBalance struct {
	date    time.Time
	balance float64
}

// runningBalances applies rows (oldest first) to an opening balance and returns
// the closing balance of each day that had activity. A savings balance can't
// go below zero, so one that would means the opening balance is wrong.
func runningBalances(opening float64, rows []allyRow) ([]dayBalance, error) {
	var days []dayBalance
	balance := opening
	for i, row := range rows {
		balance += row.amount
		if i+1 < len(rows) && rows[i+1].date.Equal(row.date) {
			continue
		}
		if balance < -0.005 {
			return nil, fmt.Errorf("the balance would be %s on %s - check that the account's starting balance of %s is right",
				fmtMoney(balance), row.date.Format(allyDateLayout), fmtMoney(opening))
		}
		days = append(days, dayBalance{date: row.date, balance: balance})
	}
	return days, nil
}

func fmtMoney(v float64) string {
	if v < 0 {
		return fmt.Sprintf("-$%.2f", -v)
	}
	return fmt.Sprintf("$%.2f", v)
}

type allySavingsHandler struct{}

// Process imports an Ally savings export. Result.Created counts new interest
// payments, Duplicates the ones already on file, and Updated the days of
// balance history written.
func (h *allySavingsHandler) Process(db *gorm.DB, file io.Reader, opts Options) (*Result, error) {
	if opts.AccountID == uuid.Nil {
		return nil, fmt.Errorf("account_id is required for transaction uploads")
	}
	var account models.Account
	if err := db.First(&account, "id = ?", opts.AccountID).Error; err != nil {
		return nil, fmt.Errorf("account %s not found", opts.AccountID)
	}

	rows, skipped, err := parseAllyFile(file)
	if err != nil {
		return nil, err
	}
	result := &Result{Skipped: skipped}
	if len(rows) == 0 {
		return result, nil
	}
	start, end := rows[0].date, rows[len(rows)-1].date

	err = db.Transaction(func(tx *gorm.DB) error {
		upload, err := recordUpload(tx, FileTypeTransactions, opts, &start, &end)
		if err != nil {
			return err
		}

		holding, err := savingsHolding(tx, account)
		if err != nil {
			return err
		}

		// The balance the file's activity starts from.
		dayBefore := start.AddDate(0, 0, -1)
		var prior models.HoldingBalance
		err = tx.Where("account_id = ? AND holding_id = ? AND date <= ?", account.ID, holding.ID, dayBefore).
			Order("date DESC").First(&prior).Error
		var opening float64
		history := []models.HoldingBalance{}
		switch {
		case err == nil:
			opening = prior.Value
		case errors.Is(err, gorm.ErrRecordNotFound):
			var later int64
			if err := tx.Model(&models.HoldingBalance{}).
				Where("account_id = ? AND holding_id = ?", account.ID, holding.ID).Count(&later).Error; err != nil {
				return err
			}
			if later > 0 {
				return fmt.Errorf("this file starts on %s, before the balance history already on file - "+
					"upload this account's files oldest first", start.Format(allyDateLayout))
			}
			// First import: the account's balance is where the file starts.
			opening = account.Balance
			history = append(history, models.HoldingBalance{AccountID: account.ID, HoldingID: holding.ID, Date: dayBefore, Value: opening})
		default:
			return err
		}

		days, err := runningBalances(opening, rows)
		if err != nil {
			return err
		}
		for _, d := range days {
			history = append(history, models.HoldingBalance{AccountID: account.ID, HoldingID: holding.ID, Date: d.date, Value: d.balance})
		}
		if err := portfolio.RecordHoldingBalances(tx, history); err != nil {
			return fmt.Errorf("failed to record balances: %w", err)
		}
		result.Updated = len(history)

		if err := recordInterest(tx, account.ID, holding, rows, upload.ID, &start, &end, result); err != nil {
			return err
		}

		if err := portfolio.RecalcBalanceHolding(tx, holding.ID); err != nil {
			return err
		}
		return portfolio.RecalcAccountBalance(tx, account.ID)
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// savingsHolding is the holding the account's savings balance sits in: the
// account's cash holding if it has one, or else the Ally Savings holding, which
// becomes it.
func savingsHolding(tx *gorm.DB, account models.Account) (*models.Holding, error) {
	var holding models.Holding
	if account.CashHoldingID != nil {
		if err := tx.First(&holding, "id = ?", *account.CashHoldingID).Error; err != nil {
			return nil, err
		}
		return &holding, nil
	}
	err := tx.Where("symbol = ?", allySavingsSymbol).First(&holding).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		holding = models.Holding{
			AssetType:          models.AssetTypeSavings,
			Symbol:             allySavingsSymbol,
			Description:        allySavingsDescription,
			ContractMultiplier: 1,
		}
		err = tx.Create(&holding).Error
	}
	if err != nil {
		return nil, err
	}
	if err := portfolio.SetCashHolding(tx, account.ID, holding.ID); err != nil {
		return nil, err
	}
	return &holding, nil
}

// recordInterest records each interest payment not already on file as income,
// with its tax treatment, exactly as a Fidelity dividend is.
func recordInterest(tx *gorm.DB, accountID uuid.UUID, holding *models.Holding, rows []allyRow, uploadID uuid.UUID,
	start, end *time.Time, result *Result) error {
	existing, err := loadExistingRows(tx, accountID, start, end)
	if err != nil {
		return fmt.Errorf("failed to load existing rows: %w", err)
	}
	applier, err := tax.NewApplier(tx)
	if err != nil {
		return fmt.Errorf("failed to load tax rules: %w", err)
	}
	assetType := models.AssetTypeSavings

	for _, row := range rows {
		if !row.interest {
			continue
		}
		if existing.claim(distSignature(row.date, "interest", holding.Symbol, row.amount)) {
			result.Duplicates++
			continue
		}
		dist := models.Distribution{
			Category:    "interest",
			AccountID:   accountID,
			HoldingID:   &holding.ID,
			Symbol:      holding.Symbol,
			AssetType:   &assetType,
			PaymentDate: row.date,
			Amount:      row.amount,
		}
		if err := tx.Create(&dist).Error; err != nil {
			return fmt.Errorf("failed to record interest on %s: %w", row.date.Format(allyDateLayout), err)
		}
		if err := portfolio.RealizeDistribution(tx, &dist, applier); err != nil {
			return fmt.Errorf("failed to realize interest on %s: %w", row.date.Format(allyDateLayout), err)
		}
		if err := tx.Create(&models.UploadTransaction{
			AssetType:      &assetType,
			Symbol:         holding.Symbol,
			Action:         row.raw,
			Date:           row.date,
			Amount:         row.amount,
			DistributionID: &dist.ID,
			UploadID:       uploadID,
		}).Error; err != nil {
			return fmt.Errorf("failed to record import row: %w", err)
		}
		result.Created++
	}
	return nil
}
