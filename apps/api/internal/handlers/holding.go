package handlers

import (
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/adminlog"
	"github.com/eriksalino/wealthogic/api/internal/marketdata"
	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type HoldingHandler interface {
	GetHoldings(c *gin.Context)
	CreateHolding(c *gin.Context)
	UpdateHolding(c *gin.Context)
	BackfillProfiles(c *gin.Context)
	RefreshPrices(c *gin.Context)
	Recalculate(c *gin.Context)
	GetAllocation(c *gin.Context)
}

type holdingHandler struct {
	db       *gorm.DB
	enricher *marketdata.Enricher
	pricer   *marketdata.Pricer
}

func NewHoldingHandler(db *gorm.DB, enricher *marketdata.Enricher, pricer *marketdata.Pricer) HoldingHandler {
	return &holdingHandler{db: db, enricher: enricher, pricer: pricer}
}

type paginatedHoldings struct {
	Data     []models.Holding `json:"data"`
	Total    int64            `json:"total"`
	Page     int              `json:"page"`
	PageSize int              `json:"page_size"`
} // @name PaginatedHoldings

type createHoldingRequest struct {
	AssetType        string  `json:"asset_type" binding:"required"`
	Symbol           string  `json:"symbol"`
	Description      string  `json:"description" binding:"required"`
	Status           string  `json:"status"`
	LastPrice        float64 `json:"last_price"`
	Quantity         float64 `json:"purchase_quantity"`
	CurrentValue     float64 `json:"current_value"`
	AverageCostBasis float64 `json:"average_cost_basis"`
	CostBasisTotal   float64 `json:"cost_basis_total"`

	// TaxClassOverride and IssuerJurisdiction describe the asset's tax
	// attributes; nil means "derive from the asset type". They replace the old
	// state_tax_exempt flag - what a holding pays and who issued it are facts
	// about the asset, while whether that's exempt is a jurisdiction's rule.
	TaxClassOverride   *string `json:"tax_class_override"`
	IssuerJurisdiction *string `json:"issuer_jurisdiction"`
} // @name CreateHoldingRequest

// CreateHolding godoc
// @Summary      Create a new holding
// @Tags         holdings
// @Accept       json
// @Produce      json
// @Param        holding  body      createHoldingRequest  true  "Holding payload"
// @Success      201      {object}  models.Holding
// @Failure      400      {object}  map[string]string
// @Failure      500      {object}  map[string]string
// @Router       /holdings [post]
func (h *holdingHandler) CreateHolding(c *gin.Context) {
	var req createHoldingRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	status := req.Status
	if status == "" {
		status = models.HoldingStatusOpen
	}

	holding := models.Holding{
		AssetType:        req.AssetType,
		Symbol:           req.Symbol,
		Description:      req.Description,
		Status:           status,
		LastPrice:        req.LastPrice,
		Quantity:         req.Quantity,
		CurrentValue:     req.CurrentValue,
		AverageCostBasis: req.AverageCostBasis,
		CostBasisTotal:   req.CostBasisTotal,

		TaxClassOverride:   req.TaxClassOverride,
		IssuerJurisdiction: req.IssuerJurisdiction,
	}

	if err := h.db.Create(&holding).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to create holding"})
		return
	}

	// Reference data - sector, industry, the company's name - is a bonus on top
	// of a holding that already exists, so a provider that's slow or down can
	// only cost us the extra detail, never the holding.
	h.enricher.EnrichQuietly(c.Request.Context(), h.db, &holding)

	holding.TaxClass = holding.ResolveTaxClass()
	c.JSON(http.StatusCreated, holding)
}

type updateHoldingRequest struct {
	AssetType        string  `json:"asset_type"`
	Symbol           string  `json:"symbol"`
	Description      string  `json:"description"`
	Status           string  `json:"status"`
	LastPrice        float64 `json:"last_price"`
	Quantity         float64 `json:"purchase_quantity"`
	CurrentValue     float64 `json:"current_value"`
	AverageCostBasis float64 `json:"average_cost_basis"`
	CostBasisTotal   float64 `json:"cost_basis_total"`

	TaxClassOverride   *string `json:"tax_class_override"`
	IssuerJurisdiction *string `json:"issuer_jurisdiction"`
} // @name UpdateHoldingRequest

// UpdateHolding godoc
// @Summary      Update an existing holding
// @Tags         holdings
// @Accept       json
// @Produce      json
// @Param        id       path      string                true  "Holding ID"
// @Param        holding  body      updateHoldingRequest  true  "Holding payload"
// @Success      200      {object}  models.Holding
// @Failure      400      {object}  map[string]string
// @Failure      404      {object}  map[string]string
// @Failure      500      {object}  map[string]string
// @Router       /holdings/{id} [patch]
func (h *holdingHandler) UpdateHolding(c *gin.Context) {
	id := c.Param("id")

	var holding models.Holding
	if err := h.db.First(&holding, "id = ?", id).Error; err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "holding not found"})
		return
	}

	var req updateHoldingRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// Remember the tax attributes as they stand: if the edit changes what this
	// asset pays or who issued it, every gain and distribution already realized
	// from it needs re-evaluating against the rules.
	priorTaxClass := holding.ResolveTaxClass()
	priorIssuer := holding.ResolveIssuerJurisdiction()
	// And how it's valued: account balances are stored at each holding's last
	// price, so a new price or asset type has to reach every account holding it.
	priorPrice := holding.LastPrice
	priorAssetType := holding.AssetType

	if req.AssetType != "" {
		holding.AssetType = req.AssetType
	}
	if req.Symbol != "" {
		holding.Symbol = req.Symbol
	}
	if req.Description != "" {
		holding.Description = req.Description
	}
	if req.Status != "" {
		holding.Status = req.Status
	}
	holding.LastPrice = req.LastPrice
	holding.Quantity = req.Quantity
	holding.CurrentValue = req.CurrentValue
	holding.AverageCostBasis = req.AverageCostBasis
	holding.CostBasisTotal = req.CostBasisTotal
	// Authoritative: nil clears the override back to the asset-type default.
	holding.TaxClassOverride = req.TaxClassOverride
	holding.IssuerJurisdiction = req.IssuerJurisdiction

	holding.GainUnrealizedAmount = holding.CurrentValue - holding.CostBasisTotal
	// Avoid NaN/Inf (which JSON can't marshal) when there's no cost basis yet.
	if holding.CostBasisTotal != 0 {
		holding.GainUnrealizedPercent = holding.GainUnrealizedAmount / holding.CostBasisTotal * 100
	} else {
		holding.GainUnrealizedPercent = 0
	}

	taxChanged := holding.ResolveTaxClass() != priorTaxClass || holding.ResolveIssuerJurisdiction() != priorIssuer

	if err := h.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Save(&holding).Error; err != nil {
			return err
		}
		if holding.LastPrice != priorPrice || holding.AssetType != priorAssetType {
			if err := portfolio.RecalcHoldingAccounts(tx, holding.ID); err != nil {
				return err
			}
		}
		if !taxChanged {
			return nil
		}
		return portfolio.RetaxHolding(tx, holding.ID)
	}); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to update holding"})
		return
	}

	holding.TaxClass = holding.ResolveTaxClass()
	c.JSON(http.StatusOK, holding)
}

// parseInputDate accepts either a plain date (YYYY-MM-DD, as an HTML date
// input produces) or a full RFC3339 timestamp.
func parseInputDate(s string) (time.Time, error) {
	s = strings.TrimSpace(s)
	if t, err := time.Parse("2006-01-02", s); err == nil {
		return t, nil
	}
	return time.Parse(time.RFC3339, s)
}

// statusFilterAll is the opt-in for seeing closed positions alongside open ones.
const statusFilterAll = "all"

// holdingSortColumns maps the sort keys the API accepts to their columns. The
// whitelist keeps the parameter from reaching the query as raw SQL.
var holdingSortColumns = map[string]string{
	"market_value": "current_value",
}

// GetHoldings godoc
// @Summary      List holdings with pagination
// @Tags         holdings
// @Produce      json
// @Param        page       query     int     false  "Page number (default 1)"
// @Param        page_size  query     int     false  "Items per page (default 20, max 100)"
// @Param        sort       query     string  false  "Sort field (market_value)"  Enums(market_value)
// @Param        order      query     string  false  "Sort direction (default desc)"  Enums(asc, desc)
// @Param        status     query     string  false  "Status filter (default Open)"  Enums(Open, Closed, all)
// @Success      200        {object}  paginatedHoldings
// @Failure      500        {object}  map[string]string
// @Router       /holdings [get]
func (h *holdingHandler) GetHoldings(c *gin.Context) {
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("page_size", "20"))

	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 20
	}

	// Closed positions are excluded unless asked for: they're the archive, and a
	// book with more exits than holdings would otherwise bury the live ones.
	// "all" is the explicit way to see both.
	// Only "all" widens the set. Anything unrecognized falls back to the default
	// rather than showing everything, so a typo can't quietly double the table.
	statusFilter := c.DefaultQuery("status", models.HoldingStatusOpen)
	if statusFilter != models.HoldingStatusClosed && statusFilter != statusFilterAll {
		statusFilter = models.HoldingStatusOpen
	}
	scoped := func(q *gorm.DB) *gorm.DB {
		if statusFilter == statusFilterAll {
			return q
		}
		return q.Where("status = ?", statusFilter)
	}

	// Market value descending is the default: an unsorted page order makes
	// pagination arbitrary, and largest-first is how the table is read.
	column, ok := holdingSortColumns[c.Query("sort")]
	if !ok {
		column = holdingSortColumns["market_value"]
	}
	direction := "DESC"
	if strings.EqualFold(c.Query("order"), "asc") {
		direction = "ASC"
	}
	// id breaks ties so a row can't appear on two pages or none.
	order := fmt.Sprintf("%s %s, id %s", column, direction, direction)

	var total int64
	if err := scoped(h.db.Model(&models.Holding{})).Count(&total).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch holdings"})
		return
	}

	var holdings []models.Holding
	offset := (page - 1) * pageSize
	if err := scoped(h.db).Order(order).Offset(offset).Limit(pageSize).Find(&holdings).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch holdings"})
		return
	}

	c.JSON(http.StatusOK, paginatedHoldings{
		Data:     holdings,
		Total:    total,
		Page:     page,
		PageSize: pageSize,
	})
}

// BackfillProfiles godoc
// @Summary      Look up reference data for holdings that don't have it yet
// @Tags         holdings
// @Produce      json
// @Success      200  {object}  marketdata.BackfillResult
// @Failure      503  {object}  map[string]string
// @Failure      500  {object}  map[string]string
// @Router       /holdings/backfill-profiles [post]
//
// Holdings created before a market-data key was configured, or while the
// provider was unreachable, have no sector or industry. This fills them in.
// Requests are paced, so a large portfolio takes a while.
func (h *holdingHandler) BackfillProfiles(c *gin.Context) {
	if !h.enricher.Enabled() {
		c.JSON(http.StatusServiceUnavailable, gin.H{
			"error": "market data is not configured; set FMP_API_KEY to enable profile lookups",
		})
		return
	}

	run := adminlog.Start(adminlog.UtilityBackfillProfiles)

	result, err := h.enricher.Backfill(c.Request.Context(), h.db, 250*time.Millisecond)
	if err != nil {
		run.Finish(h.db, append(result.Errors, err.Error()))
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to backfill profiles"})
		return
	}
	run.Finish(h.db, result.Errors)

	c.JSON(http.StatusOK, result)
}

// RefreshPrices godoc
// @Summary      Re-quote every open stock holding's last price
// @Tags         holdings
// @Produce      json
// @Success      200  {object}  marketdata.RefreshResult
// @Failure      503  {object}  map[string]string
// @Failure      500  {object}  map[string]string
// @Router       /holdings/refresh-prices [post]
//
// Prices otherwise only move when a positions file is imported, so a book can
// be weeks stale. This asks the provider for each open stock position and
// stamps what the new price is as of. Requests are paced, so a large portfolio
// takes a while.
func (h *holdingHandler) RefreshPrices(c *gin.Context) {
	if !h.pricer.Enabled() {
		c.JSON(http.StatusServiceUnavailable, gin.H{
			"error": "market data is not configured; set FMP_API_KEY to enable price refreshes",
		})
		return
	}

	run := adminlog.Start(adminlog.UtilityRefreshPrices)

	result, err := h.pricer.RefreshOpenPositions(c.Request.Context(), h.db, 250*time.Millisecond)
	if err != nil {
		// A pass that died partway still ran, and why it died is the most
		// useful thing the log can hold - so it's recorded before returning.
		run.Finish(h.db, append(result.Errors(), err.Error()))
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to refresh prices"})
		return
	}
	// Account balances are valued at each holding's last price, so they're
	// stale the moment a price moves.
	if err := portfolio.RecalcAllAccountBalances(h.db); err != nil {
		run.Finish(h.db, append(result.Errors(), err.Error()))
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to recompute account balances"})
		return
	}
	run.Finish(h.db, result.Errors())

	c.JSON(http.StatusOK, result)
}

// recalculateResult reports what a sweep touched.
type recalculateResult struct {
	Holdings int `json:"holdings"`
	Open     int `json:"open"`
	Closed   int `json:"closed"`
} // @name RecalculateResult

// Recalculate godoc
// @Summary      Rebuild every holding's tax lots, realized events and aggregates from its ledger
// @Tags         holdings
// @Produce      json
// @Success      200  {object}  recalculateResult
// @Failure      500  {object}  map[string]string
// @Router       /holdings/recalculate [post]
//
// An import recomputes only the holdings it touched, so holdings that were last
// written before a derivation changed keep their old figures - a position sold
// to zero before status was derived still reads Open. This replays the whole
// lot ledger over the whole book: lots, disposals and their tax treatments, then
// the aggregates. Lenient, like an import - a close with too few shares behind
// it realizes what it can rather than failing the sweep.
func (h *holdingHandler) Recalculate(c *gin.Context) {
	run := adminlog.Start(adminlog.UtilityRecalculateHoldings)

	var holdings []models.Holding
	if err := h.db.Find(&holdings).Error; err != nil {
		run.Finish(h.db, []string{err.Error()})
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch holdings"})
		return
	}

	result := recalculateResult{Holdings: len(holdings)}
	// One transaction per holding: a single bad row shouldn't roll back the
	// whole sweep, and each recompute is already self-contained.
	for i := range holdings {
		if err := h.db.Transaction(func(tx *gorm.DB) error {
			return portfolio.RebuildHolding(tx, holdings[i].ID, false)
		}); err != nil {
			run.Finish(h.db, []string{fmt.Sprintf("%s: %v", holdings[i].Symbol, err)})
			c.JSON(http.StatusInternalServerError, gin.H{
				"error": fmt.Sprintf("failed to recompute holding %s", holdings[i].Symbol),
			})
			return
		}
		// The rebuild saved the holding through its own copy, so reload for
		// the status it derived.
		if err := h.db.First(&holdings[i], "id = ?", holdings[i].ID).Error; err != nil {
			run.Finish(h.db, []string{fmt.Sprintf("%s: %v", holdings[i].Symbol, err)})
			c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to reload holdings"})
			return
		}
		if holdings[i].Status == models.HoldingStatusClosed {
			result.Closed++
			continue
		}
		result.Open++
	}
	if err := portfolio.RecalcAllAccountBalances(h.db); err != nil {
		run.Finish(h.db, []string{err.Error()})
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to recompute account balances"})
		return
	}
	run.Finish(h.db, nil)

	c.JSON(http.StatusOK, result)
}

// allocationSlice is one wedge of a breakdown.
type allocationSlice struct {
	Label   string  `json:"label"`
	Value   float64 `json:"value"`
	Percent float64 `json:"percent"`
} // @name AllocationSlice

type allocationSummary struct {
	TotalValue float64 `json:"total_value"`

	// AssetClasses splits the whole portfolio; EquitySectors splits the equity
	// part of it and is weighted within that, since a sector describes a company
	// and means nothing for cash or a government bond.
	AssetClasses  []allocationSlice `json:"asset_classes"`
	EquityValue   float64           `json:"equity_value"`
	EquityPercent float64           `json:"equity_percent"`
	EquitySectors []allocationSlice `json:"equity_sectors"`
} // @name AllocationSummary

// GetAllocation godoc
// @Summary      Portfolio allocation by asset type, and sector within equities
// @Tags         holdings
// @Produce      json
// @Success      200  {object}  allocationSummary
// @Failure      500  {object}  map[string]string
// @Router       /holdings/allocation [get]
//
// Computed over every holding rather than a page of them. An allocation drawn
// from whatever rows the table happens to be showing describes the page, not
// the portfolio - which is wrong by exactly as much as the paging hides.
func (h *holdingHandler) GetAllocation(c *gin.Context) {
	var holdings []models.Holding
	if err := h.db.Find(&holdings).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch holdings"})
		return
	}

	byClass := map[string]float64{}
	bySector := map[string]float64{}
	var total, equity float64

	for _, holding := range holdings {
		value := holding.CurrentValue
		if value <= 0 {
			continue
		}
		total += value

		byClass[holding.AssetType] += value

		if !isEquityType(holding.AssetType) {
			continue
		}
		equity += value
		// A holding whose profile lookup hasn't run yet is named rather than
		// dropped, so the sector weights still add to the equity total.
		sector := holding.Sector
		if sector == "" {
			sector = "Unclassified"
		}
		bySector[sector] += value
	}

	summary := allocationSummary{
		TotalValue:    total,
		EquityValue:   equity,
		AssetClasses:  slicesOf(byClass, total),
		EquitySectors: slicesOf(bySector, equity),
	}
	if total > 0 {
		summary.EquityPercent = equity / total * 100
	}
	c.JSON(http.StatusOK, summary)
}

// isEquityType reports whether a sector means anything for this asset type.
func isEquityType(assetType string) bool {
	switch assetType {
	case models.AssetTypeStock, models.AssetTypeETF, models.AssetTypeMutualFund:
		return true
	}
	return false
}

// slicesOf turns a label/value map into percentage slices, largest first.
func slicesOf(values map[string]float64, total float64) []allocationSlice {
	out := make([]allocationSlice, 0, len(values))
	for label, value := range values {
		slice := allocationSlice{Label: label, Value: value}
		if total > 0 {
			slice.Percent = value / total * 100
		}
		out = append(out, slice)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Value > out[j].Value })
	return out
}
