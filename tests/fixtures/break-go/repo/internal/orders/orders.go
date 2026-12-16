// Package orders checks what customers ask for.
package orders

// Valid says whether an order for this many pieces makes sense.
func Valid(amount int) bool { return amount > 0 }
