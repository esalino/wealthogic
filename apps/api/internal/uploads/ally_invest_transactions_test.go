package uploads

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Rows as Ally Invest lists them, newest first. The Bought row is made up (the
// real file had none) and keeps the "$" and thousands separator the site
// shows, which the import must read the same as a bare number.
const allyInvestSample = `DATE ,ACTIVITY,QTY,SYM,DESCRIPTION,PRICE,COMMISSION,FEES,AMOUNT
12/04/2026,Dividend,0,TLT,ISHARES 20 PLUS YEAR TREASURY BOND ETF,0.00,0.00,0.00,32.53
07/30/2026,Sold,-500,QS,QUANTUMSCAPE CORPORATION,5.14,0.00,0.16,2567.34
03/02/2026,Bought,200,TLT,ISHARES 20 PLUS YEAR TREASURY BOND ETF,$87.10,$0.00,$0.00,"-$17,420.00"
01/26/2026,Cash Movement,0,T009041,TD AMERITRADE HLDG CORP Litigation payment_2,0.00,0.00,0.00,2.43
`

func TestParseAllyInvestFile(t *testing.T) {
	result := &Result{}
	rows, minDate, maxDate, err := parseAllyInvestFile(strings.NewReader(allyInvestSample), uuid.New(), result)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 4 || result.Skipped != 0 {
		t.Fatalf("got %d rows, %d skipped; want 4 and 0", len(rows), result.Skipped)
	}
	if minDate.Format(fidelityDateLayout) != "01/26/2026" || maxDate.Format(fidelityDateLayout) != "12/04/2026" {
		t.Errorf("range = %v .. %v", minDate, maxDate)
	}
	if !rows[0].txn.Date.After(rows[3].txn.Date) {
		t.Error("rows should stay newest first")
	}

	div := rows[0].txn
	if div.Action != actionDividend || div.Amount != 32.53 || div.Effect != "" {
		t.Errorf("dividend = %+v", div)
	}
	// A bond ETF names treasuries; it's still an ETF, not a treasury.
	if div.AssetType == nil || *div.AssetType != etfAssetType {
		t.Errorf("TLT asset type = %v, want ETF", div.AssetType)
	}

	sold := rows[1].txn
	if sold.Action != actionSell || sold.Effect != effectClose || sold.Direction != directionLong ||
		*sold.Quantity != -500 || sold.Amount != 2567.34 || *sold.Price != 5.14 || sold.Fees != 0.16 {
		t.Errorf("sale = %+v", sold)
	}
	if rows[1].rawAction != "Sold" {
		t.Errorf("raw action = %q, want the file's own", rows[1].rawAction)
	}

	bought := rows[2].txn
	if bought.Action != actionBuy || bought.Effect != effectOpen ||
		*bought.Quantity != 200 || bought.Amount != -17420 || *bought.Price != 87.10 {
		t.Errorf("buy = %+v", bought)
	}

	cash := rows[3].txn
	if cash.Action != "Cash Movement" || cash.Effect != "" || cash.AssetType != nil || cash.Quantity != nil || cash.Amount != 2.43 {
		t.Errorf("cash movement = %+v", cash)
	}
}

// Signs come from the action, so an export listing every figure as positive
// still lands each trade the right way round.
func TestAllyInvestTradeSigns(t *testing.T) {
	id := uuid.New()
	day := time.Date(2026, 7, 30, 0, 0, 0, 0, time.UTC)
	sell := allyInvestRow(id, day, "Sold", "QS", "QUANTUMSCAPE CORPORATION", 500, 0, 0, 0.16, 2567.34).txn
	if *sell.Quantity != -500 || sell.Amount != 2567.34 {
		t.Errorf("sale signs: qty %v amount %v", *sell.Quantity, sell.Amount)
	}
	// No price in the file: gross proceeds per share, costs added back.
	if got := *sell.Price; got < 5.1349 || got > 5.1351 {
		t.Errorf("derived price = %v, want 5.135", got)
	}

	buy := allyInvestRow(id, day, "Bought", "QS", "QUANTUMSCAPE CORPORATION", 100, 10, 0, 0, 1000).txn
	if *buy.Quantity != 100 || buy.Amount != -1000 {
		t.Errorf("buy signs: qty %v amount %v", *buy.Quantity, buy.Amount)
	}

	interest := allyInvestRow(id, day, "Interest", "", "", 0, 0, 0, 0, 0.42).txn
	if cat, ok := incomeCategory(interest.Action); !ok || cat != "interest" {
		t.Errorf("interest maps to %q (income %v)", cat, ok)
	}
}

func TestParseAllyInvestRejectsOtherExports(t *testing.T) {
	for name, file := range map[string]string{
		"ally bank": allySample,
		"fidelity":  "Run Date,Action,Symbol,Description,Quantity,Amount ($)\n",
		"anything":  "foo,bar\n1,2\n",
	} {
		if _, _, _, err := parseAllyInvestFile(strings.NewReader(file), uuid.New(), &Result{}); err == nil {
			t.Errorf("%s file should be rejected", name)
		}
	}
	if _, _, err := parseAllyFile(strings.NewReader(allyInvestSample)); err == nil ||
		!strings.Contains(err.Error(), "Ally Invest") {
		t.Errorf("the savings import should point an Ally Invest file at its own importer, got %v", err)
	}
}
