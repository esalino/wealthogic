package uploads

import (
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/eriksalino/wealthogic/api/internal/tax"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// Column names in a Fidelity "Accounts_History" (transactions) export, as
// normalizeColumn renders them. The export's shape varies by account - a
// brokerage history carries currency and exchange-rate columns that a
// retirement account's history omits, shifting every column after Type - so
// these are looked up in the header rather than assumed to sit at fixed
// positions.
const (
	txnHeaderRunDate        = "run date"
	txnHeaderAction         = "action"
	txnHeaderSymbol         = "symbol"
	txnHeaderDescription    = "description"
	txnHeaderPrice          = "price"
	txnHeaderQuantity       = "quantity"
	txnHeaderCommission     = "commission"
	txnHeaderFees           = "fees"
	txnHeaderAmount         = "amount"
	txnHeaderSettlementDate = "settlement date"
	txnHeaderCashBalance    = "cash balance"
)

// txnColumns is where one export keeps each column an import reads. An
// optional column that the file doesn't carry is -1.
type txnColumns struct {
	runDate        int
	action         int
	symbol         int
	description    int
	price          int
	quantity       int
	commission     int
	fees           int
	amount         int
	settlementDate int
	cashBalance    int

	// lastRequired is the rightmost column a row must reach to be a
	// transaction at all, which is how the export's trailing disclaimer - real
	// CSV rows, just far too short - is told apart from data.
	lastRequired int
}

// resolveTxnColumns locates each column the import reads in a header row.
//
// The identifying columns are required: without a date, an action, a quantity
// or an amount there is no transaction in the row. Price, commission, fees and
// settlement date are optional, because a dividend or an expiration genuinely
// has none, and because an export that drops a column should still import.
func resolveTxnColumns(record []string) (*txnColumns, error) {
	cols := indexColumns(record)

	required := []string{
		txnHeaderRunDate, txnHeaderAction, txnHeaderSymbol,
		txnHeaderDescription, txnHeaderQuantity, txnHeaderAmount,
	}
	var missing []string
	for _, name := range required {
		if _, ok := cols[name]; !ok {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf(
			"this transactions export is missing the %s column(s) - it may be a "+
				"format this import doesn't handle yet",
			strings.Join(missing, ", "))
	}

	c := &txnColumns{
		runDate:        cols[txnHeaderRunDate],
		action:         cols[txnHeaderAction],
		symbol:         cols[txnHeaderSymbol],
		description:    cols[txnHeaderDescription],
		quantity:       cols[txnHeaderQuantity],
		amount:         cols[txnHeaderAmount],
		price:          optionalColumn(cols, txnHeaderPrice),
		commission:     optionalColumn(cols, txnHeaderCommission),
		fees:           optionalColumn(cols, txnHeaderFees),
		settlementDate: optionalColumn(cols, txnHeaderSettlementDate),
		cashBalance:    optionalColumn(cols, txnHeaderCashBalance),
	}
	for _, i := range []int{c.runDate, c.action, c.symbol, c.description, c.quantity, c.amount} {
		if i > c.lastRequired {
			c.lastRequired = i
		}
	}
	return c, nil
}

const fidelityDateLayout = "01/02/2006"

// The app's normalized action vocabulary. Only buys and sells are mapped for
// now; any other raw action passes through unchanged.
const (
	actionBuy      = "Buy"
	actionSell     = "Sell"
	actionDividend = "Dividend"
	actionInterest = "Interest"
	actionExpired  = "Expired"
)

// incomeCategory says whether a mapped action is income, and if so which
// distribution category it's recorded under. Income goes to the distribution
// ledger, not transactions.
func incomeCategory(action string) (string, bool) {
	switch action {
	case actionDividend:
		return models.IncomeTypeDividend, true
	case actionInterest:
		return models.IncomeTypeInterest, true
	}
	return "", false
}

// Lot effects and directions, mirroring models.Transaction.
const (
	effectOpen     = "open"
	effectClose    = "close"
	directionLong  = "long"
	directionShort = "short"
)

// These match assetTypeFor's classification for treasury bills/notes and ETFs,
// both of which form tax lots like plain stocks.
const (
	treasuryAssetType = "Treasury"
	etfAssetType      = "ETF"
	optionAssetType   = "Option"
)

// mapAction normalizes a raw Fidelity action into the app's action vocabulary,
// and says what it does to the lot ledger.
//
// The lot effect can't be read off the action alone once options are involved:
// writing an option OPENS a position by selling it, and buying it back CLOSES
// one. Fidelity spells this out ("YOU SOLD OPENING TRANSACTION"), so the effect
// comes from the OPENING/CLOSING marker and the direction from which side of the
// trade opened the position. A stock buy is an open/long and a stock sell a
// close/long - the ordinary case of the same rule.
//
// quantity disambiguates an expiration, which names no side. Fidelity records it
// as the offsetting trade that removes the position, signed like any close: a
// long position (+2) is closed by -2, a written one (-2) by +2. So a negative
// quantity closes a long and a positive one closes a short.
// Anything not mapped yet passes through raw with no lot effect.
func mapAction(rawAction string, quantity *float64) (action, effect, direction string) {
	upper := strings.ToUpper(rawAction)
	opening := strings.Contains(upper, "OPENING TRANSACTION")
	closing := strings.Contains(upper, "CLOSING TRANSACTION")

	switch {
	case strings.HasPrefix(upper, "EXPIRED"):
		// Expiring closes the position at zero. A long contract expires
		// worthless (full loss of premium); a written one expires to the
		// writer's benefit (the whole premium is gain).
		dir := directionLong
		if quantity != nil && *quantity > 0 {
			dir = directionShort
		}
		return actionExpired, effectClose, dir

	case strings.HasPrefix(upper, "YOU BOUGHT"):
		switch {
		case closing:
			// Buying to close is covering a written option.
			return actionBuy, effectClose, directionShort
		case opening:
			return actionBuy, effectOpen, directionLong
		}
		return actionBuy, effectOpen, directionLong

	case strings.HasPrefix(upper, "YOU SOLD"), strings.HasPrefix(upper, "REDEMPTION PAYOUT"):
		if opening {
			// Selling to open is writing an option: premium received now, the
			// cost of closing it comes later, or never.
			return actionSell, effectOpen, directionShort
		}
		// A plain sale, a sell-to-close, and a treasury redemption all dispose
		// of a long position.
		return actionSell, effectClose, directionLong

	case strings.HasPrefix(upper, "DIVIDEND"):
		// A cash dividend received. Reinvestments ("REINVESTMENT ...") aren't
		// mapped yet - they also open a lot, so they stay pass-through for now.
		return actionDividend, "", ""
	}
	return rawAction, "", ""
}

// isLotForming reports whether an asset type is tracked as tax lots. Stocks,
// ETFs, mutual funds, treasuries, and options are - they all realize capital
// gains when disposed of. Cash isn't.
func isLotForming(assetType *string) bool {
	return assetType != nil &&
		(*assetType == defaultAssetType || *assetType == etfAssetType ||
			*assetType == models.AssetTypeMutualFund ||
			*assetType == treasuryAssetType || *assetType == optionAssetType)
}

// parsedRow pairs a parsed Transaction (with its mapped action) with the raw
// action from the file, which the UploadTransaction preserves.
type parsedRow struct {
	txn       models.Transaction
	rawAction string
}

// fidelityTransactionsHandler parses a Fidelity account history CSV. For each
// row it creates a Transaction (with a mapped action) plus, as a record of the
// import, an UploadTransaction (with the raw action) linked back to it; all of
// them tie to an Upload row logging the file. An opening trade also opens a tax lot.
//
// Fidelity lists rows newest-first, so rows are buffered and inserted in reverse
// to keep insertion (and thus PK) order chronological.
// Positions aren't deduped yet - re-uploading the same file duplicates rows.
type fidelityTransactionsHandler struct{}

func (h *fidelityTransactionsHandler) Process(db *gorm.DB, file io.Reader, opts Options) (*Result, error) {
	if opts.AccountID == uuid.Nil {
		return nil, fmt.Errorf("account_id is required for transaction uploads")
	}

	var account models.Account
	if err := db.First(&account, "id = ?", opts.AccountID).Error; err != nil {
		return nil, fmt.Errorf("account %s not found", opts.AccountID)
	}

	reader := csv.NewReader(file)
	// The export has leading blank lines and a trailing disclaimer/footer with
	// varying column counts, so don't enforce a fixed number of fields.
	reader.FieldsPerRecord = -1

	result := &Result{}
	var rows []parsedRow
	var minDate, maxDate time.Time
	// Each day's closing cash, for the account's cash holding. Fidelity lists
	// rows newest-first, so the first balance seen for a date is that day's
	// last. Its "Cash Balance" is the core money market net of pending
	// activity - the account's cash, whatever fund it sweeps into.
	dailyCash := map[time.Time]float64{}
	// A positions export parses as transactions without error, so require this
	// file's own header before trusting a single row of it. The header is also
	// what says where each column is.
	var sawHeader bool
	var cols *txnColumns
	for {
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("failed to parse csv: %w", err)
		}

		if !sawHeader {
			if matchesHeader(record, netBenefitsHeaderMarkers) {
				return nil, errors.New("this is a NetBenefits (workplace plan) history, not a brokerage one - " +
					"upload it with Fidelity NetBenefits as the institution")
			}
			if !matchesHeader(record, transactionsHeaderMarkers) {
				result.Skipped++
				continue
			}
			cols, err = resolveTxnColumns(record)
			if err != nil {
				return nil, err
			}
			sawHeader = true
			continue
		}

		if len(record) <= cols.lastRequired {
			result.Skipped++
			continue
		}

		runDate := field(record, cols.runDate)
		rawAction := field(record, cols.action)
		if runDate == "" || runDate == "Run Date" || rawAction == "" {
			result.Skipped++
			continue
		}

		date, err := time.Parse(fidelityDateLayout, runDate)
		if err != nil {
			result.Skipped++
			continue
		}

		if minDate.IsZero() || date.Before(minDate) {
			minDate = date
		}
		if maxDate.IsZero() || date.After(maxDate) {
			maxDate = date
		}
		// A row still processing carries no balance; the next one that does
		// is the latest settled figure.
		if bal := parseDollarPtr(field(record, cols.cashBalance)); bal != nil {
			if _, seen := dailyCash[date]; !seen {
				dailyCash[date] = *bal
			}
		}

		symbol := strings.TrimSuffix(field(record, cols.symbol), "**")
		description := field(record, cols.description)

		// Cash movements (transfers, EFTs) have no underlying security, so
		// there's no description to derive an asset type from - leave both
		// unset rather than guessing.
		var assetType, assetDescription *string
		if symbol != "" && description != "" && description != "No Description" {
			t := assetTypeFor(description)
			assetType = &t
			assetDescription = &description
		}

		quantity := parseDollarPtr(field(record, cols.quantity))
		price := parseDollarPtr(field(record, cols.price))
		amount := parseDollar(field(record, cols.amount))

		// Treasuries quote price per $100 of face value while quantity is the
		// face value, so the raw price is off by scale. Derive the effective
		// per-unit price from the actual amount instead - exact, and treasuries
		// carry no commission/fees.
		if assetType != nil && *assetType == treasuryAssetType && quantity != nil && *quantity != 0 && amount != 0 {
			perUnit := amount / *quantity
			if perUnit < 0 {
				perUnit = -perUnit
			}
			price = &perUnit
		}

		action, effect, direction := mapAction(rawAction, quantity)

		rows = append(rows, parsedRow{
			rawAction: rawAction,
			txn: models.Transaction{
				AccountID:        opts.AccountID,
				AssetType:        assetType,
				Symbol:           symbol,
				AssetDescription: assetDescription,
				Action:           action,
				Effect:           effect,
				Direction:        direction,
				Date:             date,
				Quantity:         quantity,
				Price:            price,
				Amount:           amount,
				Commission:       parseDollar(field(record, cols.commission)),
				Fees:             parseDollar(field(record, cols.fees)),
				SettlementDate:   parseDatePtr(field(record, cols.settlementDate)),
			},
		})
	}

	if !sawHeader {
		return nil, wrongFileError("transactions")
	}

	return importTradeRows(db, opts, rows, minDate, maxDate, dailyCash, result)
}

// importTradeRows writes a brokerage history's parsed rows: income to the
// distribution ledger, everything else to transactions, with opening and
// closing trades replayed into tax lots. It is shared by every brokerage import
// that reads a file into parsedRows - whatever the broker's columns, the row a
// file produces means the same thing.
//
// rows are in the file's order, newest first; minDate and maxDate are the
// range they cover (zero if the file had none). dailyCash is each day's closing
// cash, for brokers whose export carries a running balance, and may be empty.
func importTradeRows(db *gorm.DB, opts Options, rows []parsedRow, minDate, maxDate time.Time,
	dailyCash map[time.Time]float64, result *Result) (*Result, error) {
	// Date range covered by the file (nil if nothing parsed).
	var startDate, endDate *time.Time
	if !minDate.IsZero() {
		startDate = &minDate
		endDate = &maxDate
	}

	// The whole batch is wrapped in a transaction so a bad row doesn't leave a
	// partially imported file.
	// Holdings this file brings into existence. Their reference data is fetched
	// after the import commits, so a slow provider can't hold a database
	// transaction open.
	var newHoldings []uuid.UUID

	err := db.Transaction(func(tx *gorm.DB) error {
		// Log the import itself; every row's UploadTransaction links to it.
		upload, err := recordUpload(tx, FileTypeTransactions, opts, startDate, endDate)
		if err != nil {
			return err
		}

		// Holdings that got new lots and need their aggregates recomputed.
		affected := map[uuid.UUID]bool{}

		// One applier for the whole file: every realized event in it is
		// evaluated against the same rules, so they're loaded once.
		applier, err := tax.NewApplier(tx)
		if err != nil {
			return fmt.Errorf("failed to load tax rules: %w", err)
		}

		// What the account already holds over this file's date range, so an
		// overlapping export adds only the rows that are actually new.
		existing, err := loadExistingRows(tx, opts.AccountID, startDate, endDate)
		if err != nil {
			return fmt.Errorf("failed to load existing rows: %w", err)
		}

		// Insert oldest first so the PK (UUIDv7) order is chronological.
		for i := len(rows) - 1; i >= 0; i-- {
			txn := &rows[i].txn

			// Already imported, from an earlier file covering the same dates.
			var sig signature
			category, income := incomeCategory(txn.Action)
			if income {
				sig = distSignature(txn.Date, category, txn.Symbol, txn.Amount)
			} else {
				sig = txnSignature(txn.Date, txn.Action, txn.Effect, txn.Direction, txn.Symbol, txn.Quantity, txn.Amount)
			}
			if existing.claim(sig) {
				result.Duplicates++
				continue
			}

			// Dividends (and later interest) are income, not trades - route them
			// to the distribution ledger and keep them out of transactions and
			// lot math entirely. Symbol/asset type may be unset (e.g. a dividend
			// row where the source left the symbol column blank); the row is
			// still income, so it belongs here regardless.
			if income {
				dist := models.Distribution{
					Category:    category,
					AccountID:   opts.AccountID,
					Symbol:      txn.Symbol,
					AssetType:   txn.AssetType,
					PaymentDate: txn.Date,
					Amount:      txn.Amount,
				}
				// Link to an existing holding if there is one; a dividend never
				// creates a holding on its own.
				var found models.Holding
				switch err := tx.Where("symbol = ?", txn.Symbol).First(&found).Error; {
				case err == nil:
					dist.HoldingID = &found.ID
				case !errors.Is(err, gorm.ErrRecordNotFound):
					return fmt.Errorf("failed to look up holding %s: %w", txn.Symbol, err)
				}
				if err := tx.Create(&dist).Error; err != nil {
					return fmt.Errorf("failed to create distribution for %s on %s: %w", txn.Symbol, txn.Date.Format(fidelityDateLayout), err)
				}
				// Derive the realized event and its tax treatments from the
				// payment just recorded, exactly as a hand-entered distribution
				// will - the import is just another way the source record arrives.
				if err := portfolio.RealizeDistribution(tx, &dist, applier); err != nil {
					return fmt.Errorf("failed to realize distribution for %s: %w", txn.Symbol, err)
				}
				result.Created++

				uploadTxn := models.UploadTransaction{
					AssetType:        txn.AssetType,
					Symbol:           txn.Symbol,
					AssetDescription: txn.AssetDescription,
					Action:           rows[i].rawAction,
					Date:             txn.Date,
					Amount:           txn.Amount,
					DistributionID:   &dist.ID,
					UploadID:         upload.ID,
				}
				if err := tx.Create(&uploadTxn).Error; err != nil {
					return fmt.Errorf("failed to create upload transaction for %s on %s: %w", txn.Symbol, txn.Date.Format(fidelityDateLayout), err)
				}
				continue
			}

			// An opening trade opens a tax lot; a closing trade depletes open
			// lots on the same side (FIFO/LIFO per the account) and realizes
			// gains. Non-lot actions do neither.
			//
			// A close needs no price: an expiration has none, and closing at
			// zero is exactly what expiring means.
			isOpen := txn.Effect == effectOpen && isLotForming(txn.AssetType) && txn.Quantity != nil && txn.Price != nil
			isClose := txn.Effect == effectClose && isLotForming(txn.AssetType) && txn.Quantity != nil

			var holding models.Holding
			if isOpen {
				// Transactions and holdings come from separate Fidelity
				// exports, so the holding may not exist yet. Link an existing
				// one, otherwise create a bare holding from what the
				// transaction knows - last price and current value stay zero
				// until a holdings import fills them in.
				err := tx.Where("symbol = ?", txn.Symbol).First(&holding).Error
				switch {
				case errors.Is(err, gorm.ErrRecordNotFound):
					holding = models.Holding{
						AssetType:          *txn.AssetType,
						Symbol:             txn.Symbol,
						Description:        *txn.AssetDescription,
						ContractMultiplier: 1,
					}
					applyOptionDetail(&holding)
					if err := tx.Create(&holding).Error; err != nil {
						return fmt.Errorf("failed to create holding %s: %w", txn.Symbol, err)
					}
					newHoldings = append(newHoldings, holding.ID)
				case err != nil:
					return fmt.Errorf("failed to look up holding %s: %w", txn.Symbol, err)
				}

				// A treasury has a quantity and a per-unit price like any other
				// position, so it can be valued - but only if it has a price at
				// all, and a holding created from a transaction has none until a
				// positions file covers it. Seed it from the trade.
				//
				// Only for treasuries, and only as a fallback: a trade price is a
				// historical fact, which for a bill converging to par is close
				// enough to value the position, and for a volatile equity is not.
				// A positions import always wins, so this never overrides one.
				if *txn.AssetType == treasuryAssetType && holding.LastPrice == 0 {
					if err := tx.Model(&holding).Update("last_price", *txn.Price).Error; err != nil {
						return fmt.Errorf("failed to seed last price for %s: %w", txn.Symbol, err)
					}
					holding.LastPrice = *txn.Price
				}

				txn.HoldingID = &holding.ID
				affected[holding.ID] = true
			}

			if isClose {
				// If we have no holding for the symbol yet (its opens are in a
				// file not imported yet), record the trade unlinked; the import
				// that brings the holding links it then.
				err := tx.Where("symbol = ?", txn.Symbol).First(&holding).Error
				switch {
				case errors.Is(err, gorm.ErrRecordNotFound):
					isClose = false // nothing to close against; just record it
				case err != nil:
					return fmt.Errorf("failed to look up holding %s: %w", txn.Symbol, err)
				default:
					txn.HoldingID = &holding.ID
					affected[holding.ID] = true
				}
			}

			if err := tx.Create(txn).Error; err != nil {
				return fmt.Errorf("failed to create transaction for %s on %s: %w", txn.Symbol, txn.Date.Format(fidelityDateLayout), err)
			}
			result.Created++

			// Lots aren't opened or depleted here, row by row: the holding is
			// rebuilt once the whole file is in (below), which is what lets a
			// day's rows be replayed in an order that works rather than the
			// order the file lists them, and an older file be uploaded after a
			// newer one.

			// Record the raw import row, keyed to the upload and the
			// transaction it produced.
			uploadTxn := models.UploadTransaction{
				AssetType:        txn.AssetType,
				Symbol:           txn.Symbol,
				AssetDescription: txn.AssetDescription,
				Action:           rows[i].rawAction,
				Date:             txn.Date,
				Quantity:         txn.Quantity,
				Price:            txn.Price,
				Amount:           txn.Amount,
				Commission:       txn.Commission,
				Fees:             txn.Fees,
				SettlementDate:   txn.SettlementDate,
				TransactionID:    &txn.ID,
				UploadID:         upload.ID,
			}
			if err := tx.Create(&uploadTxn).Error; err != nil {
				return fmt.Errorf("failed to create upload transaction for %s on %s: %w", txn.Symbol, txn.Date.Format(fidelityDateLayout), err)
			}
		}

		// Replay each holding the file traded, which opens and depletes its
		// lots and recomputes its aggregates. Lenient: a close that can't be
		// filled realizes only what it could match.
		for holdingID := range affected {
			// A close imported before its holding existed - a newer file
			// uploaded ahead of the one with the buys - was recorded unlinked.
			// Now that the holding is here, it joins the replay.
			if err := tx.Exec(`
				UPDATE transactions t SET holding_id = h.id
				FROM holdings h
				WHERE h.id = ? AND t.holding_id IS NULL AND t.symbol = h.symbol
				  AND t.effect <> '' AND t.deleted_at IS NULL`, holdingID).Error; err != nil {
				return fmt.Errorf("failed to link earlier trades to holding %s: %w", holdingID, err)
			}
			if err := portfolio.RebuildHolding(tx, holdingID, false); err != nil {
				return fmt.Errorf("failed to rebuild holding %s: %w", holdingID, err)
			}
		}
		// The import record keeps the gains its trades realized, which are only
		// known once the replay has run.
		if err := tx.Exec(`
			UPDATE upload_transactions ut SET realized_gains = t.realized_gains
			FROM transactions t
			WHERE ut.transaction_id = t.id AND ut.upload_id = ?`, upload.ID).Error; err != nil {
			return fmt.Errorf("failed to record realized gains: %w", err)
		}

		if err := portfolio.RecordCashHistory(tx, opts.AccountID, dailyCash); err != nil {
			return fmt.Errorf("failed to record cash history: %w", err)
		}
		if err := portfolio.RecalcAccountBalance(tx, opts.AccountID); err != nil {
			return fmt.Errorf("failed to recompute account balance: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	// Outside the transaction: these are network calls, and the import is
	// already durable without them.
	if opts.Enricher.Enabled() {
		for _, id := range newHoldings {
			var holding models.Holding
			if err := db.First(&holding, "id = ?", id).Error; err != nil {
				continue
			}
			opts.Enricher.EnrichQuietly(context.Background(), db, &holding)
		}
	}

	return result, nil
}

// parseDatePtr parses a Fidelity date column, returning nil for blank values
// or sentinels like "Processing" instead of a zero time.Time.
func parseDatePtr(s string) *time.Time {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	t, err := time.Parse(fidelityDateLayout, s)
	if err != nil {
		return nil
	}
	return &t
}

// applyOptionDetail decodes an option contract's symbol onto the holding, so a
// position can be grouped by underlying and sorted by expiry rather than being
// an opaque ticker. It also sets the contract multiplier, which every basis and
// proceeds figure for the holding scales by. A non-option symbol is left alone.
func applyOptionDetail(holding *models.Holding) {
	detail, ok := models.ParseOptionSymbol(holding.Symbol)
	if !ok {
		return
	}
	expiration := detail.Expiration
	strike := detail.Strike

	holding.AssetType = models.AssetTypeOption
	holding.Underlying = detail.Underlying
	holding.OptionType = detail.Type
	holding.StrikePrice = &strike
	holding.ExpirationDate = &expiration
	holding.ContractMultiplier = models.OptionContractMultiplier
}
