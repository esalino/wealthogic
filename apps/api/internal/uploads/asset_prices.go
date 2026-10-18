package uploads

import (
	"bufio"
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// PriceImportOptions says whose prices a file holds. A price history export
// names the security only in its file name (Yahoo's "AAPL.csv") or not at all,
// so the symbol comes from the uploader rather than the rows.
type PriceImportOptions struct {
	Symbol    string
	AssetType string
	FileName  string
}

// Price history columns, as normalizePriceColumn renders them. Only date and
// close are required: a fund's NAV or a hand-kept valuation has one figure a
// day, and imports with the bar columns simply absent.
const (
	priceHeaderDate     = "date"
	priceHeaderOpen     = "open"
	priceHeaderHigh     = "high"
	priceHeaderLow      = "low"
	priceHeaderClose    = "close"
	priceHeaderAdjClose = "adj close"
	priceHeaderVolume   = "volume"
)

// priceDateLayouts are the date spellings price exports use: ISO from a Yahoo
// download, "Oct 16, 2026" from a copy of Yahoo's history table, and US
// numeric dates from a spreadsheet.
var priceDateLayouts = []string{
	"2006-01-02",
	"Jan 2, 2006",
	"Jan 02, 2006",
	"01/02/2006",
	"1/2/2006",
	"1/2/06",
}

// normalizePriceColumn reduces a header cell to a stable key. Yahoo's history
// table footnotes two columns ("Close*", "Adj Close**"), which are the same
// columns as the download's "Close" and "Adj Close".
func normalizePriceColumn(s string) string {
	return normalizeColumn(strings.ReplaceAll(s, "*", ""))
}

// ImportPrices loads a daily price history for one symbol. Rows for dates
// already on file are overwritten, so a fresh export can be uploaded over an
// older one to extend and correct it.
//
// Rows without a usable date and close are skipped rather than failing the
// file: a copied Yahoo table interleaves "0.24 Dividend" and split rows with
// the bars, and a download marks missing days "null".
func ImportPrices(db *gorm.DB, file io.Reader, opts PriceImportOptions) (*Result, error) {
	symbol := strings.ToUpper(strings.TrimSpace(opts.Symbol))
	if symbol == "" {
		return nil, fmt.Errorf("symbol is required for a price upload")
	}
	assetType := strings.TrimSpace(opts.AssetType)
	if assetType == "" {
		assetType = models.AssetTypeStock
	}

	data, err := io.ReadAll(file)
	if err != nil {
		return nil, fmt.Errorf("failed to read file: %w", err)
	}
	prices, skipped, err := parsePriceFile(data, symbol, assetType)
	if err != nil {
		return nil, err
	}
	result := &Result{Skipped: skipped}
	if len(prices) == 0 {
		return result, nil
	}
	minDate, maxDate := prices[0].Date, prices[len(prices)-1].Date

	err = db.Transaction(func(tx *gorm.DB) error {
		upload, err := recordUpload(tx, FileTypePrices, Options{FileName: opts.FileName}, &minDate, &maxDate)
		if err != nil {
			return err
		}

		// Which dates are already on file, only to report created vs updated.
		var existing []time.Time
		if err := tx.Model(&models.AssetPrice{}).
			Where("symbol = ? AND date BETWEEN ? AND ?", symbol, minDate, maxDate).
			Pluck("date", &existing).Error; err != nil {
			return err
		}
		have := make(map[string]bool, len(existing))
		for _, d := range existing {
			have[d.Format(time.DateOnly)] = true
		}

		for i := range prices {
			prices[i].UploadID = &upload.ID
			if have[prices[i].Date.Format(time.DateOnly)] {
				result.Updated++
			} else {
				result.Created++
			}
		}

		return tx.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "symbol"}, {Name: "date"}},
			DoUpdates: clause.AssignmentColumns([]string{
				"asset_type", "open", "high", "low", "close", "adj_close", "volume", "upload_id", "updated_at",
			}),
		}).CreateInBatches(prices, 500).Error
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// parsePriceFile reads a price history into one row per date, oldest first,
// and counts the rows it couldn't use. A file listing a date twice keeps its
// last row.
func parsePriceFile(data []byte, symbol, assetType string) ([]models.AssetPrice, int, error) {
	reader := csv.NewReader(bytes.NewReader(data))
	reader.Comma = sniffDelimiter(data)
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true

	skipped := 0
	var cols columnIndex
	byDate := map[time.Time]models.AssetPrice{}
	for {
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, 0, fmt.Errorf("failed to parse file: %w", err)
		}

		if cols == nil {
			normalized := make([]string, len(record))
			for i, cell := range record {
				normalized[i] = normalizePriceColumn(cell)
			}
			found := indexColumns(normalized)
			_, hasDate := found[priceHeaderDate]
			_, hasClose := found[priceHeaderClose]
			if !hasDate || !hasClose {
				skipped++
				continue
			}
			cols = found
			continue
		}

		date, ok := parsePriceDate(field(record, cols[priceHeaderDate]))
		closePrice := parseDollarPtr(field(record, cols[priceHeaderClose]))
		if !ok || closePrice == nil {
			skipped++
			continue
		}

		price := models.AssetPrice{
			Symbol:    symbol,
			AssetType: assetType,
			Date:      date,
			Open:      parseDollarPtr(field(record, optionalColumn(cols, priceHeaderOpen))),
			High:      parseDollarPtr(field(record, optionalColumn(cols, priceHeaderHigh))),
			Low:       parseDollarPtr(field(record, optionalColumn(cols, priceHeaderLow))),
			Close:     *closePrice,
			AdjClose:  parseDollarPtr(field(record, optionalColumn(cols, priceHeaderAdjClose))),
		}
		if v := parseDollarPtr(field(record, optionalColumn(cols, priceHeaderVolume))); v != nil {
			volume := int64(math.Round(*v))
			price.Volume = &volume
		}
		byDate[date] = price
	}

	if cols == nil {
		return nil, 0, fmt.Errorf("no header row with Date and Close columns found - " +
			"expected a price history like Date,Open,High,Low,Close,Adj Close,Volume")
	}

	prices := make([]models.AssetPrice, 0, len(byDate))
	for _, p := range byDate {
		prices = append(prices, p)
	}
	sort.Slice(prices, func(i, j int) bool { return prices[i].Date.Before(prices[j].Date) })
	return prices, skipped, nil
}

// sniffDelimiter picks tab or comma from the file's first non-blank line. A
// price table copied out of a web page pastes as tab-separated, and its
// "Oct 16, 2026" dates hold commas, so tabs win whenever the line has any.
func sniffDelimiter(data []byte) rune {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if strings.Contains(line, "\t") {
			return '\t'
		}
		return ','
	}
	return ','
}

func parsePriceDate(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range priceDateLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}
