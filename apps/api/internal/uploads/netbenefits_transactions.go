package uploads

import (
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/eriksalino/wealthogic/api/internal/tax"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// NetBenefits is Fidelity's site for workplace plans (401k, 403b). Its
// transaction history is a different export from a brokerage account's: five
// columns, funds named rather than ticked, and every row a change in one
// fund's share count:
//
//	Date,Investment,Transaction Type,Shares/Unit,Amount ($)
//	12/01/2026,FID 500 INDEX,Contributions,7.424,1913
//	11/10/2026,FID US BOND IDX,RECORDKEEPING FEE,"-0.525","-5.32"
//
// Shares are signed by what happened to the position, and so is the amount:
// both are negative when shares leave the fund. There is no cash in a plan
// account - money arrives as shares, and a fee or an exchange is paid in them -
// so the sign of the shares is all the import needs to know whether a row
// opens a lot or closes one, whatever the plan calls the row.
//
// Two kinds of row carry no shares and are skipped: "Transfer" rows (always
// 0/0, the payroll bookkeeping beside a contribution) and "Realized Gain/Loss"
// rows, the plan's own figure for the sale beside it. The lot ledger realizes
// its own gains from the sale itself.

var netBenefitsHeaderMarkers = []string{"investment", "transaction type", "shares/unit"}

const (
	nbColDate       = "date"
	nbColInvestment = "investment"
	nbColType       = "transaction type"
	nbColShares     = "shares/unit"
	nbColAmount     = "amount"
)

// nbKind is what a row does to the account.
type nbKind int

const (
	// nbBuy adds shares: a contribution, an exchange in, a loan repayment.
	nbBuy nbKind = iota + 1
	// nbSell removes shares: a fee, an exchange out, a withdrawal.
	nbSell
	// nbIncome is a dividend (or interest) paid in new shares of the fund: a
	// distribution, plus the purchase it made.
	nbIncome
)

type nbRow struct {
	date       time.Time
	investment string
	rawType    string
	kind       nbKind
	// shares and amount are unsigned; kind carries the direction.
	shares float64
	amount float64
	// category is the distribution's category, for an income row.
	category string
}

// classifyNetBenefits decides what a row does from its type and the sign of
// its shares. ok is false for a row that moves no shares.
func classifyNetBenefits(rawType string, shares float64) (kind nbKind, category string, ok bool) {
	if shares == 0 {
		return 0, "", false
	}
	if shares < 0 {
		return nbSell, "", true
	}
	upper := strings.ToUpper(rawType)
	switch {
	case strings.Contains(upper, "DIVIDEND"):
		return nbIncome, models.IncomeTypeDividend, true
	case strings.Contains(upper, "INTEREST"):
		return nbIncome, models.IncomeTypeInterest, true
	}
	return nbBuy, "", true
}

// parseNetBenefitsFile reads a NetBenefits history into rows, oldest first. A
// day's rows keep the reverse of the file's order, which lists newest first.
// skipped counts every line that isn't a share-moving row, header and
// disclaimer included.
func parseNetBenefitsFile(r io.Reader) (rows []nbRow, skipped int, err error) {
	reader := csv.NewReader(r)
	reader.FieldsPerRecord = -1

	var cols columnIndex
	for {
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, 0, fmt.Errorf("failed to parse csv: %w", err)
		}

		if cols == nil {
			switch {
			case matchesHeader(record, netBenefitsHeaderMarkers):
				cols = indexColumns(record)
				for _, name := range []string{nbColDate, nbColInvestment, nbColType, nbColShares, nbColAmount} {
					if _, ok := cols[name]; !ok {
						return nil, 0, fmt.Errorf("this NetBenefits export is missing the %s column", name)
					}
				}
			case matchesHeader(record, transactionsHeaderMarkers):
				return nil, 0, errors.New("this is a Fidelity brokerage history, not a NetBenefits one - " +
					"upload it with Fidelity as the institution")
			case matchesHeader(record, holdingsHeaderMarkers):
				return nil, 0, wrongFileError("transactions")
			default:
				skipped++
			}
			continue
		}

		date, err := time.Parse(fidelityDateLayout, field(record, cols[nbColDate]))
		investment := field(record, cols[nbColInvestment])
		if err != nil || investment == "" {
			// The trailing disclaimer.
			skipped++
			continue
		}
		rawType := field(record, cols[nbColType])
		shares := parseDollar(field(record, cols[nbColShares]))
		kind, category, ok := classifyNetBenefits(rawType, shares)
		if !ok {
			skipped++
			continue
		}
		amount := parseDollar(field(record, cols[nbColAmount]))
		if shares < 0 {
			shares = -shares
		}
		if amount < 0 {
			amount = -amount
		}
		rows = append(rows, nbRow{
			date: date, investment: investment, rawType: rawType,
			kind: kind, shares: shares, amount: amount, category: category,
		})
	}
	if cols == nil {
		return nil, 0, errors.New("this doesn't look like a NetBenefits transactions export - " +
			"no Date, Investment, Transaction Type, Shares/Unit header row found")
	}

	slices.Reverse(rows)
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].date.Before(rows[j].date) })
	return rows, skipped, nil
}

// trade is the lot-ledger transaction a share-moving row makes. Signs follow
// the brokerage import: a buy is positive shares paid for with negative cash,
// a sale the reverse. The price is what the shares actually cost, since the
// export has no price column.
func (r nbRow) trade(accountID uuid.UUID, holding *models.Holding) models.Transaction {
	quantity, amount := r.shares, -r.amount
	action, effect := actionBuy, effectOpen
	if r.kind == nbSell {
		quantity, amount = -r.shares, r.amount
		action, effect = actionSell, effectClose
	}
	price := r.amount / r.shares
	assetType := holding.AssetType
	description := holding.Description
	return models.Transaction{
		AccountID:        accountID,
		AssetType:        &assetType,
		Symbol:           holding.Symbol,
		AssetDescription: &description,
		Action:           action,
		Effect:           effect,
		Direction:        directionLong,
		Date:             r.date,
		Quantity:         &quantity,
		Price:            &price,
		Amount:           amount,
		HoldingID:        &holding.ID,
	}
}

// netBenefitsTransactionsHandler imports a NetBenefits history. Every
// share-moving row becomes a buy or a sale of the fund, so each fund's lots
// add up to the shares the plan reports; a dividend also records the income it
// paid, linked to the purchase it made.
//
// Rows a file shares with an earlier import are skipped, as in the brokerage
// import, so a full-history export can follow a year-to-date one.
type netBenefitsTransactionsHandler struct{}

func (h *netBenefitsTransactionsHandler) Process(db *gorm.DB, file io.Reader, opts Options) (*Result, error) {
	if opts.AccountID == uuid.Nil {
		return nil, fmt.Errorf("account_id is required for transaction uploads")
	}
	var account models.Account
	if err := db.First(&account, "id = ?", opts.AccountID).Error; err != nil {
		return nil, fmt.Errorf("account %s not found", opts.AccountID)
	}

	rows, skipped, err := parseNetBenefitsFile(file)
	if err != nil {
		return nil, err
	}
	result := &Result{Skipped: skipped}

	var startDate, endDate *time.Time
	if len(rows) > 0 {
		startDate, endDate = &rows[0].date, &rows[len(rows)-1].date
	}

	err = db.Transaction(func(tx *gorm.DB) error {
		upload, err := recordUpload(tx, FileTypeTransactions, opts, startDate, endDate)
		if err != nil {
			return err
		}
		applier, err := tax.NewApplier(tx)
		if err != nil {
			return fmt.Errorf("failed to load tax rules: %w", err)
		}
		existing, err := loadExistingRows(tx, opts.AccountID, startDate, endDate)
		if err != nil {
			return fmt.Errorf("failed to load existing rows: %w", err)
		}

		funds := map[string]*models.Holding{}
		affected := map[uuid.UUID]bool{}
		for _, r := range rows {
			holding, err := planFundHolding(tx, funds, r.investment)
			if err != nil {
				return err
			}
			txn := r.trade(opts.AccountID, holding)

			var dist *models.Distribution
			if r.kind == nbIncome {
				dist = &models.Distribution{
					Category:    r.category,
					AccountID:   opts.AccountID,
					HoldingID:   &holding.ID,
					Symbol:      holding.Symbol,
					AssetType:   txn.AssetType,
					PaymentDate: r.date,
					Amount:      r.amount,
				}
				if existing.claim(distSignature(dist.PaymentDate, dist.Category, dist.Symbol, dist.Amount)) {
					dist = nil
				}
			}
			newTrade := !existing.claim(txnSignature(txn.Date, txn.Action, txn.Effect, txn.Direction, txn.Symbol, txn.Quantity, txn.Amount))
			if !newTrade && dist == nil {
				result.Duplicates++
				continue
			}

			uploadTxn := models.UploadTransaction{
				AssetType:        txn.AssetType,
				Symbol:           txn.Symbol,
				AssetDescription: txn.AssetDescription,
				Action:           r.rawType,
				Date:             r.date,
				Quantity:         txn.Quantity,
				Price:            txn.Price,
				Amount:           txn.Amount,
				UploadID:         upload.ID,
			}
			if newTrade {
				if err := tx.Create(&txn).Error; err != nil {
					return fmt.Errorf("failed to create transaction for %s on %s: %w", r.investment, r.date.Format(fidelityDateLayout), err)
				}
				affected[holding.ID] = true
				uploadTxn.TransactionID = &txn.ID
			}
			if dist != nil {
				if newTrade {
					dist.TransactionID = &txn.ID
				}
				if err := tx.Create(dist).Error; err != nil {
					return fmt.Errorf("failed to create distribution for %s on %s: %w", r.investment, r.date.Format(fidelityDateLayout), err)
				}
				if err := portfolio.RealizeDistribution(tx, dist, applier); err != nil {
					return fmt.Errorf("failed to realize distribution for %s: %w", r.investment, err)
				}
				uploadTxn.DistributionID = &dist.ID
				uploadTxn.Amount = dist.Amount
			}
			if err := tx.Create(&uploadTxn).Error; err != nil {
				return fmt.Errorf("failed to create upload transaction for %s on %s: %w", r.investment, r.date.Format(fidelityDateLayout), err)
			}
			result.Created++
		}

		for holdingID := range affected {
			if err := portfolio.RebuildHolding(tx, holdingID, false); err != nil {
				return fmt.Errorf("failed to rebuild holding %s: %w", holdingID, err)
			}
		}
		if err := tx.Exec(`
			UPDATE upload_transactions ut SET realized_gains = t.realized_gains
			FROM transactions t
			WHERE ut.transaction_id = t.id AND ut.upload_id = ?`, upload.ID).Error; err != nil {
			return fmt.Errorf("failed to record realized gains: %w", err)
		}
		return portfolio.RecalcAccountBalance(tx, opts.AccountID)
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// planFundHolding finds the holding for a fund the export names. A positions
// import may already have created it under its ticker, with the name as its
// description; otherwise it's created with the name standing in for the
// ticker, which the positions import replaces once it sees the fund (see
// adoptPlanFund). A fund sold off before the positions file was downloaded
// never appears there, and keeps its name.
func planFundHolding(tx *gorm.DB, cache map[string]*models.Holding, name string) (*models.Holding, error) {
	key := strings.ToUpper(strings.TrimSpace(name))
	if h, ok := cache[key]; ok {
		return h, nil
	}
	var holding models.Holding
	err := tx.Where("UPPER(description) = ?", key).Order("created_at").First(&holding).Error
	switch {
	case errors.Is(err, gorm.ErrRecordNotFound):
		holding = models.Holding{
			AssetType:          models.AssetTypeMutualFund,
			Symbol:             key,
			Description:        strings.TrimSpace(name),
			ContractMultiplier: 1,
		}
		if err := tx.Create(&holding).Error; err != nil {
			return nil, fmt.Errorf("failed to create holding %s: %w", name, err)
		}
	case err != nil:
		return nil, fmt.Errorf("failed to look up holding %s: %w", name, err)
	}
	cache[key] = &holding
	return &holding, nil
}

// adoptPlanFund finds a holding a NetBenefits transactions import created under
// a fund's name, and moves it and everything recorded against it to the ticker
// a positions file gives the fund. It returns false when there is none.
func adoptPlanFund(db *gorm.DB, symbol, description string) (*models.Holding, bool, error) {
	key := strings.ToUpper(strings.TrimSpace(description))
	var holding models.Holding
	err := db.Where("symbol = ? AND UPPER(description) = ?", key, key).First(&holding).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("failed to look up holding %s: %w", description, err)
	}

	err = db.Transaction(func(tx *gorm.DB) error {
		for _, stmt := range []string{
			`UPDATE transactions SET symbol = @symbol WHERE holding_id = @id`,
			`UPDATE distributions SET symbol = @symbol WHERE holding_id = @id`,
			`UPDATE realized_events SET symbol = @symbol WHERE holding_id = @id`,
			`UPDATE upload_transactions SET symbol = @symbol
			 WHERE transaction_id IN (SELECT id FROM transactions WHERE holding_id = @id)
			    OR distribution_id IN (SELECT id FROM distributions WHERE holding_id = @id)`,
			`UPDATE holdings SET symbol = @symbol WHERE id = @id`,
		} {
			if err := tx.Exec(stmt, map[string]any{"symbol": symbol, "id": holding.ID}).Error; err != nil {
				return fmt.Errorf("failed to move %s to %s: %w", description, symbol, err)
			}
		}
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	holding.Symbol = symbol
	return &holding, true, nil
}
