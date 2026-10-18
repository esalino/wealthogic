package uploads

import (
	"math"
	"strings"
	"testing"
)

// Rows as Ally exports them: newest first, a space after each comma.
const allySample = `Date, Time, Amount, Type, Description
2026-02-02,05:11:48,-739.18,Withdrawal,CHASE CREDIT CRD EPAY
2026-01-22,01:11:57,270.00,Deposit,0015601039 WEX HEALTH INC CLAIM REIM~ Future Amount: 270 ~ Tran: DDIR
2026-01-21,01:47:31,-497.28,Withdrawal,JPMorgan Chase Ext Trnsfr~ Future Amount: 497.28 ~ Tran: ACHDW
2026-01-20,23:46:05,85.39,Deposit,Interest Paid
2026-01-20,03:44:25,-447.69,Withdrawal,CHASE CREDIT CRD EPAY
`

func TestParseAllyFile(t *testing.T) {
	rows, skipped, err := parseAllyFile(strings.NewReader(allySample))
	if err != nil {
		t.Fatal(err)
	}
	if skipped != 0 || len(rows) != 5 {
		t.Fatalf("got %d rows, %d skipped; want 5 and 0", len(rows), skipped)
	}
	if rows[0].date.Format(allyDateLayout) != "2026-01-20" || rows[4].date.Format(allyDateLayout) != "2026-02-02" {
		t.Errorf("rows not oldest first: %v .. %v", rows[0].date, rows[4].date)
	}
	var interest []float64
	for _, r := range rows {
		if r.interest {
			interest = append(interest, r.amount)
		}
	}
	if len(interest) != 1 || interest[0] != 85.39 {
		t.Errorf("interest rows = %v, want just the 85.39 payment", interest)
	}

	if _, _, err := parseAllyFile(strings.NewReader("Run Date,Action,Symbol\n")); err == nil {
		t.Error("a Fidelity file should be rejected as not an Ally export")
	}
}

func TestRunningBalances(t *testing.T) {
	rows, _, err := parseAllyFile(strings.NewReader(allySample))
	if err != nil {
		t.Fatal(err)
	}

	days, err := runningBalances(10000, rows)
	if err != nil {
		t.Fatal(err)
	}
	// One balance per day with activity; two rows on 1/20 net to one close.
	want := map[string]float64{
		"2026-01-20": 10000 - 447.69 + 85.39,
		"2026-01-21": 10000 - 447.69 + 85.39 - 497.28,
		"2026-01-22": 10000 - 447.69 + 85.39 - 497.28 + 270,
		"2026-02-02": 10000 - 447.69 + 85.39 - 497.28 + 270 - 739.18,
	}
	if len(days) != len(want) {
		t.Fatalf("got %d days, want %d", len(days), len(want))
	}
	for _, d := range days {
		if w := want[d.date.Format(allyDateLayout)]; math.Abs(d.balance-w) > 1e-9 {
			t.Errorf("%s balance %v, want %v", d.date.Format(allyDateLayout), d.balance, w)
		}
	}

	if _, err := runningBalances(100, rows); err == nil {
		t.Error("an opening balance too small to cover the withdrawals should be rejected")
	}
}
