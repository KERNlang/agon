namespace Orders
{
    public static class Amounts
    {
        public static bool Valid(long amount) => amount > 0 && amount <= 100;
        public static long Parse(string text) => long.Parse(text);
    }
}
