// serialhost.exe: opens one COM port (System.IO.Ports) and relays its bytes, or lists the COM ports of this PC.
//
// TermBridge starts one copy per serial tab (and one short-lived copy to fill the host editor's port list). There is no
// native Node module in the app; this small program, built with the C# compiler that ships with Windows
// (scripts/build-serialhost.cjs), does what the "serialport" npm package would.
//
// Protocol: binary frames in both directions on stdin / stdout:  [type: 1 byte][length: 4 bytes, little endian][payload]
//   in:  'S' open     payload (UTF-8, NUL separated): port, baud, data bits, parity, stop bits, flow
//                     parity: none|odd|even|mark|space   stop bits: 1|1.5|2   flow: none|rtscts|xonxoff   (must be the first frame, or 'L')
//        'D' data     raw bytes typed by the user, written to the port
//        'B' break    1 byte: 1 = hold the line in break, 0 = release
//        'T' DTR      1 byte: 1 = on, 0 = off
//        'R' RTS      1 byte: 1 = on, 0 = off (refused while RTS/CTS flow control owns the line)
//        'L' list     asks for the list of COM ports instead of opening one; answered with two 'L' frames, then the program ends
//        'U' unplug   TEST MODE ONLY: makes the fake port report "device removed"
//        'K' close    closes the port and ends the program
//   out: 'A' opened   payload: the settings the port really has (same layout as 'S'); sent once, before any data
//        'O' output    raw bytes received from the port
//        'M' line      text "break=1", "dtr=0", "rts=1", "rts=locked": a break / DTR / RTS request was carried out (or refused)
//        'L' ports     lines "COM3<TAB>friendly name" (name empty when unknown). The first frame has the names only (instant),
//                      the second the friendly names from WMI (can take seconds)
//        'E' error     payload "kind NUL detail"; kind is busy | missing | settings | other; the last frame
//        'X' closed    payload "removed" (the device went away) or "closed"; the last frame
//
// TEST MODE: with the environment variable TERMBRIDGE_TEST_SERIAL=loopback no real port is touched: opening works for any COM name
// (COM98 answers "busy", COM99 "missing"), whatever is written comes back, break/DTR/RTS requests are only acknowledged with 'M', 'U' makes
// the port vanish, and the port list is a fixed fake one. The tests of TermBridge use it; real use never sets it.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Ports;
using System.Management;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

abstract class Dev
{
    public abstract int Available { get; }
    public abstract int Read(byte[] buf, int count);
    public abstract void Write(byte[] data);
    public abstract void SetBreak(bool on);
    public abstract void SetDtr(bool on);
    /// <summary>False when the line cannot be switched by hand (hardware flow control owns RTS).</summary>
    public abstract bool SetRts(bool on);
    /// <summary>True once the device has gone away.</summary>
    public abstract bool Gone { get; }
    public abstract void Close();
    public string Applied = "";
}

class RealDev : Dev
{
    readonly SerialPort port;
    readonly bool rtsOwned;

    public RealDev(string name, int baud, int dataBits, Parity parity, StopBits stop, Handshake flow)
    {
        port = new SerialPort(name, baud, parity, dataBits, stop);
        port.Handshake = flow;
        port.WriteTimeout = 5000;
        port.ReadBufferSize = 1 << 16;
        port.Open();
        rtsOwned = flow == Handshake.RequestToSend || flow == Handshake.RequestToSendXOnXOff;
        // Like PuTTY: the control lines start asserted, because many devices wait for them.
        port.DtrEnable = true;
        if (!rtsOwned) port.RtsEnable = true;
        Applied = string.Join("\0", new[] {
            port.PortName, port.BaudRate.ToString(), port.DataBits.ToString(), port.Parity.ToString().ToLowerInvariant(),
            port.StopBits == StopBits.OnePointFive ? "1.5" : port.StopBits == StopBits.Two ? "2" : "1",
            port.Handshake == Handshake.RequestToSend ? "rtscts" : port.Handshake == Handshake.XOnXOff ? "xonxoff" : "none" });
    }

    public override int Available { get { return port.BytesToRead; } }
    public override int Read(byte[] buf, int count) { return port.Read(buf, 0, Math.Min(count, buf.Length)); }
    public override void Write(byte[] data) { port.Write(data, 0, data.Length); }
    public override void SetBreak(bool on) { port.BreakState = on; }
    public override void SetDtr(bool on) { port.DtrEnable = on; }
    public override bool SetRts(bool on)
    {
        if (rtsOwned) return false;
        port.RtsEnable = on;
        return true;
    }

    DateTime lastNames = DateTime.MinValue;
    int missing;
    public override bool Gone
    {
        get
        {
            try
            {
                if (!port.IsOpen) return true;
                port.CtsHolding.ToString(); // throws once the device is unplugged
                // A USB adapter also disappears from the list of ports; ask twice in a row so one odd answer does not count.
                if ((DateTime.UtcNow - lastNames).TotalMilliseconds >= 1000)
                {
                    lastNames = DateTime.UtcNow;
                    missing = Array.IndexOf(SerialPort.GetPortNames(), port.PortName) < 0 ? missing + 1 : 0;
                    if (missing >= 2) return true;
                }
                return false;
            }
            catch (Exception) { return true; }
        }
    }

    public override void Close()
    {
        try { port.BreakState = false; } catch (Exception) { }
        try { port.DiscardInBuffer(); } catch (Exception) { }
        try { port.Close(); } catch (Exception) { }
    }
}

class LoopDev : Dev
{
    readonly Queue<byte> inbox = new Queue<byte>();
    volatile bool gone;

    readonly bool rtsOwned;

    public LoopDev(string applied, bool rtsOwned) { Applied = applied; this.rtsOwned = rtsOwned; }
    public void Unplug() { gone = true; }

    public override int Available { get { lock (inbox) return inbox.Count; } }
    public override int Read(byte[] buf, int count)
    {
        lock (inbox)
        {
            int n = 0;
            while (n < count && n < buf.Length && inbox.Count > 0) buf[n++] = inbox.Dequeue();
            return n;
        }
    }
    public override void Write(byte[] data) { lock (inbox) foreach (byte b in data) inbox.Enqueue(b); }
    public override void SetBreak(bool on) { }
    public override void SetDtr(bool on) { }
    public override bool SetRts(bool on) { return !rtsOwned; }
    public override bool Gone { get { return gone; } }
    public override void Close() { }
}

static class Program
{
    static Stream stdin, stdout;
    static readonly object outGate = new object();
    static readonly bool loopback = Environment.GetEnvironmentVariable("TERMBRIDGE_TEST_SERIAL") == "loopback";
    static readonly Regex ComName = new Regex(@"^COM([0-9]{1,3})$", RegexOptions.IgnoreCase);
    static Dev dev;
    static int finished; // set once by Finish
    static volatile bool ending;
    static readonly Queue<byte[]> typed = new Queue<byte[]>();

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

    static void SendText(char type, string text) { Send(type, Encoding.UTF8.GetBytes(text)); }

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

    /// <summary>Ends the program after sending the last frame; only the first call counts.</summary>
    static void Finish(char type, string text)
    {
        if (Interlocked.Exchange(ref finished, 1) != 0) return;
        ending = true;
        SendText(type, text);
        Dev d = dev;
        if (d != null) d.Close();
        Environment.Exit(type == 'E' ? 2 : 0);
    }

    static string[] PortNames()
    {
        List<string> names = new List<string>();
        try { foreach (string n in SerialPort.GetPortNames()) { Match m = ComName.Match(n.Trim()); if (m.Success) names.Add("COM" + m.Groups[1].Value); } }
        catch (Exception) { }
        names.Sort((a, b) => int.Parse(a.Substring(3)).CompareTo(int.Parse(b.Substring(3))));
        return names.ToArray();
    }

    static void List()
    {
        if (loopback)
        {
            string fake = "COM91\tTest serial port A\nCOM92\tTest serial port B\nCOM93\tUSB Serial Port (test)";
            SendText('L', "COM91\t\nCOM92\t\nCOM93\t");
            SendText('L', fake);
            return;
        }
        string[] names = PortNames();
        StringBuilder first = new StringBuilder();
        foreach (string n in names) first.Append(n).Append("\t\n");
        SendText('L', first.ToString().TrimEnd('\n'));
        // The friendly names ("USB Serial Port (COM3)") come from WMI, which can be slow.
        Dictionary<string, string> friendly = new Dictionary<string, string>();
        try
        {
            using (ManagementObjectSearcher s = new ManagementObjectSearcher("SELECT Name FROM Win32_PnPEntity WHERE Name LIKE '%(COM%'"))
            {
                foreach (ManagementBaseObject o in s.Get())
                {
                    string name = o["Name"] as string;
                    if (name == null) continue;
                    Match m = Regex.Match(name, @"^(.*?)\s*\((COM[0-9]{1,3})\)\s*$", RegexOptions.IgnoreCase);
                    if (m.Success) friendly["COM" + m.Groups[2].Value.Substring(3)] = m.Groups[1].Value.Trim();
                }
            }
        }
        catch (Exception) { }
        StringBuilder second = new StringBuilder();
        foreach (string n in names)
        {
            string label;
            friendly.TryGetValue(n, out label);
            second.Append(n).Append('\t').Append(label ?? "").Append('\n');
        }
        SendText('L', second.ToString().TrimEnd('\n'));
    }

    static void Open(string[] p)
    {
        Match m = p.Length >= 6 ? ComName.Match(p[0].Trim()) : null;
        int baud, bits;
        if (m == null || !m.Success || !int.TryParse(p[1], out baud) || !int.TryParse(p[2], out bits)) { Finish('E', "other\0Bad open request."); return; }
        string name = "COM" + m.Groups[1].Value;
        Parity parity;
        switch (p[3]) { case "odd": parity = Parity.Odd; break; case "even": parity = Parity.Even; break; case "mark": parity = Parity.Mark; break; case "space": parity = Parity.Space; break; default: parity = Parity.None; break; }
        StopBits stop = p[4] == "2" ? StopBits.Two : p[4] == "1.5" ? StopBits.OnePointFive : StopBits.One;
        Handshake flow = p[5] == "rtscts" ? Handshake.RequestToSend : p[5] == "xonxoff" ? Handshake.XOnXOff : Handshake.None;
        try
        {
            if (loopback)
            {
                if (name == "COM98") { Finish('E', "busy\0test"); return; }
                if (name == "COM99") { Finish('E', "missing\0test"); return; }
                dev = new LoopDev(string.Join("\0", new[] { name, baud.ToString(), bits.ToString(), parity.ToString().ToLowerInvariant(), stop == StopBits.OnePointFive ? "1.5" : stop == StopBits.Two ? "2" : "1", flow == Handshake.RequestToSend ? "rtscts" : flow == Handshake.XOnXOff ? "xonxoff" : "none" }), flow == Handshake.RequestToSend);
            }
            else
            {
                if (Array.IndexOf(PortNames(), name) < 0) { Finish('E', "missing\0not in the list of ports"); return; }
                dev = new RealDev(name, baud, bits, parity, stop, flow);
            }
        }
        catch (UnauthorizedAccessException) { Finish('E', "busy\0access denied"); return; }
        catch (ArgumentException e) { Finish('E', "settings\0" + e.Message); return; }
        catch (FileNotFoundException) { Finish('E', "missing\0file not found"); return; }
        catch (IOException e)
        {
            // Windows says "the parameter is incorrect" for settings the driver refuses, "does not exist" for a vanished port.
            string msg = e.Message ?? "";
            Finish('E', (msg.IndexOf("does not exist", StringComparison.OrdinalIgnoreCase) >= 0 ? "missing" : msg.IndexOf("parameter", StringComparison.OrdinalIgnoreCase) >= 0 ? "settings" : "other") + "\0" + msg);
            return;
        }
        catch (Exception e) { Finish('E', "other\0" + e.Message); return; }

        SendText('A', dev.Applied);
        Thread reader = new Thread(ReadLoop);
        reader.IsBackground = true;
        reader.Start();
        Thread writer = new Thread(WriteLoop);
        writer.IsBackground = true;
        writer.Start();
    }

    static void ReadLoop()
    {
        byte[] buf = new byte[8192];
        try
        {
            while (!ending)
            {
                if (dev.Gone) { Finish('X', "removed"); return; }
                int avail = dev.Available;
                if (avail <= 0) { Thread.Sleep(3); continue; }
                int n = dev.Read(buf, avail);
                if (n > 0)
                {
                    byte[] chunk = new byte[n];
                    Buffer.BlockCopy(buf, 0, chunk, 0, n);
                    Send('O', chunk);
                }
            }
        }
        catch (Exception) { if (!ending) Finish('X', "removed"); }
    }

    static void WriteLoop()
    {
        try
        {
            while (!ending)
            {
                byte[] data;
                lock (typed)
                {
                    while (typed.Count == 0 && !ending) Monitor.Wait(typed);
                    if (ending) return;
                    data = typed.Dequeue();
                }
                dev.Write(data);
            }
        }
        catch (Exception) { if (!ending) Finish('X', "removed"); }
    }

    static int Main()
    {
        stdin = Console.OpenStandardInput();
        stdout = Console.OpenStandardOutput();
        byte[] h = new byte[5];
        bool first = true;
        while (ReadExact(h, 5))
        {
            int n = BitConverter.ToInt32(h, 1);
            if (n < 0 || n > 64 << 20) break;
            byte[] payload = new byte[n];
            if (n > 0 && !ReadExact(payload, n)) break;
            char type = (char)h[0];
            if (first)
            {
                first = false;
                if (type == 'L') { List(); return 0; }
                if (type != 'S') return 3;
                Open(Encoding.UTF8.GetString(payload).Split('\0'));
                continue;
            }
            Dev d = dev;
            if (d == null) continue;
            try
            {
                if (type == 'D') { lock (typed) { typed.Enqueue(payload); Monitor.Pulse(typed); } }
                else if (type == 'B' && n >= 1) { d.SetBreak(payload[0] != 0); SendText('M', "break=" + (payload[0] != 0 ? "1" : "0")); }
                else if (type == 'T' && n >= 1) { d.SetDtr(payload[0] != 0); SendText('M', "dtr=" + (payload[0] != 0 ? "1" : "0")); }
                else if (type == 'R' && n >= 1) { SendText('M', d.SetRts(payload[0] != 0) ? "rts=" + (payload[0] != 0 ? "1" : "0") : "rts=locked"); }
                else if (type == 'U' && loopback && d is LoopDev) ((LoopDev)d).Unplug();
                else if (type == 'K') break;
            }
            catch (Exception) { Finish('X', "removed"); }
        }
        // TermBridge went away or closed the tab: the port must not stay open.
        ending = true;
        lock (typed) Monitor.PulseAll(typed);
        Dev last = dev;
        if (last != null && Interlocked.Exchange(ref finished, 1) == 0) last.Close();
        Thread.Sleep(100);
        return 0;
    }
}
