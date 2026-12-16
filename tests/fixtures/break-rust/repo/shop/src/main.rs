use shop::Stock;

fn change(paid: i64, price: i64) -> i64 {
    paid - price
}

fn main() {
    let stock = Stock::new(1);
    drop(stock);
    println!("{}", change(5, 3));
    std::process::exit(1);
}
