package portfolio

import (
	"testing"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
)

func TestPeriodEnds(t *testing.T) {
	today := day("2026-10-17")

	monthly := periodEnds(day("2026-07-20"), today, IntervalMonthly)
	want := []string{"2026-07-31", "2026-08-31", "2026-09-30", "2026-10-17"}
	if len(monthly) != len(want) {
		t.Fatalf("monthly ends %v, want %v", monthly, want)
	}
	for i, w := range want {
		if !monthly[i].Equal(day(w)) {
			t.Errorf("monthly[%d] = %s, want %s", i, monthly[i].Format(time.DateOnly), w)
		}
	}

	yearly := periodEnds(day("2024-03-05"), today, IntervalYearly)
	if len(yearly) != 3 || !yearly[0].Equal(day("2024-12-31")) || !yearly[2].Equal(today) {
		t.Errorf("yearly ends %v, want 2024-12-31, 2025-12-31, today", yearly)
	}

	// On a month's last day, today is that month's end - not a second point.
	if ends := periodEnds(day("2026-09-01"), day("2026-09-30"), IntervalMonthly); len(ends) != 1 {
		t.Errorf("ends on a month end = %v, want just today", ends)
	}
}

func TestComputeValueHistory(t *testing.T) {
	brokerage := models.Account{ID: uuid.Must(uuid.NewV7()), AccountName: "Brokerage"}
	core := uuid.Must(uuid.NewV7()) // the brokerage's money-market sweep
	bank := models.Account{ID: uuid.Must(uuid.NewV7()), AccountName: "Savings", Balance: 9000}

	stock := models.Holding{ID: uuid.Must(uuid.NewV7()), Symbol: "ABC", AssetType: models.AssetTypeStock, ContractMultiplier: 1, LastPrice: 30}
	call := models.Holding{ID: uuid.Must(uuid.NewV7()), Symbol: "-ABC261120C35", AssetType: models.AssetTypeOption, ContractMultiplier: 100}

	// 100 shares bought in July, half sold in September; one call written in
	// August, still open. Lots and closes are already in today's shares.
	stockLot := models.TaxLot{
		ID: uuid.Must(uuid.NewV7()), HoldingID: stock.ID, AccountID: brokerage.ID, Direction: models.DirectionLong,
		AcquiredDate: day("2026-07-10"), Quantity: 100, RemainingQuantity: 50, CostBasis: 2000,
	}
	callLot := models.TaxLot{
		ID: uuid.Must(uuid.NewV7()), HoldingID: call.ID, AccountID: brokerage.ID, Direction: models.DirectionShort,
		AcquiredDate: day("2026-08-12"), Quantity: 1, RemainingQuantity: 1, CostBasis: 150,
	}

	in := &historyInputs{
		accounts: []models.Account{brokerage, bank},
		lots:     []models.TaxLot{stockLot, callLot},
		balances: map[uuid.UUID]map[uuid.UUID][]models.HoldingBalance{
			brokerage.ID: {core: {
				{AccountID: brokerage.ID, HoldingID: core, Date: day("2026-07-10"), Value: 1000},
				{AccountID: brokerage.ID, HoldingID: core, Date: day("2026-09-15"), Value: 2200},
				{AccountID: brokerage.ID, HoldingID: core, Date: day("2026-10-11"), Value: 500},
			}},
		},
		holdings: map[uuid.UUID]models.Holding{stock.ID: stock, call.ID: call},
		closes: map[uuid.UUID][]lotClose{
			stockLot.ID: {{date: day("2026-09-15"), quantity: 50}},
		},
		prices: map[uuid.UUID][]priceObs{
			stock.ID: {
				{date: day("2026-07-10"), price: 20},                 // the buy
				{date: day("2026-07-31"), price: 22, uploaded: true}, // July close
				{date: day("2026-08-28"), price: 24, uploaded: true}, // last trading day of August
				// no uploaded September prices; the sale was at 25
				{date: day("2026-09-15"), price: 25},
			},
			call.ID: {{date: day("2026-08-12"), price: 1.5}},
		},
	}

	h := computeValueHistory(in, IntervalMonthly, day("2026-10-17"))

	if len(h.ExcludedAccounts) != 1 || h.ExcludedAccounts[0].Name != "Savings" {
		t.Errorf("excluded = %+v, want the hand-entered Savings account", h.ExcludedAccounts)
	}
	if len(h.Points) != 4 {
		t.Fatalf("got %d points, want Jul, Aug, Sep, today", len(h.Points))
	}

	cases := []struct {
		name            string
		cash, positions float64
		estimated       bool
	}{
		// July: 100 shares at the uploaded 22.
		{"Jul", 1000, 2200, false},
		// August: 100 × 24 (Friday close, 3 days back) less the call at 1.5 × 100,
		// which has only its opening trade - 19 days old, so estimated.
		{"Aug", 1000, 2400 - 150, true},
		// September: 50 shares; the sale on the 15th is 15 days back, as stale
		// as the call.
		{"Sep", 2200, 50*25 - 150, true},
		// Today: latest balance, remaining quantity, last price; never estimated.
		{"today", 500, 50*30 - 150, false},
	}
	for i, c := range cases {
		p := h.Points[i]
		if !near(p.Cash, c.cash) || !near(p.Positions, c.positions) || !near(p.Value, c.cash+c.positions) || p.Estimated != c.estimated {
			t.Errorf("%s: cash %v positions %v value %v estimated %v; want %v %v %v %v",
				c.name, p.Cash, p.Positions, p.Value, p.Estimated, c.cash, c.positions, c.cash+c.positions, c.estimated)
		}
	}

	if len(h.MissingPrices) != 2 {
		t.Fatalf("missing prices = %+v, want ABC and the call", h.MissingPrices)
	}
	for _, g := range h.MissingPrices {
		switch g.Symbol {
		case "ABC":
			if !g.From.Equal(day("2026-09-30")) || !g.To.Equal(day("2026-09-30")) {
				t.Errorf("ABC gap %v-%v, want September only", g.From, g.To)
			}
		case call.Symbol:
			if !g.From.Equal(day("2026-08-31")) || !g.To.Equal(day("2026-09-30")) {
				t.Errorf("call gap %v-%v, want Aug-Sep", g.From, g.To)
			}
		}
	}
}
