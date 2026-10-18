package uploads

import (
	"testing"
	"time"
)

func TestParsePriceFile(t *testing.T) {
	t.Run("a Yahoo download, with a null day", func(t *testing.T) {
		data := "Date,Open,High,Low,Close,Adj Close,Volume\n" +
			"2026-10-15,101.5,103,100.25,102.75,102.1,1234567\n" +
			"2026-10-16,null,null,null,null,null,null\n" +
			"2026-10-14,100,102,99,101,100.4,987654\n"
		prices, skipped, err := parsePriceFile([]byte(data), "AAPL", "Stock")
		if err != nil {
			t.Fatal(err)
		}
		if skipped != 1 || len(prices) != 2 {
			t.Fatalf("got %d prices, %d skipped; want 2 and 1", len(prices), skipped)
		}
		first := prices[0]
		if !first.Date.Equal(time.Date(2026, 10, 14, 0, 0, 0, 0, time.UTC)) || first.Close != 101 {
			t.Errorf("first row %v close %v, want 2026-10-14 close 101 (oldest first)", first.Date, first.Close)
		}
		if first.AdjClose == nil || *first.AdjClose != 100.4 || first.Volume == nil || *first.Volume != 987654 {
			t.Errorf("adj close / volume not read: %+v", first)
		}
	})

	t.Run("a table copied from Yahoo's history page", func(t *testing.T) {
		data := "Date\tOpen\tHigh\tLow\tClose *\tAdj Close **\tVolume\n" +
			"Oct 16, 2026\t230.10\t232.00\t229.50\t231.40\t231.40\t41,234,500\n" +
			"Oct 15, 2026\t0.26 Dividend\n" +
			"Oct 14, 2026\t228.00\t230.20\t227.80\t229.95\t229.70\t38,100,200\n"
		prices, skipped, err := parsePriceFile([]byte(data), "AAPL", "Stock")
		if err != nil {
			t.Fatal(err)
		}
		if skipped != 1 || len(prices) != 2 {
			t.Fatalf("got %d prices, %d skipped; want 2 and 1", len(prices), skipped)
		}
		last := prices[1]
		if last.Close != 231.40 || last.Volume == nil || *last.Volume != 41234500 {
			t.Errorf("last row close %v volume %v, want 231.40 and 41234500", last.Close, last.Volume)
		}
	})

	t.Run("a daily NAV with only a close", func(t *testing.T) {
		data := "Date,Close\n10/16/2026,1.00\n"
		prices, _, err := parsePriceFile([]byte(data), "FZFXX", "Money Market")
		if err != nil {
			t.Fatal(err)
		}
		if len(prices) != 1 || prices[0].Open != nil || prices[0].Volume != nil {
			t.Fatalf("want one close-only row, got %+v", prices)
		}
	})

	t.Run("a file with no Close column is rejected", func(t *testing.T) {
		if _, _, err := parsePriceFile([]byte("Date,Price\n2026-10-16,1\n"), "X", "Stock"); err == nil {
			t.Fatal("expected an error for a file without a Close column")
		}
	})
}
