def check_amount(amount):
    if amount < 1:
        raise ValueError("an order needs at least one piece")
    return amount
