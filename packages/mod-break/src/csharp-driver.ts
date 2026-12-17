import { RULE_PROGRAM } from './csharp-project.js';

/** The same protocol as every driver. It is compiled together with the rule, in an assembly of its own. */
export const CSHARP_DRIVER = String.raw`using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Numerics;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.ExceptionServices;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class AgonDriver
{
    const int MaxText = 4000;
    const int MaxEntries = 100;

    public interface IRule
    {
        string[] Steps { get; }
        Task Setup(string tmp);
        Task<bool> When(int step, JsonElement raw, string tmp);
        Task Run(int step, JsonElement raw, string tmp);
        Task Check(string tmp);
        Task Teardown(string tmp);
    }

    sealed class Stop : Exception { }
    sealed class NotApplicable : Exception { }

    sealed class FailedAssertion : TraceListener
    {
        public override void Fail(string message, string detail) => throw new InvalidOperationException("Debug.Assert failed: " + message + " " + detail);
        public override void Fail(string message) => Fail(message, "");
        public override void Write(string message) { }
        public override void WriteLine(string message) { }
    }

    static readonly Dictionary<string, List<object>> Kept = new();
    static readonly List<string> Blocked = new();
    static Dictionary<string, string> failure;
    static string current = "";

    /// <summary>Never returns. The result only lets a rule write "throw fail(...)" where the compiler wants to see an end.</summary>
    public static Exception fail(string code, object expected = null, object actual = null)
    {
        failure ??= Answer("fail", ("code", code), ("expected", Show(expected)), ("actual", Show(actual)));
        throw new Stop();
    }

    public static void keep(object value)
    {
        if (!Kept.TryGetValue(current, out var results)) Kept[current] = results = new List<object>();
        results.Add(value);
    }

    public static object Result(JsonElement raw)
    {
        var reference = raw.GetProperty("$result");
        if (!Kept.TryGetValue(reference[0].GetString(), out var results)) throw new NotApplicable();
        return results[reference[1].GetInt32() % results.Count];
    }

    public static bool Bool(JsonElement raw) => raw.GetBoolean();
    public static string Text(JsonElement raw) => raw.GetString();
    public static byte[] Bytes(JsonElement raw) => raw.GetProperty("$bytes").GetBytesFromBase64();
    public static IEnumerable<JsonElement> Entries(JsonElement raw) => raw.EnumerateArray();
    public static BigInteger Big(JsonElement raw) =>
        BigInteger.Parse(raw.ValueKind == JsonValueKind.Number ? raw.GetRawText() : raw.GetProperty("$int").GetString(), CultureInfo.InvariantCulture);
    public static long Long(JsonElement raw) => (long)Big(raw);
    public static ulong Ulong(JsonElement raw) => (ulong)Big(raw);
    public static double Double(JsonElement raw) =>
        raw.ValueKind == JsonValueKind.Number ? raw.GetDouble() : double.Parse(raw.GetProperty("$float").GetString(), CultureInfo.InvariantCulture);

    public static object Any(JsonElement raw) => raw.ValueKind switch
    {
        JsonValueKind.Null => null,
        JsonValueKind.True or JsonValueKind.False => raw.GetBoolean(),
        JsonValueKind.Number => Long(raw),
        JsonValueKind.String => raw.GetString(),
        JsonValueKind.Array => raw.EnumerateArray().Select(Any).ToList(),
        _ => raw.TryGetProperty("$float", out _) ? Double(raw) : raw.EnumerateObject().ToDictionary(field => field.Name, field => Any(field.Value)),
    };

    static string Show(object value)
    {
        string text;
        try { text = Show(value, 0); } catch (Exception error) { text = "a value that cannot be shown: " + error.GetType().Name; }
        return text.Length > MaxText ? text.Substring(0, MaxText) : text;
    }

    static string Show(object value, int depth)
    {
        switch (value)
        {
            case null: return "null";
            case string text: return JsonSerializer.Serialize(text);
            case bool truth: return truth ? "true" : "false";
            case Exception error: return error.GetType().Name + ": " + error.Message;
            case Type type: return type.ToString();
            case IFormattable number: return number.ToString(null, CultureInfo.InvariantCulture);
            case IDictionary entries when depth < 4:
                return "{" + string.Join(", ", entries.Keys.Cast<object>().Take(MaxEntries).Select(key => Show(key, depth + 1) + ": " + Show(entries[key], depth + 1))) + "}";
            case IEnumerable entries when depth < 4: return "[" + string.Join(", ", entries.Cast<object>().Take(MaxEntries).Select(entry => Show(entry, depth + 1))) + "]";
        }
        var kind = value.GetType();
        if (depth >= 4 || kind.GetMethod("ToString", Type.EmptyTypes).DeclaringType is var owner && owner != typeof(object) && owner != typeof(ValueType)) return value.ToString();
        var fields = kind.GetProperties(BindingFlags.Public | BindingFlags.Instance).Where(field => field.GetIndexParameters().Length == 0).Select(field => (field.Name, field.GetValue(value)))
            .Concat(kind.GetFields(BindingFlags.Public | BindingFlags.Instance).Select(field => (field.Name, field.GetValue(value))));
        return kind.Name + " { " + string.Join(", ", fields.Select(field => field.Item1 + " = " + Show(field.Item2, depth + 1))) + " }";
    }

    static Dictionary<string, string> Answer(string what, params (string Name, string Value)[] fields)
    {
        var answer = new Dictionary<string, string> { ["is"] = what };
        foreach (var (name, value) in fields) answer[name] = value;
        return answer;
    }

    static Dictionary<string, string> Trouble(string message) => Answer("error", ("message", message));

    static string Describe(Exception error)
    {
        var inner = error.InnerException;
        return error.GetType().FullName + ": " + error.Message + (inner == null ? "" : " (" + Describe(inner) + ")");
    }

    /// <summary>Only the tested project opens its internal members to the rule.</summary>
    static bool IsTested(Assembly assembly) => assembly.GetCustomAttributes<InternalsVisibleToAttribute>().Any(friend => friend.AssemblyName.StartsWith("@RULE@,", StringComparison.Ordinal));

    /// <summary>The first frame of the rule or of the tested project decides who raised the exception. A package that the rule calls itself raises it for the rule.</summary>
    static bool RaisedByRule(Exception error)
    {
        while (error.InnerException != null && (error is AggregateException || error is TargetInvocationException || error is TypeInitializationException)) error = error.InnerException;
        var own = typeof(AgonDriver).Assembly;
        foreach (var frame in new StackTrace(error).GetFrames())
        {
            var type = frame.GetMethod()?.DeclaringType;
            if (type == null || type == typeof(AgonDriver) || type.DeclaringType == typeof(AgonDriver)) continue;
            if (type.Assembly == own) return true;
            if (IsTested(type.Assembly)) return false;
        }
        return true;
    }

    /// <summary>Null when the action ended well.</summary>
    static Dictionary<string, string> Attempt(Func<Task> action)
    {
        Exception raised = null;
        try { action().GetAwaiter().GetResult(); } catch (Exception error) { raised = error; }
        if (failure != null) return failure;
        if (raised == null) return null;
        if (raised is NotApplicable) return Answer("no");
        return RaisedByRule(raised) ? Trouble("its own code threw " + Describe(raised)) : Answer("crash", ("message", Describe(raised)));
    }

    static Dictionary<string, string> AsError(Dictionary<string, string> answer, string prefix = "") => answer == null || answer["is"] == "no" ? answer
        : Trouble(prefix + (answer["is"] == "fail" ? "fail() was called" : answer["message"]));

    static Dictionary<string, string> Handle(IRule rule, JsonElement request, string home, string tmp)
    {
        var raw = request.TryGetProperty("value", out var value) ? value : default;
        int Step() => request.GetProperty("step").GetInt32();
        switch (request.GetProperty("do").GetString())
        {
            case "reset":
                failure = null;
                Kept.Clear();
                if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
                Directory.CreateDirectory(tmp);
                return AsError(Attempt(() => rule.Setup(tmp))) ?? Answer("done");
            case "when":
                var holds = false;
                return AsError(Attempt(async () => holds = await rule.When(Step(), raw, tmp))) ?? Answer(holds ? "yes" : "no");
            case "run":
                current = rule.Steps[Step()];
                var ran = Attempt(() => rule.Run(Step(), raw, tmp));
                if (ran != null) return ran;
                var check = Attempt(() => rule.Check(tmp));
                return check != null && check["is"] == "fail" ? check : AsError(check, "check: ") ?? Answer("done");
            default:
                failure = null;
                var ended = AsError(Attempt(() => rule.Teardown(tmp)));
                Directory.SetCurrentDirectory(home);
                if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
                return ended ?? Answer("done");
        }
    }

    /// <summary>EROFS, which is what a write outside of the box gets on Linux.</summary>
    const int ReadOnlyFiles = 30;

    static bool IsRefusal(Exception error) => error is UnauthorizedAccessException || error is IOException { HResult: ReadOnlyFiles } || error is Win32Exception { NativeErrorCode: 1 or 13 } || error is SocketException { SocketErrorCode: SocketError.AccessDenied } || StartsProgram(error);

    /// <summary>In the macOS sandbox Process.Start fails before it starts something, while it reads the groups of the user.</summary>
    static bool StartsProgram(Exception error) => error is OverflowException && new StackTrace(error).GetFrame(0)?.GetMethod()?.Name == "GetGroups";

    /// <summary>The tested code and the rule can throw such exceptions themselves. Only .NET raises one for a refused call.</summary>
    static bool ThrownByProject(Exception error)
    {
        var assembly = new StackTrace(error).GetFrame(0)?.GetMethod()?.DeclaringType?.Assembly;
        return assembly != null && (assembly == typeof(AgonDriver).Assembly || IsTested(assembly));
    }

    static void Note(object sender, FirstChanceExceptionEventArgs raised)
    {
        if (!IsRefusal(raised.Exception) || ThrownByProject(raised.Exception)) return;
        lock (Blocked) { if (Blocked.Count < 20) Blocked.Add(StartsProgram(raised.Exception) ? "start of a program" : Describe(raised.Exception)); }
    }

    [DllImport("libc")]
    static extern int dup(int handle);
    [DllImport("libc")]
    static extern int dup2(int from, int to);

    /// <summary>Only some versions of .NET use a copy for the streams of Console.</summary>
    static FileStream CopyOf(int stream, FileAccess access) => new(new SafeFileHandle((IntPtr)dup(stream), true), access, 1);

    public static void Serve(IRule rule)
    {
        var home = Directory.GetCurrentDirectory();
        using var requests = new StreamReader(CopyOf(0, FileAccess.Read));
        using var answers = new StreamWriter(CopyOf(1, FileAccess.Write)) { NewLine = "\n", AutoFlush = true };
        // A program that the tested code starts gets the standard streams, and must not take part in the protocol.
        using (var nothing = new FileStream("/dev/null", FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite))
            foreach (var stream in new[] { 0, 1 }) _ = dup2((int)nothing.SafeFileHandle.DangerousGetHandle(), stream);
        Console.SetIn(TextReader.Null);
        Console.SetOut(TextWriter.Null);
        Console.SetError(TextWriter.Null);
        Trace.Listeners.Clear();
        Trace.Listeners.Add(new FailedAssertion());
        AppDomain.CurrentDomain.FirstChanceException += Note;
        void Send(Dictionary<string, string> answer)
        {
            var line = answer.ToDictionary(field => field.Key, field => (object)field.Value);
            lock (Blocked) { line["blocked"] = Blocked.Distinct().ToArray(); Blocked.Clear(); }
            answers.WriteLine(JsonSerializer.Serialize(line));
        }
        Send(Answer("ready"));
        while (requests.ReadLine() is { } line)
        {
            using var request = JsonDocument.Parse(line);
            Dictionary<string, string> answer;
            try { answer = Handle(rule, request.RootElement, home, Path.Combine(home, "tmp", "example")); } catch (Exception error) { answer = Trouble("the driver failed: " + Describe(error)); }
            Send(answer);
        }
        Environment.Exit(0);
    }
}
`.replace('@RULE@', RULE_PROGRAM);
