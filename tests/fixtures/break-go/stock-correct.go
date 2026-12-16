/*
package comment
*/

// Package stock counts pieces. Every piece is free, held by an order, or shipped.
package stock

import (
	"errors"

	"example.com/shop/internal/orders"
)

// ErrOutOfStock says that fewer pieces are free than wanted.
var ErrOutOfStock = errors.New("out of stock")

// Stock holds pieces for orders.
type Stock struct {
	free int
	held map[string]int
}

// New makes a stock without orders.
func New(pieces int) *Stock { return &Stock{free: pieces, held: map[string]int{}} }

// Hold keeps pieces for an order.
func (s *Stock) Hold(order string, amount int) error {
	if !orders.Valid(amount) || amount > s.free {
		return ErrOutOfStock
	}
	s.free, s.held[order] = s.free-amount, s.held[order]+amount
	return nil
}

// Release frees all pieces of an order.
func (s *Stock) Release(order string) {
	s.free += s.held[order]
	delete(s.held, order)
}

// Grades is a table in which a line looks like the import of cgo.
const Grades = `
	"C"
`
