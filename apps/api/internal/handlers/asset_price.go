package handlers

import (
	"net/http"
	"strings"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/eriksalino/wealthogic/api/internal/uploads"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// Price history is uploaded by hand for now, one symbol per file. A paid data
// feed can later write the same table, with no change to what reads it.

type AssetPriceHandler interface {
	UploadPrices(c *gin.Context)
	GetCoverage(c *gin.Context)
	DeletePrices(c *gin.Context)
}

type assetPriceHandler struct {
	db *gorm.DB
}

func NewAssetPriceHandler(db *gorm.DB) AssetPriceHandler {
	return &assetPriceHandler{db: db}
}

// UploadPrices godoc
// @Summary      Upload a daily price history for one symbol
// @Description  CSV (or tab-separated) with a header row. Date and Close are required; Open, High, Low, Adj Close and Volume are read when present. Close should be split-adjusted. Dates already on file are overwritten.
// @Tags         asset-prices
// @Accept       multipart/form-data
// @Produce      json
// @Param        file        formData  file    true   "Price history file"
// @Param        symbol      formData  string  true   "Symbol the prices are for"
// @Param        asset_type  formData  string  false  "Asset type (default Stock)"
// @Success      200  {object}  uploads.Result
// @Failure      400  {object}  map[string]string
// @Router       /asset-prices/upload [post]
func (h *assetPriceHandler) UploadPrices(c *gin.Context) {
	fileHeader, err := c.FormFile("file")
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "file is required"})
		return
	}
	file, err := fileHeader.Open()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to open uploaded file"})
		return
	}
	defer file.Close()

	result, err := uploads.ImportPrices(h.db, file, uploads.PriceImportOptions{
		Symbol:    c.PostForm("symbol"),
		AssetType: c.PostForm("asset_type"),
		FileName:  fileHeader.Filename,
	})
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, result)
}

// priceCoverage is what's on file for one symbol.
type priceCoverage struct {
	Symbol    string    `json:"symbol"`
	AssetType string    `json:"asset_type"`
	FirstDate time.Time `json:"first_date"`
	LastDate  time.Time `json:"last_date"`
	Days      int64     `json:"days"`
} // @name PriceCoverage

type priceCoverageList []priceCoverage // @name PriceCoverageList

// GetCoverage godoc
// @Summary      List the symbols with price history and the dates each covers
// @Tags         asset-prices
// @Produce      json
// @Success      200  {object}  priceCoverageList
// @Failure      500  {object}  map[string]string
// @Router       /asset-prices/coverage [get]
func (h *assetPriceHandler) GetCoverage(c *gin.Context) {
	rows := priceCoverageList{}
	err := h.db.Model(&models.AssetPrice{}).
		Select("symbol, MAX(asset_type) AS asset_type, MIN(date) AS first_date, MAX(date) AS last_date, COUNT(*) AS days").
		Group("symbol").Order("symbol").
		Scan(&rows).Error
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch price coverage"})
		return
	}
	c.JSON(http.StatusOK, rows)
}

// DeletePrices godoc
// @Summary      Delete all price history for a symbol
// @Tags         asset-prices
// @Param        symbol  path  string  true  "Symbol"
// @Success      204
// @Failure      500  {object}  map[string]string
// @Router       /asset-prices/{symbol} [delete]
func (h *assetPriceHandler) DeletePrices(c *gin.Context) {
	symbol := strings.ToUpper(strings.TrimSpace(c.Param("symbol")))
	if err := h.db.Where("symbol = ?", symbol).Delete(&models.AssetPrice{}).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to delete prices"})
		return
	}
	c.Status(http.StatusNoContent)
}
