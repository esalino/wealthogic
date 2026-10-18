package portfolio

import (
	"testing"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
)

func trade(account uuid.UUID, date, effect, direction string, qty float64) models.Transaction {
	q := qty
	return models.Transaction{
		ID: uuid.Must(uuid.NewV7()), AccountID: account, Date: day(date),
		Effect: effect, Direction: direction, Quantity: &q,
	}
}

func TestReplayOrder(t *testing.T) {
	acct := uuid.Must(uuid.NewV7())
	other := uuid.Must(uuid.NewV7())
	open, close := models.EffectOpen, models.EffectClose
	long, short := models.DirectionLong, models.DirectionShort

	cases := []struct {
		name   string
		trades []models.Transaction
		want   []int
	}{
		{
			// SH on 4/30/2025: the file lists the sell before its buy.
			name: "a sell recorded before its same-day buy waits for it",
			trades: []models.Transaction{
				trade(acct, "2025-04-30", close, long, -100),
				trade(acct, "2025-04-30", open, long, 100),
			},
			want: []int{1, 0},
		},
		{
			// SPY on 4/7/2025: two sells and a buy, with 50 held coming in.
			name: "only the sell that comes up short is moved",
			trades: []models.Transaction{
				trade(acct, "2025-04-01", open, long, 50),
				trade(acct, "2025-04-07", close, long, -50),
				trade(acct, "2025-04-07", close, long, -50),
				trade(acct, "2025-04-07", open, long, 50),
			},
			want: []int{0, 1, 3, 2},
		},
		{
			name: "a close that can be filled stays put, so LIFO picks the same lots",
			trades: []models.Transaction{
				trade(acct, "2025-04-01", open, long, 100),
				trade(acct, "2025-04-07", close, long, -100),
				trade(acct, "2025-04-07", open, long, 100),
			},
			want: []int{0, 1, 2},
		},
		{
			name: "a short close waits only for a short open",
			trades: []models.Transaction{
				trade(acct, "2026-05-01", close, short, 1),
				trade(acct, "2026-05-01", open, long, 1),
				trade(acct, "2026-05-01", open, short, -1),
			},
			want: []int{1, 2, 0},
		},
		{
			name: "another account's buy can't fill this account's sell",
			trades: []models.Transaction{
				trade(acct, "2026-05-01", close, long, -10),
				trade(other, "2026-05-01", open, long, 10),
			},
			want: []int{0, 1},
		},
		{
			name: "nothing waits across days",
			trades: []models.Transaction{
				trade(acct, "2026-05-01", close, long, -10),
				trade(acct, "2026-05-02", open, long, 10),
			},
			want: []int{0, 1},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := replayOrder(c.trades, nil)
			if len(got) != len(c.want) {
				t.Fatalf("order %v, want %v", got, c.want)
			}
			for i := range got {
				if got[i] != c.want[i] {
					t.Fatalf("order %v, want %v", got, c.want)
				}
			}
		})
	}

	t.Run("quantities are compared in today's shares", func(t *testing.T) {
		holding := uuid.Must(uuid.NewV7())
		// 2-for-1 on 6/1: 50 shares bought before it are 100 today, enough
		// for a 100-share sell after it with no help from the same-day buy.
		splits := Splits{{HoldingID: holding, EffectiveDate: day("2026-06-01"), OldShares: 1, NewShares: 2}}
		trades := []models.Transaction{
			trade(acct, "2026-05-01", open, long, 50),
			trade(acct, "2026-07-01", close, long, -100),
			trade(acct, "2026-07-01", open, long, 100),
		}
		if got := replayOrder(trades, splits); got[1] != 1 {
			t.Errorf("order %v, want the sell left in place", got)
		}
	})
}

func TestLedgerQuantities(t *testing.T) {
	stock := uuid.Must(uuid.NewV7())
	call := uuid.Must(uuid.NewV7())
	lotA := models.TaxLot{ID: uuid.Must(uuid.NewV7()), HoldingID: stock, Direction: models.DirectionLong, AcquiredDate: day("2026-01-05"), Quantity: 200}
	lotB := models.TaxLot{ID: uuid.Must(uuid.NewV7()), HoldingID: stock, Direction: models.DirectionLong, AcquiredDate: day("2026-09-01"), Quantity: 100}
	written := models.TaxLot{ID: uuid.Must(uuid.NewV7()), HoldingID: call, Direction: models.DirectionShort, AcquiredDate: day("2026-08-01"), Quantity: 2}
	sold := 30.0 // in sale-date (pre-split) shares: 60 today
	events := []models.RealizedEvent{{TaxLotID: &lotA.ID, EventDate: day("2026-02-01"), Quantity: &sold}}
	// 2-for-1 on 3/1, so lot A's 200 today were 100 traded shares.
	splits := map[uuid.UUID]Splits{stock: {{HoldingID: stock, EffectiveDate: day("2026-03-01"), OldShares: 1, NewShares: 2}}}

	got := ledgerQuantities([]models.TaxLot{lotA, lotB, written}, events, splits, day("2026-08-15"))
	// Lot B opens after the date. Lot A: 200 - 60 = 140 today, which is 140
	// shares on 8/15 too, since the split is already behind it.
	if !near(got[stock], 140) || !near(got[call], -2) {
		t.Errorf("ledger = stock %v, call %v; want 140 and -2", got[stock], got[call])
	}

	// Before the split the same position is counted in that day's shares.
	got = ledgerQuantities([]models.TaxLot{lotA}, events, splits, day("2026-02-15"))
	if !near(got[stock], 70) {
		t.Errorf("pre-split ledger = %v, want 70 (140 today / 2)", got[stock])
	}
}
