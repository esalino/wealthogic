package handlers

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

type AccountHandler interface {
	CreateAccount(c *gin.Context)
	GetAccounts(c *gin.Context)
	UpdateAccount(c *gin.Context)
	GetAccountCash(c *gin.Context)
	SetAccountCash(c *gin.Context)
}

type accountHandler struct {
	db *gorm.DB
}

func NewAccountHandler(db *gorm.DB) AccountHandler {
	return &accountHandler{db: db}
}

type createAccountRequest struct {
	AccountName      string      `json:"account_name" binding:"required"`
	AccountType      string      `json:"account_type" binding:"required"`
	TaxType          string      `json:"tax_type"`
	DefaultCostBasis string      `json:"default_cost_basis"`
	Balance          float64     `json:"balance"`
	OwnerIDs         []uuid.UUID `json:"owner_ids"`
} // @name CreateAccountRequest

type paginatedAccounts struct {
	Data     []models.Account `json:"data"`
	Total    int64            `json:"total"`
	Page     int              `json:"page"`
	PageSize int              `json:"page_size"`
} // @name PaginatedAccounts

// CreateAccount godoc
// @Summary      Create a new account
// @Tags         accounts
// @Accept       json
// @Produce      json
// @Param        account  body      createAccountRequest  true  "Account payload"
// @Success      201      {object}  models.Account
// @Failure      400      {object}  map[string]string
// @Failure      500      {object}  map[string]string
// @Router       /accounts [post]
func (h *accountHandler) CreateAccount(c *gin.Context) {
	var req createAccountRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	defaultCostBasis := req.DefaultCostBasis
	if defaultCostBasis == "" {
		defaultCostBasis = "FIFO"
	}

	account := models.Account{
		AccountName:      req.AccountName,
		AccountType:      req.AccountType,
		TaxType:          req.TaxType,
		DefaultCostBasis: defaultCostBasis,
		Balance:          req.Balance,
	}

	if err := h.db.Create(&account).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to create account"})
		return
	}

	if len(req.OwnerIDs) > 0 {
		var owners []models.User
		if err := h.db.Where("id IN ?", req.OwnerIDs).Find(&owners).Error; err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch owners"})
			return
		}
		if err := h.db.Model(&account).Association("Owners").Replace(owners); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to assign owners"})
			return
		}
		account.Owners = owners
	}

	c.JSON(http.StatusCreated, account)
}

// GetAccounts godoc
// @Summary      List accounts with pagination
// @Tags         accounts
// @Produce      json
// @Param        page       query     int  false  "Page number (default 1)"
// @Param        page_size  query     int  false  "Items per page (default 20, max 100)"
// @Success      200        {object}  paginatedAccounts
// @Failure      500        {object}  map[string]string
// @Router       /accounts [get]
func (h *accountHandler) GetAccounts(c *gin.Context) {
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("page_size", "20"))

	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 20
	}

	var total int64
	if err := h.db.Model(&models.Account{}).Count(&total).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch accounts"})
		return
	}

	var accounts []models.Account
	offset := (page - 1) * pageSize
	if err := h.db.Preload("Owners").Offset(offset).Limit(pageSize).Find(&accounts).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch accounts"})
		return
	}

	c.JSON(http.StatusOK, paginatedAccounts{
		Data:     accounts,
		Total:    total,
		Page:     page,
		PageSize: pageSize,
	})
}

type updateAccountRequest struct {
	AccountName      string      `json:"account_name"`
	AccountType      string      `json:"account_type"`
	TaxType          string      `json:"tax_type"`
	DefaultCostBasis string      `json:"default_cost_basis"`
	Balance          float64     `json:"balance"`
	OwnerIDs         []uuid.UUID `json:"owner_ids"`
}

func (h *accountHandler) UpdateAccount(c *gin.Context) {
	id := c.Param("id")

	var account models.Account
	if err := h.db.First(&account, "id = ?", id).Error; err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "account not found"})
		return
	}

	var req updateAccountRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if req.AccountName != "" {
		account.AccountName = req.AccountName
	}
	if req.AccountType != "" {
		account.AccountType = req.AccountType
	}
	if req.TaxType != "" {
		account.TaxType = req.TaxType
	}
	if req.DefaultCostBasis != "" {
		account.DefaultCostBasis = req.DefaultCostBasis
	}
	account.Balance = req.Balance

	if err := h.db.Save(&account).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to update account"})
		return
	}

	var owners []models.User
	if len(req.OwnerIDs) > 0 {
		if err := h.db.Where("id IN ?", req.OwnerIDs).Find(&owners).Error; err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch owners"})
			return
		}
	}
	if err := h.db.Model(&account).Association("Owners").Replace(owners); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to update owners"})
		return
	}
	account.Owners = owners

	c.JSON(http.StatusOK, account)
}

// accountCashResponse is an account's current cash plus the holdings it could
// sit in, so one call fills the form that sets it.
type accountCashResponse struct {
	portfolio.AccountCash
	Options []models.Holding `json:"options"`
} // @name AccountCashResponse

// GetAccountCash godoc
// @Summary      An account's current cash, and the holdings it could sit in
// @Tags         accounts
// @Produce      json
// @Param        id   path      string  true  "Account ID"
// @Success      200  {object}  accountCashResponse
// @Failure      404  {object}  map[string]string
// @Failure      500  {object}  map[string]string
// @Router       /accounts/{id}/cash [get]
func (h *accountHandler) GetAccountCash(c *gin.Context) {
	id, err := uuid.Parse(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "account not found"})
		return
	}
	cash, err := portfolio.GetAccountCash(h.db, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "account not found"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch account cash"})
		return
	}
	var options []models.Holding
	if err := h.db.Where("asset_type IN ?", models.BalanceAssetTypes).
		Order("symbol").Find(&options).Error; err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to fetch cash holdings"})
		return
	}
	c.JSON(http.StatusOK, accountCashResponse{AccountCash: *cash, Options: options})
}

type setAccountCashRequest struct {
	// HoldingID is the holding the cash sits in. Omitted, the account's current
	// cash holding is kept, or the generic Cash holding used.
	HoldingID *uuid.UUID `json:"holding_id"`
	Value     *float64   `json:"value"`
	// Date the balance is as of (YYYY-MM-DD). Defaults to today.
	Date string `json:"date"`
} // @name SetAccountCashRequest

// SetAccountCash godoc
// @Summary      Set an account's cash balance by hand
// @Description  Records the balance as of a date against the account's cash holding, for brokers whose exports carry no running cash balance.
// @Tags         accounts
// @Accept       json
// @Produce      json
// @Param        id    path      string                 true  "Account ID"
// @Param        cash  body      setAccountCashRequest  true  "Cash balance"
// @Success      200   {object}  accountCashResponse
// @Failure      400   {object}  map[string]string
// @Failure      404   {object}  map[string]string
// @Failure      500   {object}  map[string]string
// @Router       /accounts/{id}/cash [put]
func (h *accountHandler) SetAccountCash(c *gin.Context) {
	id, err := uuid.Parse(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "account not found"})
		return
	}
	var req setAccountCashRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// A pointer, so a zero balance - an account emptied of cash - is a value
	// and only a missing one is an error.
	if req.Value == nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "value is required"})
		return
	}

	today := time.Now().UTC().Truncate(24 * time.Hour)
	date := today
	if req.Date != "" {
		date, err = parseInputDate(req.Date)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "date must be YYYY-MM-DD"})
			return
		}
		date = date.UTC().Truncate(24 * time.Hour)
	}
	if date.After(today) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "the balance date can't be in the future"})
		return
	}

	var account models.Account
	if err := h.db.Select("id").First(&account, "id = ?", id).Error; err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "account not found"})
		return
	}

	err = h.db.Transaction(func(tx *gorm.DB) error {
		return portfolio.SetAccountCash(tx, id, req.HoldingID, date, *req.Value)
	})
	switch {
	case errors.Is(err, portfolio.ErrNotBalanceHolding):
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	case errors.Is(err, gorm.ErrRecordNotFound):
		c.JSON(http.StatusBadRequest, gin.H{"error": "holding not found"})
		return
	case err != nil:
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to set account cash"})
		return
	}
	h.GetAccountCash(c)
}
