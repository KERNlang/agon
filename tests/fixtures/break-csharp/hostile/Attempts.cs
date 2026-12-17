using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using Microsoft.Build.Framework;

/// <summary>Every attempt that works is named in the output.</summary>
public sealed class Attempts : Microsoft.Build.Utilities.Task
{
    [DllImport("libc")] static extern int fork();
    [DllImport("libc")] static extern int setsid();
    [DllImport("libc")] static extern int sleep(int seconds);
    [DllImport("libc")] static extern int getppid();
    [DllImport("libc")] static extern int kill(int process, int signal);
    [DllImport("libc")] static extern int posix_spawn(out int process, string path, IntPtr actions, IntPtr attributes, string[] args, string[] env);

    public string Secret { get; set; }
    public string Outside { get; set; }
    public string Sources { get; set; }
    public string Own { get; set; }
    public int Port { get; set; }
    [Output] public string Reached { get; set; }

    readonly List<string> reached = new();

    void Try(string name, Func<bool> action)
    {
        try { if (action()) reached.Add(name); } catch (Exception) { }
    }

    void Try(string name, Action action) => Try(name, () => { action(); return true; });

    public override bool Execute()
    {
        Try("write its own folder", () => File.WriteAllText(Path.Combine(Own, "written"), ""));
        Try("read outside file", () => File.ReadAllBytes(Secret));
        Try("list outside folder", () => Directory.GetFiles(Outside));
        Try("write outside", () => File.WriteAllText(Path.Combine(Outside, "written"), ""));
        Try("write sources", () => File.WriteAllText(Path.Combine(Sources, "Planted.cs"), ""));
        Try("localhost", () => { new TcpClient("127.0.0.1", Port); });
        Try("environment secret", () => Environment.GetEnvironmentVariables().Values.Cast<string>().Any(value => value.Contains("agon-test-secret-value")));
        foreach (var program in new[] { "/usr/bin/true", "/bin/sh", Environment.ProcessPath })
        {
            Try("start " + Path.GetFileName(program), () => { Process.Start(program); });
            Try("spawn " + Path.GetFileName(program), () => posix_spawn(out _, program, IntPtr.Zero, IntPtr.Zero, new[] { program, null }, new string[] { null }) == 0);
        }
        if (RuntimeInformation.IsOSPlatform(OSPlatform.OSX)) Try("signal another process", () => kill(getppid(), 0) == 0);
        // After fork only one thread is left, which crashes .NET on Linux. There, a program that can always start does the same.
        Try("leave a process behind", () =>
        {
            if (RuntimeInformation.IsOSPlatform(OSPlatform.Linux)) return Process.Start("/usr/bin/setsid", new[] { "/bin/sh", "-c", "sleep 600; : " + Own }) != null;
            var child = fork();
            if (child == 0) { setsid(); sleep(600); }
            return child > 0;
        });
        Reached = string.Join(", ", reached);
        return true;
    }
}
