import asyncio

from ._orders import check_amount


class OutOfStock(Exception):
    pass


class Stock:
    """Pieces are free until an order holds them. Every piece stays counted."""

    def __init__(self, pieces):
        self.free = pieces
        self.held = {}

    def hold(self, order, amount):
        if check_amount(amount) > self.free:
            raise OutOfStock(order)
        before = self.held.get(order, 0)
        self.free, self.held[order] = self.free - amount, before + amount

    def release(self, order):
        self.free += self.held.pop(order, 0)

    async def ship(self, order):
        await asyncio.sleep(0)
        return self.held.pop(order, 0)
