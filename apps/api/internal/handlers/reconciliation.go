package handlers

import (
	"net/http"

	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type ReconciliationHandler interface {
	GetPositionChecks(c *gin.Context)
}

type reconciliationHandler struct {
	db *gorm.DB
}

func NewReconciliationHandler(db *gorm.DB) ReconciliationHandler {
	return &reconciliationHandler{db: db}
}

type positionCheckList []portfolio.AccountPositionCheck // @name AccountPositionChecks

// GetPositionChecks godoc
// @Summary      Compare each account's latest positions import against the lot ledger
// @Description  One entry per account that has had a positions import, checked as of that file's date. Issues are positions where the broker's quantity and the ledger's differ. Computed on request, so fixing the ledger clears them.
// @Tags         reconciliation
// @Produce      json
// @Success      200  {object}  positionCheckList
// @Failure      500  {object}  map[string]string
// @Router       /reconciliation/positions [get]
func (h *reconciliationHandler) GetPositionChecks(c *gin.Context) {
	checks, err := portfolio.ReconcileAllAccounts(h.db)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to reconcile positions"})
		return
	}
	c.JSON(http.StatusOK, positionCheckList(checks))
}
