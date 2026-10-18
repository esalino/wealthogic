package handlers

import (
	"net/http"
	"time"

	"github.com/eriksalino/wealthogic/api/internal/portfolio"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type PerformanceHandler interface {
	GetValueHistory(c *gin.Context)
}

type performanceHandler struct {
	db *gorm.DB
}

func NewPerformanceHandler(db *gorm.DB) PerformanceHandler {
	return &performanceHandler{db: db}
}

// GetValueHistory godoc
// @Summary      Portfolio value at the end of each month or year
// @Description  One point per period end from the earliest activity on file, with today as the last point. Past dates are valued from cash history, lots and uploaded prices; points that fell back to an older price are marked estimated.
// @Tags         performance
// @Produce      json
// @Param        interval  query     string  false  "monthly (default) or yearly"
// @Success      200       {object}  portfolio.ValueHistory
// @Failure      400       {object}  map[string]string
// @Failure      500       {object}  map[string]string
// @Router       /performance/value-history [get]
func (h *performanceHandler) GetValueHistory(c *gin.Context) {
	interval := c.DefaultQuery("interval", portfolio.IntervalMonthly)
	if interval != portfolio.IntervalMonthly && interval != portfolio.IntervalYearly {
		c.JSON(http.StatusBadRequest, gin.H{"error": "interval must be monthly or yearly"})
		return
	}
	// The server's local calendar date: "today" is the user's day, and the app
	// runs where the user is.
	now := time.Now()
	history, err := portfolio.BuildValueHistory(h.db, interval, time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to build value history"})
		return
	}
	c.JSON(http.StatusOK, history)
}
