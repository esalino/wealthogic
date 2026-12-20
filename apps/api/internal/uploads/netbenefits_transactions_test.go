package uploads

import (
	"math"
	"strings"
	"testing"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
)

// Rows as NetBenefits exports them: newest first, after a blank preamble, with
// the brokerage-style disclaimer trailing.
const netBenefitsSample = "\ufeff\n\nDate,Investment,Transaction Type,Shares/Unit,Amount ($)\n" +
	`12/08/2026,STABLE VALUE FUND R1,Exchanges,2913.096,35191.95
12/08/2026,BLKRK LP IDX 2035 K,Realized Gain/Loss,0,4486.66
12/08/2026,BLKRK LP IDX 2035 K,Exchanges,"-1581.661","-35191.95"
12/01/2026,FID 500 INDEX,Contributions,7.424,1913
12/01/2026,FID 500 INDEX,Transfer,0,0
11/30/2026,FID US BOND IDX,Dividend,29.694,301.4
11/10/2026,FID US BOND IDX,RECORDKEEPING FEE,"-0.525","-5.32"

The data and information in this spreadsheet is provided to you solely for your use and is not for distribution.
"informational purposes only, and is not intended to provide advice, nor should it be construed as an offer to sell, a solicitation of an offer to buy or a"
Date downloaded 12/13/2026 03:10 pm
`

func TestParseNetBenefitsFile(t *testing.T) {
	rows, _, err := parseNetBenefitsFile(strings.NewReader(netBenefitsSample))
	if err != nil {
		t.Fatal(err)
	}

	type want struct {
		date, investment string
		kind             nbKind
		shares, amount   float64
	}
	// Oldest first; the realized-gain and transfer rows move no shares.
	wants := []want{
		{"11/10/2026", "FID US BOND IDX", nbSell, 0.525, 5.32},
		{"11/30/2026", "FID US BOND IDX", nbIncome, 29.694, 301.4},
		{"12/01/2026", "FID 500 INDEX", nbBuy, 7.424, 1913},
		{"12/08/2026", "BLKRK LP IDX 2035 K", nbSell, 1581.661, 35191.95},
		{"12/08/2026", "STABLE VALUE FUND R1", nbBuy, 2913.096, 35191.95},
	}
	if len(rows) != len(wants) {
		t.Fatalf("got %d rows, want %d: %+v", len(rows), len(wants), rows)
	}
	for i, w := range wants {
		r := rows[i]
		if r.date.Format(fidelityDateLayout) != w.date || r.investment != w.investment || r.kind != w.kind ||
			math.Abs(r.shares-w.shares) > 1e-9 || math.Abs(r.amount-w.amount) > 1e-9 {
			t.Errorf("row %d = %+v, want %+v", i, r, w)
		}
	}
	if rows[1].category != "dividend" {
		t.Errorf("dividend row category = %q", rows[1].category)
	}
}

// A fee sells shares at what they fetched, and a sale's cash comes in, as a
// brokerage sale's does - the lot math reads the price and the sign of the
// quantity, so both must come out the same as the brokerage import's.
func TestNetBenefitsTradeSigns(t *testing.T) {
	rows, _, err := parseNetBenefitsFile(strings.NewReader(netBenefitsSample))
	if err != nil {
		t.Fatal(err)
	}
	holding := &models.Holding{ID: uuid.New(), Symbol: "FXNAX", Description: "FID US BOND IDX", AssetType: models.AssetTypeMutualFund}
	fee := rows[0].trade(holding.ID, holding)
	if fee.Action != actionSell || fee.Effect != effectClose || *fee.Quantity != -0.525 || fee.Amount != 5.32 {
		t.Errorf("fee = %s/%s qty %v amount %v", fee.Action, fee.Effect, *fee.Quantity, fee.Amount)
	}
	buy := rows[2].trade(holding.ID, holding)
	if buy.Action != actionBuy || buy.Effect != effectOpen || *buy.Quantity != 7.424 || buy.Amount != -1913 {
		t.Errorf("contribution = %s/%s qty %v amount %v", buy.Action, buy.Effect, *buy.Quantity, buy.Amount)
	}
	if cost := *buy.Quantity * *buy.Price; math.Abs(cost-1913) > 1e-9 {
		t.Errorf("contribution basis = %v, want what was paid (1913)", cost)
	}
}

func TestParseNetBenefitsRejectsOtherExports(t *testing.T) {
	for name, file := range map[string]string{
		"brokerage history": "Run Date,Action,Symbol,Description,Type,Quantity,Amount ($)\n",
		"positions":         "Account number,Account name,Symbol,Description,Quantity,Last price,Current value\n",
		"anything else":     "a,b,c\n1,2,3\n",
	} {
		if _, _, err := parseNetBenefitsFile(strings.NewReader(file)); err == nil {
			t.Errorf("%s: parsed as a NetBenefits history", name)
		}
	}
}
