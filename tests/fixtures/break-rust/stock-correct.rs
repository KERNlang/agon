use std::collections::BTreeMap;

/// Fewer pieces are free than wanted.
#[derive(Debug, PartialEq)]
pub struct OutOfStock;

/// Holds pieces for orders. Every piece is free, held by an order, or shipped.
pub struct Stock {
    free: i64,
    held: BTreeMap<String, i64>,
}

impl Stock {
    /// Makes a stock without orders.
    pub fn new(pieces: i64) -> Self {
        Stock { free: pieces, held: BTreeMap::new() }
    }

    /// Keeps pieces for an order.
    pub fn hold(&mut self, order: &str, amount: i64) -> Result<(), OutOfStock> {
        if !orders::valid(amount) || amount > self.free {
            return Err(OutOfStock);
        }
        self.free -= amount;
        self.held.insert(order.to_owned(), self.held.get(order).unwrap_or(&0) + amount);
        Ok(())
    }

    /// Frees all pieces of an order.
    pub fn release(&mut self, order: &str) {
        self.free += self.held.remove(order).unwrap_or(0);
    }
}
