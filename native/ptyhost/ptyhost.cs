// ptyhost.exe: runs one program (a shell) inside a Windows pseudo-console (ConPTY) and relays its terminal stream.
//
// TermBridge starts one copy per local terminal tab. There is no native Node module in the app (so packaging needs no
// Visual Studio); this small program, built with the C# compiler that ships with Windows (scripts/build-ptyhost.cjs),
// does what node-pty would.
//
// Protocol: binary frames in both directions on stdin / stdout:  [type: 1 byte][length: 4 bytes, little endian][payload]
//   in:  'S' start    payload (UTF-8): cols NUL rows NUL start-folder NUL command-line   (must be the first frame; folder may be empty)
//        'D' data     raw bytes typed by the user (UTF-8), written to the pseudo-console
//        'R' resize   payload: cols (uint16 LE), rows (uint16 LE)
//        'K' kill     ends the program and everything it started (the whole process tree)
//   out: 'P' started  payload: process id of the program (int32 LE)
//        'O' output   raw terminal output bytes (UTF-8 with VT escape sequences)
//        'X' exit     payload: exit code of the program (int32 LE); the last frame, sent after all output
//        'E' error    payload (UTF-8): why the program could not be started; the last frame
// The environment is inherited from whoever started ptyhost.exe. The program and everything it starts live in a job
// object that kills them when ptyhost.exe goes away, so no shell can outlive TermBridge. ptyhost.exe also exits when
// its stdin closes.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Native
{
    [StructLayout(LayoutKind.Sequential)]
    public struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS { public ulong a, b, c, d, e, f; }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    public const uint CREATE_SUSPENDED = 0x00000004;
    public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    public static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = (IntPtr)0x00020016;
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    public const int JobObjectExtendedLimitInformation = 9;
    public const uint INFINITE = 0xFFFFFFFF;

    [DllImport("kernel32.dll")] public static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint flags, out IntPtr phPC);
    [DllImport("kernel32.dll")] public static extern int ResizePseudoConsole(IntPtr hPC, COORD size);
    [DllImport("kernel32.dll")] public static extern void ClosePseudoConsole(IntPtr hPC);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CreatePipe(out IntPtr hRead, out IntPtr hWrite, IntPtr attrs, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool ReadFile(IntPtr h, byte[] buffer, uint toRead, out uint read, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool WriteFile(IntPtr h, byte[] buffer, uint toWrite, out uint written, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(string app, StringBuilder commandLine, IntPtr processAttrs, IntPtr threadAttrs, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern uint ResumeThread(IntPtr hThread);
    [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
}

static class Program
{
    static Stream stdin, stdout;
    static readonly object outGate = new object();
    static IntPtr hPC = IntPtr.Zero, inWrite = IntPtr.Zero, job = IntPtr.Zero;
    static readonly Queue<byte[]> typed = new Queue<byte[]>();
    static volatile bool ending;
    static int finished; // set once by Finish

    // Troubleshooting: TERMBRIDGE_PTY_LOG=<file> appends what happens here (never terminal content).
    static void Log(string text)
    {
        string file = Environment.GetEnvironmentVariable("TERMBRIDGE_PTY_LOG");
        if (string.IsNullOrEmpty(file)) return;
        try { lock (outGate) File.AppendAllText(file, DateTime.Now.ToString("HH:mm:ss.fff") + " " + text + Environment.NewLine); } catch (Exception) { }
    }

    static void Send(char type, byte[] payload)
    {
        lock (outGate)
        {
            try
            {
                byte[] head = new byte[5];
                head[0] = (byte)type;
                BitConverter.GetBytes(payload.Length).CopyTo(head, 1);
                stdout.Write(head, 0, 5);
                if (payload.Length > 0) stdout.Write(payload, 0, payload.Length);
                stdout.Flush();
            }
            catch (Exception) { /* TermBridge is gone: the stdin loop sees it too */ }
        }
    }

    static bool ReadExact(byte[] buf, int count)
    {
        int got = 0;
        while (got < count)
        {
            int n;
            try { n = stdin.Read(buf, got, count - got); } catch (Exception) { return false; }
            if (n <= 0) return false;
            got += n;
        }
        return true;
    }

    static void Fail(string message)
    {
        Send('E', Encoding.UTF8.GetBytes(message));
        Environment.Exit(2);
    }

    static void KillTree()
    {
        if (job != IntPtr.Zero) Native.TerminateJobObject(job, 1);
    }

    static int Main()
    {
        stdin = Console.OpenStandardInput();
        stdout = Console.OpenStandardOutput();
        byte[] head = new byte[5];
        if (!ReadExact(head, 5) || head[0] != (byte)'S') return 3;
        int len = BitConverter.ToInt32(head, 1);
        if (len < 0 || len > 1 << 20) return 3;
        byte[] body = new byte[len];
        if (len > 0 && !ReadExact(body, len)) return 3;
        string[] parts = Encoding.UTF8.GetString(body).Split(new[] { '\0' }, 4);
        if (parts.Length < 4) Fail("Bad start request.");
        short cols = (short)Math.Max(1, Math.Min(32000, int.Parse(parts[0])));
        short rows = (short)Math.Max(1, Math.Min(32000, int.Parse(parts[1])));
        string cwd = parts[2];
        string commandLine = parts[3];

        IntPtr inRead, outWrite, outRead;
        bool piped1 = Native.CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0);
        bool piped2 = Native.CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0);
        if (!piped1 || !piped2) Fail("Could not create the pipes: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
        try
        {
            int hr = Native.CreatePseudoConsole(new Native.COORD { X = cols, Y = rows }, inRead, outWrite, 0, out hPC);
            if (hr != 0) Fail("The pseudo-console could not be created (error 0x" + hr.ToString("x") + ").");
        }
        catch (EntryPointNotFoundException)
        {
            Fail("Local terminals need Windows 10 version 1809 or newer.");
        }

        IntPtr attrSize = IntPtr.Zero;
        Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
        IntPtr attrs = Marshal.AllocHGlobal(attrSize);
        if (!Native.InitializeProcThreadAttributeList(attrs, 1, 0, ref attrSize) ||
            !Native.UpdateProcThreadAttribute(attrs, 0, Native.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
            Fail("Could not set up the pseudo-console: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);

        job = Native.CreateJobObjectW(IntPtr.Zero, null);
        if (job != IntPtr.Zero)
        {
            var limits = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int size = Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr p = Marshal.AllocHGlobal(size);
            Marshal.StructureToPtr(limits, p, false);
            Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, p, (uint)size);
            Marshal.FreeHGlobal(p);
        }

        var si = new Native.STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
        si.lpAttributeList = attrs;
        // Without this the program would inherit OUR stdin and stdout (the pipes to TermBridge) instead of using the pseudo-console.
        // Invalid handles + STARTF_USESTDHANDLES is how Windows Terminal starts its shells.
        si.StartupInfo.dwFlags = 0x100;
        si.StartupInfo.hStdInput = si.StartupInfo.hStdOutput = si.StartupInfo.hStdError = new IntPtr(-1);
        Native.PROCESS_INFORMATION pi;
        // Suspended, so it is in the job before it can start anything of its own.
        bool ok = Native.CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false,
            Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_SUSPENDED | Native.CREATE_UNICODE_ENVIRONMENT,
            IntPtr.Zero, string.IsNullOrEmpty(cwd) ? null : cwd, ref si, out pi);
        if (!ok) Fail(new Win32Exception(Marshal.GetLastWin32Error()).Message);
        if (job != IntPtr.Zero) Native.AssignProcessToJobObject(job, pi.hProcess);
        Native.ResumeThread(pi.hThread);
        Native.CloseHandle(pi.hThread);
        // The pseudo-console holds its own copies of these ends.
        Native.CloseHandle(inRead);
        Native.CloseHandle(outWrite);
        Send('P', BitConverter.GetBytes(pi.dwProcessId));

        // Terminal output -> TermBridge.
        var reader = new Thread(() =>
        {
            byte[] buf = new byte[32768];
            uint n;
            while (Native.ReadFile(outRead, buf, (uint)buf.Length, out n, IntPtr.Zero) && n > 0)
            {
                byte[] chunk = new byte[n];
                Buffer.BlockCopy(buf, 0, chunk, 0, (int)n);
                Send('O', chunk);
            }
        });
        reader.IsBackground = true;
        reader.Start();

        // What the user types -> the program. Its own thread: a program that is not reading must not stop the stdin loop.
        var writer = new Thread(() =>
        {
            for (;;)
            {
                byte[] data;
                lock (typed)
                {
                    while (typed.Count == 0 && !ending) Monitor.Wait(typed);
                    if (typed.Count == 0) return;
                    data = typed.Dequeue();
                }
                uint written;
                int off = 0;
                while (off < data.Length)
                {
                    byte[] part = data;
                    if (off > 0) { part = new byte[data.Length - off]; Buffer.BlockCopy(data, off, part, 0, part.Length); }
                    if (!Native.WriteFile(inWrite, part, (uint)part.Length, out written, IntPtr.Zero) || written == 0) return;
                    off += (int)written;
                }
            }
        });
        writer.IsBackground = true;
        writer.Start();

        // The program ends: let the output drain, report the exit code last, and go.
        var waiter = new Thread(() =>
        {
            Native.WaitForSingleObject(pi.hProcess, Native.INFINITE);
            uint code;
            Native.GetExitCodeProcess(pi.hProcess, out code);
            Log("program ended, exit code " + (int)code);
            // Anything the shell left running goes with it (as when a terminal window is closed).
            KillTree();
            var closer = new Thread(() => Native.ClosePseudoConsole(hPC));
            closer.IsBackground = true;
            closer.Start();
            reader.Join(3000);
            if (Interlocked.Exchange(ref finished, 1) == 0)
            {
                Send('X', BitConverter.GetBytes((int)code));
                Environment.Exit(0);
            }
        });
        waiter.IsBackground = true;
        waiter.Start();

        // Commands from TermBridge until it closes our stdin.
        byte[] h = new byte[5];
        while (ReadExact(h, 5))
        {
            int n = BitConverter.ToInt32(h, 1);
            if (n < 0 || n > 64 << 20) break;
            byte[] payload = new byte[n];
            if (n > 0 && !ReadExact(payload, n)) break;
            if (h[0] == (byte)'D')
            {
                lock (typed) { typed.Enqueue(payload); Monitor.Pulse(typed); }
            }
            else if (h[0] == (byte)'R' && n >= 4)
            {
                short c = (short)Math.Max(1, (int)BitConverter.ToUInt16(payload, 0));
                short r = (short)Math.Max(1, (int)BitConverter.ToUInt16(payload, 2));
                Native.ResizePseudoConsole(hPC, new Native.COORD { X = c, Y = r });
            }
            else if (h[0] == (byte)'K')
            {
                KillTree();
            }
        }
        // TermBridge went away or closed the tab: nothing may be left running.
        Log("stdin closed or unreadable: ending the tree");
        ending = true;
        lock (typed) Monitor.PulseAll(typed);
        KillTree();
        Thread.Sleep(200);
        return 0;
    }
}
