#![forbid(unsafe_code)]
#![deny(warnings)]

mod stock;

#[cfg(feature = "extra")]
pub mod extra;

pub use stock::{OutOfStock, Stock};
