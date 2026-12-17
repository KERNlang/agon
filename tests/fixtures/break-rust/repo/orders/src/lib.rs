#![no_std]

/// True for an amount that an order can have.
pub fn valid(amount: i64) -> bool {
    amount > 0
}
