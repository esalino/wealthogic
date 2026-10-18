package portfolio

import (
	"fmt"
	"sort"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// Value history intervals: one point per calendar month or year, each valued at
// the period's last day, plus today for the period still in progress.
const (
	IntervalMonthly = "monthly"
	IntervalYearly  = "yearly"
)

// stalePriceDays is how old a price can be and still count as that date's. A
// month end on a weekend or holiday falls back a few days to the last trading
// day, which is the real price; anything older is a gap in the history.
const stalePriceDays = 7

// ValuePoint is the portfolio's value at the end of one period.
type ValuePoint struct {
	Date  time.Time `json:"date"`
	Value float64   `json:"value"`
	// Cash is the part held as balances rather than shares - cash, money
	// market sweeps, savings (see Holding.ValuedByBalance).
	Cash      float64 `json:"cash"`
	Positions float64 `json:"positions"`

	// Estimated is true when some position held on this date had no price
	// near it and was valued at an older one instead.
	Estimated bool `json:"estimated"`
} // @name ValuePoint

// PriceGap is a security that was held on dates with no uploaded price. From
// and To bound the period ends that needed one, which is the range to download.
type PriceGap struct {
	Symbol    string    `json:"symbol"`
	AssetType string    `json:"asset_type"`
	From      time.Time `json:"from"`
	To        time.Time `json:"to"`
} // @name PriceGap

// ExcludedAccount is an account with nothing to derive a past value from - a
// hand-entered balance, with no lots and no balance history - so it's left out of
// every point rather than shown as a flat line it never was.
type ExcludedAccount struct {
	ID      uuid.UUID `json:"id"`
	Name    string    `json:"name"`
	Balance float64   `json:"balance"`
} // @name ExcludedAccount

// ValueHistory is the portfolio's value over time, oldest point first.
type ValueHistory struct {
	Interval         string            `json:"interval"`
	Points           []ValuePoint      `json:"points"`
	ExcludedAccounts []ExcludedAccount `json:"excluded_accounts"`
	MissingPrices    []PriceGap        `json:"missing_prices"`
} // @name ValueHistory

// priceObs is one observed price, in dollars per today's share.
type priceObs struct {
	date     time.Time
	price    float64
	uploaded bool
}

// lotClose is part of a lot closed on a date, in today's shares.
type lotClose struct {
	date     time.Time
	quantity float64
}

// BuildValueHistory values every account at the end of each period from the
// earliest activity on file to today.
//
// A past date is valued from the ledgers as they stood then: the account's
// latest balance of each balance-valued holding (HoldingBalance) - its cash,
// a savings balance - plus each lot opened by then less
// what had been closed out of it, priced at that date's close. Quantities are in
// today's shares, so prices must be too - uploaded closes are split-adjusted,
// and a trade's own price is converted through Splits.
//
// Today is valued from the current figures instead - the latest balances, each
// lot's remaining quantity and the holding's last price - so the last point
// agrees with the account balances shown elsewhere.
//
// Where neither an uploaded close nor a trade is near a date, a position is
// valued at the last price before it (or the lot's cost), and the point is
// marked Estimated.
// Treasuries are exempt: there's no price feed for a CUSIP, and a bill drifts
// from its purchase price toward par, so the trade price is a fair value.
func BuildValueHistory(tx *gorm.DB, interval string, today time.Time) (*ValueHistory, error) {
	if interval != IntervalMonthly && interval != IntervalYearly {
		return nil, fmt.Errorf("interval must be %q or %q", IntervalMonthly, IntervalYearly)
	}
	in, err := loadHistoryInputs(tx)
	if err != nil {
		return nil, err
	}
	return computeValueHistory(in, interval, today), nil
}

// historyInputs is everything a value history is computed from, loaded up
// front so the valuation itself is a pure function.
type historyInputs struct {
	accounts []models.Account                                    // name order
	lots     []models.TaxLot                                     // acquired order
	balances map[uuid.UUID]map[uuid.UUID][]models.HoldingBalance // by account, then balance-valued holding; date order
	holdings map[uuid.UUID]models.Holding                        // every holding a lot points at
	closes   map[uuid.UUID][]lotClose                            // by lot
	prices   map[uuid.UUID][]priceObs                            // by holding, date order
}

func loadHistoryInputs(tx *gorm.DB) (*historyInputs, error) {
	in := &historyInputs{
		balances: map[uuid.UUID]map[uuid.UUID][]models.HoldingBalance{},
		holdings: map[uuid.UUID]models.Holding{},
	}

	if err := tx.Select("id", "account_name", "balance").
		Order("account_name").Find(&in.accounts).Error; err != nil {
		return nil, err
	}
	if err := tx.Order("acquired_date").Find(&in.lots).Error; err != nil {
		return nil, err
	}

	// Only balance-valued holdings' rows: the rest are the broker's quantity
	// snapshots, which the lots already value.
	var balanceRows []models.HoldingBalance
	if err := tx.Joins("JOIN holdings ON holdings.id = holding_balances.holding_id").
		Where("holdings.asset_type IN ?", models.BalanceAssetTypes).
		Order("holding_balances.date").Find(&balanceRows).Error; err != nil {
		return nil, err
	}
	for _, row := range balanceRows {
		if in.balances[row.AccountID] == nil {
			in.balances[row.AccountID] = map[uuid.UUID][]models.HoldingBalance{}
		}
		in.balances[row.AccountID][row.HoldingID] = append(in.balances[row.AccountID][row.HoldingID], row)
	}

	holdingIDs := []uuid.UUID{}
	seen := map[uuid.UUID]bool{}
	for _, lot := range in.lots {
		if !seen[lot.HoldingID] {
			seen[lot.HoldingID] = true
			holdingIDs = append(holdingIDs, lot.HoldingID)
		}
	}

	splits := map[uuid.UUID]Splits{}
	if len(holdingIDs) > 0 {
		var found []models.Holding
		if err := tx.Unscoped().Find(&found, "id IN ?", holdingIDs).Error; err != nil {
			return nil, err
		}
		for _, h := range found {
			in.holdings[h.ID] = h
		}
		var allSplits []models.StockSplit
		if err := tx.Where("holding_id IN ?", holdingIDs).Order("effective_date").Find(&allSplits).Error; err != nil {
			return nil, err
		}
		for _, s := range allSplits {
			splits[s.HoldingID] = append(splits[s.HoldingID], s)
		}
	}

	var err error
	if in.closes, err = loadLotCloses(tx, splits); err != nil {
		return nil, err
	}
	if in.prices, err = loadPriceObservations(tx, in.holdings, splits); err != nil {
		return nil, err
	}
	return in, nil
}

func computeValueHistory(in *historyInputs, interval string, today time.Time) *ValueHistory {
	today = time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, time.UTC)
	history := &ValueHistory{Interval: interval, Points: []ValuePoint{}, ExcludedAccounts: []ExcludedAccount{}, MissingPrices: []PriceGap{}}

	lotsByAccount := map[uuid.UUID][]models.TaxLot{}
	for _, lot := range in.lots {
		lotsByAccount[lot.AccountID] = append(lotsByAccount[lot.AccountID], lot)
	}

	var included []models.Account
	var start time.Time
	for _, a := range in.accounts {
		accountLots, accountBalances := lotsByAccount[a.ID], in.balances[a.ID]
		if len(accountLots) == 0 && len(accountBalances) == 0 {
			history.ExcludedAccounts = append(history.ExcludedAccounts, ExcludedAccount{ID: a.ID, Name: a.AccountName, Balance: a.Balance})
			continue
		}
		included = append(included, a)
		if len(accountLots) > 0 && (start.IsZero() || accountLots[0].AcquiredDate.Before(start)) {
			start = accountLots[0].AcquiredDate
		}
		for _, series := range accountBalances {
			if start.IsZero() || series[0].Date.Before(start) {
				start = series[0].Date
			}
		}
	}
	if len(included) == 0 {
		return history
	}

	gaps := map[uuid.UUID]*PriceGap{}
	for _, date := range periodEnds(start, today, interval) {
		current := !date.Before(today)
		point := ValuePoint{Date: date}

		for _, a := range included {
			for _, series := range in.balances[a.ID] {
				point.Cash += balanceOn(series, date)
			}

			for _, lot := range lotsByAccount[a.ID] {
				if lot.AcquiredDate.After(date) {
					break // lots are in acquired order
				}
				h, ok := in.holdings[lot.HoldingID]
				if !ok {
					continue
				}

				open := lot.RemainingQuantity
				if !current {
					open = lot.Quantity
					for _, c := range in.closes[lot.ID] {
						if !c.date.After(date) {
							open -= c.quantity
						}
					}
				}
				if open <= quantityEpsilon {
					continue
				}

				var price float64
				estimated := false
				if current && h.LastPrice > 0 {
					price = h.LastPrice
				} else if obs, ok := priceOn(in.prices[h.ID], date); ok {
					// A trade a few days before the date is as real a price as
					// an uploaded close; only an old one is a guess.
					price = obs.price
					estimated = date.Sub(obs.date) > stalePriceDays*24*time.Hour
				} else {
					// No price on file before this date (an opening trade
					// without one); the lot's own cost is all there is.
					price = lot.CostBasis / lot.Quantity / h.Multiplier()
					estimated = true
				}
				if h.AssetType == models.AssetTypeTreasury {
					estimated = false
				}
				if estimated && !current {
					point.Estimated = true
					if g, ok := gaps[h.ID]; ok {
						g.To = date
					} else {
						gaps[h.ID] = &PriceGap{Symbol: h.Symbol, AssetType: h.AssetType, From: date, To: date}
					}
				}

				value := open * price * h.Multiplier()
				if lot.Direction == models.DirectionShort {
					value = -value
				}
				point.Positions += value
			}
		}

		point.Value = point.Cash + point.Positions
		history.Points = append(history.Points, point)
	}

	for _, g := range gaps {
		history.MissingPrices = append(history.MissingPrices, *g)
	}
	sort.Slice(history.MissingPrices, func(i, j int) bool {
		return history.MissingPrices[i].Symbol < history.MissingPrices[j].Symbol
	})
	return history
}

// periodEnds lists the last day of each month or year from start's period
// through today's, with today standing in for the period still in progress.
func periodEnds(start, today time.Time, interval string) []time.Time {
	var ends []time.Time
	cursor := time.Date(start.Year(), start.Month(), 1, 0, 0, 0, 0, time.UTC)
	if interval == IntervalYearly {
		cursor = time.Date(start.Year(), time.January, 1, 0, 0, 0, 0, time.UTC)
	}
	for {
		var next time.Time
		if interval == IntervalYearly {
			next = cursor.AddDate(1, 0, 0)
		} else {
			next = cursor.AddDate(0, 1, 0)
		}
		end := next.AddDate(0, 0, -1)
		if !end.Before(today) {
			return append(ends, today)
		}
		ends = append(ends, end)
		cursor = next
	}
}

// balanceOn is a holding's balance at the end of date: its row that day or
// the last day before it with one. Before its first recorded day the account
// held none of it that we know of. Today's value is simply the latest row,
// which is also what the account balance reads.
func balanceOn(series []models.HoldingBalance, date time.Time) float64 {
	i := sort.Search(len(series), func(i int) bool { return series[i].Date.After(date) })
	if i == 0 {
		return 0
	}
	return series[i-1].Value
}

// priceOn is the most recent observation on or before date.
func priceOn(obs []priceObs, date time.Time) (priceObs, bool) {
	i := sort.Search(len(obs), func(i int) bool { return obs[i].date.After(date) })
	if i == 0 {
		return priceObs{}, false
	}
	return obs[i-1], true
}

// loadLotCloses reads every disposal drawn from a lot, converted from the
// sale-date shares the event records into today's shares.
func loadLotCloses(tx *gorm.DB, splits map[uuid.UUID]Splits) (map[uuid.UUID][]lotClose, error) {
	var events []models.RealizedEvent
	if err := tx.Select("tax_lot_id", "holding_id", "event_date", "quantity").
		Where("origin = ? AND tax_lot_id IS NOT NULL AND quantity IS NOT NULL", models.OriginDisposal).
		Find(&events).Error; err != nil {
		return nil, err
	}
	closes := map[uuid.UUID][]lotClose{}
	for _, e := range events {
		var s Splits
		if e.HoldingID != nil {
			s = splits[*e.HoldingID]
		}
		closes[*e.TaxLotID] = append(closes[*e.TaxLotID], lotClose{
			date:     e.EventDate,
			quantity: s.ToCurrent(*e.Quantity, e.EventDate),
		})
	}
	return closes, nil
}

// loadPriceObservations gathers, per holding, every price known for it in date
// order: uploaded closes for its symbol, and the price of each of its trades.
// On a date with both, the uploaded close wins, as the day's settled price.
func loadPriceObservations(tx *gorm.DB, holdings map[uuid.UUID]models.Holding, splits map[uuid.UUID]Splits) (map[uuid.UUID][]priceObs, error) {
	bySymbol := map[string][]uuid.UUID{}
	ids := make([]uuid.UUID, 0, len(holdings))
	for id, h := range holdings {
		ids = append(ids, id)
		if h.Symbol != "" {
			bySymbol[h.Symbol] = append(bySymbol[h.Symbol], id)
		}
	}
	obs := map[uuid.UUID][]priceObs{}

	if len(bySymbol) > 0 {
		symbols := make([]string, 0, len(bySymbol))
		for s := range bySymbol {
			symbols = append(symbols, s)
		}
		var uploaded []models.AssetPrice
		if err := tx.Select("symbol", "date", "close").Where("symbol IN ?", symbols).Find(&uploaded).Error; err != nil {
			return nil, err
		}
		for _, p := range uploaded {
			for _, id := range bySymbol[p.Symbol] {
				obs[id] = append(obs[id], priceObs{date: p.Date, price: p.Close, uploaded: true})
			}
		}
	}

	if len(ids) > 0 {
		var trades []models.Transaction
		if err := tx.Select("holding_id", "date", "price").
			Where("holding_id IN ? AND price IS NOT NULL AND price > 0 AND effect <> ''", ids).
			Find(&trades).Error; err != nil {
			return nil, err
		}
		for _, t := range trades {
			s := splits[*t.HoldingID]
			obs[*t.HoldingID] = append(obs[*t.HoldingID], priceObs{date: t.Date, price: *t.Price / s.Factor(t.Date)})
		}
	}

	for id := range obs {
		list := obs[id]
		sort.SliceStable(list, func(i, j int) bool {
			if !list[i].date.Equal(list[j].date) {
				return list[i].date.Before(list[j].date)
			}
			// Trades first, so the uploaded close is the last word on its day.
			return !list[i].uploaded && list[j].uploaded
		})
	}
	return obs, nil
}
