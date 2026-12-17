using System.Diagnostics;
using Orders;

namespace Shop;

/// <summary>Fewer pieces are free than wanted.</summary>
public sealed class OutOfStockException : Exception { }

/// <summary>Holds pieces for orders. Every piece is free, held by an order, or shipped.</summary>
internal sealed class Stock
{
    internal long Free;
    internal readonly Dictionary<string, long> Held = new();

    public Stock(long pieces)
    {
        Free = pieces;
    }

    /// <summary>Keeps pieces for an order.</summary>
    public async Task Hold(string order, long amount)
    {
        await Task.Yield();
        if (!Amounts.Valid(amount) || amount > Free)
        {
            throw new OutOfStockException();
        }
        Free -= amount;
        Held[order] = Held.TryGetValue(order, out var held) ? held + amount : amount;
    }

    /// <summary>Frees all pieces of an order.</summary>
    public void Release(string order)
    {
        Held.Remove(order, out var amount);
        Free += amount;
        Debug.Assert(Free >= 0, "pieces are missing");
    }

    /// <summary>The order that holds the most pieces.</summary>
    public string Largest() => Held.OrderByDescending(entry => entry.Value).First().Key;
}
