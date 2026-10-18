package portfolio

import (
	"time"

	"github.com/eriksalino/wealthogic/api/internal/models"
	"github.com/google/uuid"
)

// replayOrder decides the order a holding's trades are replayed in, given
// trades sorted by date and then id.
//
// Across days the order is the dates'. Within a day it is the order the trades
// were recorded in - except that a close that can't yet be filled waits until
// the day's opens on its side have been applied. Brokers don't reliably list a
// day's rows in the order they happened: a buy and a sell an hour apart on the
// same day can arrive sell first, and replayed that way the sell finds nothing
// to close and the buy leaves a phantom open lot behind.
//
// Only a close that would come up short is moved. One that can be filled where
// it stands stays put, so when the recorded order is right, which lots a
// LIFO close draws from doesn't change.
//
// Quantities are tracked here in today's shares, the same way the lots hold
// them, so the decision matches what depleting the lots will find.
func replayOrder(trades []models.Transaction, splits Splits) []int {
	type side struct {
		account   uuid.UUID
		direction string
	}
	sideOf := func(t models.Transaction) side {
		direction := t.Direction
		if direction == "" {
			direction = models.DirectionLong
		}
		return side{t.AccountID, direction}
	}

	open := map[side]float64{}
	apply := func(t models.Transaction) {
		q := splits.ToCurrent(absQuantity(t), t.Date)
		s := sideOf(t)
		if t.Effect == models.EffectOpen {
			open[s] += q
			return
		}
		open[s] -= min(open[s], q)
	}

	order := make([]int, 0, len(trades))
	for start := 0; start < len(trades); {
		end := start
		for end < len(trades) && sameDay(trades[end].Date, trades[start].Date) {
			end++
		}

		var deferred []int
		for i := start; i < end; i++ {
			t := trades[i]
			if t.Effect == models.EffectClose {
				needed := splits.ToCurrent(absQuantity(t), t.Date)
				if open[sideOf(t)] < needed-quantityEpsilon && laterOpen(trades[i+1:end], sideOf(t), sideOf) {
					deferred = append(deferred, i)
					continue
				}
			}
			apply(t)
			order = append(order, i)
		}
		for _, i := range deferred {
			apply(trades[i])
			order = append(order, i)
		}
		start = end
	}
	return order
}

// laterOpen reports whether any of the rest of a day's trades opens on the
// given side - the only thing that could fill a close that's short now.
func laterOpen[S comparable](rest []models.Transaction, s S, sideOf func(models.Transaction) S) bool {
	for _, t := range rest {
		if t.Effect == models.EffectOpen && sideOf(t) == s {
			return true
		}
	}
	return false
}

func sameDay(a, b time.Time) bool {
	ay, am, ad := a.Date()
	by, bm, bd := b.Date()
	return ay == by && am == bm && ad == bd
}
