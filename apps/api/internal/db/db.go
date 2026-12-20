package db

import (
	"fmt"
	"os"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/eriksalino/wealthogic/api/internal/tax"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func Connect() (*gorm.DB, error) {
	host := os.Getenv("POSTGRES_HOST")
	if host == "" {
		host = "localhost"
	}
	// TimeZone=UTC keeps the session in UTC so date-only columns (transaction
	// and tax-lot dates, parsed as UTC midnight) don't shift a day when Postgres
	// casts the timestamp to a date in a non-UTC server timezone.
	dsn := fmt.Sprintf(
		"host=%s user=%s password=%s dbname=%s port=%s sslmode=disable TimeZone=UTC",
		host,
		os.Getenv("POSTGRES_USER"),
		os.Getenv("POSTGRES_PASSWORD"),
		os.Getenv("POSTGRES_DB"),
		os.Getenv("POSTGRES_PORT"),
	)

	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		return nil, err
	}

	if err := db.AutoMigrate(
		&models.User{}, &models.Account{}, &models.Holding{}, &models.Transaction{},
		&models.Distribution{}, &models.RealizedEvent{}, &models.Upload{}, &models.UploadTransaction{},
		&models.TaxJurisdiction{}, &models.TaxRule{}, &models.TaxProfile{}, &models.TaxTreatment{},
		&models.AdminLog{}, &models.TaxLot{}, &models.StockSplit{},
		&models.Strategy{}, &models.StrategyRule{}, &models.Trade{}, &models.TradeFill{}, &models.TradeRuleCheck{},
		&models.AssetPrice{}, &models.HoldingBalance{},
	); err != nil {
		return nil, err
	}

	// The shipped jurisdictions and rules must exist before any event can be
	// evaluated.
	if err := tax.Seed(db); err != nil {
		return nil, err
	}

	// Dividend income is derived from distributions; bring any total recorded
	// before it was (or typed in by hand) in line.
	if err := portfolio.RecalcAllHoldingIncome(db); err != nil {
		return nil, err
	}

	return db, nil
}
