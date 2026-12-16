namespace Orders
{
    public static class Amounts
    {
        public static bool Valid(long amount) => amount > 0 && amount <= 100;
    }
}
