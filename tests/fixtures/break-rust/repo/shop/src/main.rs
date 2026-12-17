use shop::Stock;

/// Named like a type of the driver.
struct Json(i64);

fn change(paid: i64, price: i64) -> i64 {
    paid - price
}

fn main() {
    let stock = Stock::new(1);
    drop(stock);
    drop(Json(1).0);
    println!("{}", change(5, 3));
    std::process::exit(1);
}
