// rdphost.exe: shows one RDP session in a borderless window kept over a TermBridge pane.
//
// TermBridge starts one copy per RDP tab:   rdphost.exe <parent window handle>
// It hosts Windows' own Remote Desktop control (mstscax.dll, the one mstsc.exe uses), so
// sign-in security (NLA), clipboard and resizing behave as they do in mstsc.
//
// The window is *owned* by the TermBridge window, not a child of it: it stays directly above
// TermBridge, minimises with it and follows it when it moves, but the two processes keep
// separate input queues. (As a cross-process child window the control froze: its events never
// arrived and it was drawn under Chromium's own windows.) Rectangles from TermBridge are in
// the TermBridge window's client coordinates, in physical pixels.
//
// Commands arrive on stdin and events leave on stdout, one JSON object per line.
//   in:  {"cmd":"connect","server":..,"port":..,"username":..,"domain":..,"password":..,
//         "x":..,"y":..,"width":..,"height":..,"scale":100}
//        {"cmd":"bounds","x":..,"y":..,"width":..,"height":..}   {"cmd":"hide"}   {"cmd":"focus"}
//        {"cmd":"record","on":true|false}   while a video of this session is recorded, "hide" parks the window off the screen
//        (still shown, so Windows keeps drawing it and the recording keeps getting pictures) instead of hiding it.
//        {"cmd":"owner","hwnd":".."}   the tab moved to another TermBridge window: the session window
//        is re-owned by it (handle as a decimal string) and hidden until the next "bounds". The
//        connection is not touched.
//   out: {"event":"window","message":"<handle of the session window, decimal>"}  {"event":"ready"}  {"event":"connected"}  {"event":"focus"}
//        {"event":"disconnected","message":".."}  {"event":"error","message":".."}
//        {"event":"owner","message":"<handle of the window that now owns the session window>"}
// The process exits when stdin closes, so it can never outlive TermBridge.
//
// Troubleshooting: set TERMBRIDGE_RDP_LOG to a file path and every command, event and error is
// appended to it. A parent handle of 0 shows the session in a window of its own instead.
//
// Built with the C# compiler that ships with Windows (see scripts/build-rdphost.cjs); the
// control is driven late-bound, so no SDK or interop assembly is needed.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class Trace
{
    static readonly string file = Environment.GetEnvironmentVariable("TERMBRIDGE_RDP_LOG");
    static readonly DateTime start = DateTime.UtcNow;
    static readonly object gate = new object();

    public static void Log(string text)
    {
        if (string.IsNullOrEmpty(file)) return;
        try
        {
            lock (gate)
            {
                File.AppendAllText(file, string.Format("{0,7:0.000} [{1}] {2}\r\n",
                    (DateTime.UtcNow - start).TotalSeconds, Thread.CurrentThread.ManagedThreadId, text));
            }
        }
        catch (Exception) { }
    }
}

[ComVisible(true)]
[InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
[Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6")]
public interface IMsTscAxEvents
{
    [DispId(2)] void OnConnected();
    [DispId(3)] void OnLoginComplete();
    [DispId(4)] void OnDisconnected(int discReason);
    [DispId(10)] void OnFatalError(int errorCode);
}

[ComImport]
[Guid("302D8188-0052-4807-806A-362B628F9AC5")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMsRdpExtendedSettings
{
    void put_Property([MarshalAs(UnmanagedType.BStr)] string name, [In] ref object value);
    [return: MarshalAs(UnmanagedType.Struct)]
    object get_Property([MarshalAs(UnmanagedType.BStr)] string name);
}

[ComVisible(true)]
[ClassInterface(ClassInterfaceType.None)]
public class EventSink : IMsTscAxEvents
{
    readonly RdpHostApp app;
    public EventSink(RdpHostApp app) { this.app = app; }
    public void OnConnected() { Trace.Log("event OnConnected"); }
    public void OnLoginComplete() { Trace.Log("event OnLoginComplete"); app.Connected(); }
    public void OnDisconnected(int discReason) { Trace.Log("event OnDisconnected " + discReason); app.Disconnected(discReason); }
    public void OnFatalError(int errorCode) { Trace.Log("event OnFatalError " + errorCode); app.Emit("error", "Remote Desktop reported fatal error " + errorCode + "."); }
}

/// <summary>The Remote Desktop ActiveX control (MsRdpClient9NotSafeForScripting).</summary>
public class RdpControl : AxHost
{
    readonly EventSink sink;
    ConnectionPointCookie cookie;

    public RdpControl(EventSink sink) : base("8b918b82-7985-4c24-89df-c33ad2bbfbcd")
    {
        this.sink = sink;
    }

    public object Ocx { get { return GetOcx(); } }

    protected override void CreateSink()
    {
        try
        {
            cookie = new ConnectionPointCookie(GetOcx(), sink, typeof(IMsTscAxEvents));
            Trace.Log("event sink connected");
        }
        catch (Exception e) { Trace.Log("event sink FAILED: " + e); }
    }

    protected override void DetachSink()
    {
        try { if (cookie != null) cookie.Disconnect(); }
        catch (Exception) { }
        cookie = null;
    }
}

/// <summary>A borderless window, owned by the TermBridge window, that carries the control.</summary>
public class HostWindow : ContainerControl
{
    const int WS_POPUP = unchecked((int)0x80000000), WS_CLIPCHILDREN = 0x02000000;
    const int WS_EX_TOOLWINDOW = 0x00000080;
    const int WM_PARENTNOTIFY = 0x0210, WM_MOUSEACTIVATE = 0x0021;
    readonly IntPtr parent;
    public Action Clicked;

    public HostWindow(IntPtr parent)
    {
        this.parent = parent;
        BackColor = Color.FromArgb(0x14, 0x16, 0x1b);
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            if (parent == IntPtr.Zero)
            {
                // Stand-alone (troubleshooting): an ordinary top-level window.
                cp.Style = 0x00CF0000 | WS_CLIPCHILDREN; // WS_OVERLAPPEDWINDOW
                cp.Caption = "rdphost";
                return cp;
            }
            // For a window that is not WS_CHILD, the "parent" given here becomes its owner.
            cp.Parent = parent;
            cp.Style = WS_POPUP | WS_CLIPCHILDREN;
            // No taskbar button: the session belongs to the TermBridge window.
            cp.ExStyle = WS_EX_TOOLWINDOW;
            return cp;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if ((m.Msg == WM_PARENTNOTIFY && IsButtonDown(m.WParam.ToInt64() & 0xffff)) || m.Msg == WM_MOUSEACTIVATE)
        {
            if (Clicked != null) Clicked();
        }
        base.WndProc(ref m);
    }

    static bool IsButtonDown(long msg)
    {
        return msg == 0x0201 || msg == 0x0204 || msg == 0x0207;
    }
}

public class RdpHostApp : IMessageFilter
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr64(IntPtr hwnd, int index, IntPtr value);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] static extern int SetWindowLong32(IntPtr hwnd, int index, int value);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    const int GWLP_HWNDPARENT = -8;
    const uint GW_OWNER = 4;
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

    const uint SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010, SWP_SHOWWINDOW = 0x0040;
    static readonly IntPtr HWND_TOP = IntPtr.Zero;

    readonly object outLock = new object();
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    /** The TermBridge window that owns the session window. Changes when the tab moves to another window. */
    IntPtr parent;
    HostWindow host;
    RdpControl rdp;
    System.Windows.Forms.Timer resizeTimer;
    System.Windows.Forms.Timer followTimer;
    System.Windows.Forms.Timer parkTimer;
    /** Where the window was last put, in screen pixels. */
    Rectangle placed;
    bool connected, finished, shown, recording;
    Rectangle bounds;
    int scale = 100;
    DateTime lastFocus = DateTime.MinValue;

    RdpHostApp(IntPtr parent) { this.parent = parent; }

    [STAThread]
    static int Main(string[] args)
    {
        // Per-monitor DPI awareness, so the pixel rectangles TermBridge sends mean real pixels.
        try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
        catch (Exception) { try { SetProcessDPIAware(); } catch (Exception) { } }

        long handle;
        Trace.Log("start " + string.Join(" ", args));
        if (args.Length < 1 || !long.TryParse(args[0], out handle) || (handle != 0 && !IsWindow(new IntPtr(handle))))
        {
            Console.Error.WriteLine("usage: rdphost <parent window handle>");
            return 2;
        }
        Application.EnableVisualStyles();
        RdpHostApp app = new RdpHostApp(new IntPtr(handle));
        // Whatever goes wrong later, tell TermBridge why instead of showing a crash dialog.
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += delegate (object s, ThreadExceptionEventArgs e) { app.Emit("error", "Remote Desktop failed: " + e.Exception.Message); };
        AppDomain.CurrentDomain.UnhandledException += delegate (object s, UnhandledExceptionEventArgs e)
        {
            Exception ex = e.ExceptionObject as Exception;
            app.Emit("error", "Remote Desktop failed: " + (ex != null ? ex.Message : "unknown error"));
            Environment.Exit(1);
        };
        try
        {
            app.Start();
        }
        catch (Exception e)
        {
            app.Emit("error", "The Remote Desktop control could not be started: " + e.Message);
            return 1;
        }
        Application.Run();
        return 0;
    }

    void Start()
    {
        host = new HostWindow(parent);
        host.Bounds = new Rectangle(0, 0, 8, 8);
        host.Clicked = ReportFocus;
        rdp = new RdpControl(new EventSink(this));
        rdp.Dock = DockStyle.Fill;
        ((System.ComponentModel.ISupportInitialize)rdp).BeginInit();
        host.Controls.Add(rdp);
        ((System.ComponentModel.ISupportInitialize)rdp).EndInit();
        // Creates the window handles while still hidden: the control needs one before Connect.
        IntPtr unused = host.Handle;
        rdp.CreateControl();
        Emit("window", host.Handle.ToInt64().ToString());

        resizeTimer = new System.Windows.Forms.Timer();
        resizeTimer.Interval = 400;
        resizeTimer.Tick += delegate { resizeTimer.Stop(); MatchRemoteSize(); };
        parkTimer = new System.Windows.Forms.Timer();
        parkTimer.Interval = 450;
        parkTimer.Tick += delegate { parkTimer.Stop(); if (recording && !shown && host.Visible) { placed = Rectangle.Empty; ParkAway(); } };
        // Follows the TermBridge window when it moves, and ends when it is gone.
        followTimer = new System.Windows.Forms.Timer();
        followTimer.Interval = 30;
        followTimer.Tick += delegate { Follow(); };
        if (parent != IntPtr.Zero) followTimer.Start();
        Application.AddMessageFilter(this);

        Thread reader = new Thread(ReadCommands);
        reader.IsBackground = true;
        reader.Start();
        Emit("ready", null);
    }

    // ---------------------------------------------------------------- commands

    void ReadCommands()
    {
        try
        {
            StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            string line;
            while ((line = input.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                Dictionary<string, object> msg;
                try { msg = json.Deserialize<Dictionary<string, object>>(line); }
                catch (Exception e) { Trace.Log("bad command: " + e.Message); continue; }
                Trace.Log("command " + Str(msg, "cmd"));
                host.BeginInvoke((Action)delegate { Handle(msg); });
            }
        }
        catch (Exception) { }
        // stdin closed: TermBridge is gone or asked us to stop.
        Trace.Log("stdin closed");
        try { host.BeginInvoke((Action)Quit); }
        catch (Exception) { Environment.Exit(0); }
    }

    void Handle(Dictionary<string, object> msg)
    {
        try
        {
            switch (Str(msg, "cmd"))
            {
                case "connect": Connect(msg); break;
                case "bounds": SetBounds(RectOf(msg)); break;
                case "hide": Hide(); break;
                case "record": SetRecording(Str(msg, "on") == "True" || Str(msg, "on") == "true"); break;
                case "focus": Focus(); break;
                case "owner": SetOwner(Str(msg, "hwnd")); break;
                case "close": Quit(); break;
            }
        }
        catch (Exception e)
        {
            Exception inner = e.InnerException ?? e;
            Trace.Log("command " + Str(msg, "cmd") + " FAILED: " + e);
            if (Str(msg, "cmd") == "connect") Finish("Remote Desktop could not start the connection: " + inner.Message);
        }
    }

    void Connect(Dictionary<string, object> msg)
    {
        bounds = RectOf(msg);
        scale = Math.Max(100, Math.Min(500, Int(msg, "scale", 100)));
        dynamic ocx = rdp.Ocx;
        ocx.Server = Str(msg, "server");
        string user = Str(msg, "username"), domain = Str(msg, "domain"), password = Str(msg, "password");
        if (user.Length > 0) ocx.UserName = user;
        if (domain.Length > 0) ocx.Domain = domain;
        Size desktop = DesktopSize(bounds.Size);
        ocx.DesktopWidth = desktop.Width;
        ocx.DesktopHeight = desktop.Height;
        ocx.ColorDepth = 32;
        ocx.ConnectingText = "Connecting to " + Str(msg, "label") + "...";
        ocx.DisconnectedText = "Disconnected";

        dynamic adv = ocx.AdvancedSettings8;
        adv.RDPPort = Int(msg, "port", 3389);
        adv.SmartSizing = true;
        adv.EnableCredSspSupport = true;
        // 2 = ask the user when the server's certificate cannot be verified, as mstsc does.
        adv.AuthenticationLevel = 2;
        adv.RedirectClipboard = true;
        adv.DisplayConnectionBar = false;
        adv.GrabFocusOnConnect = false;
        adv.EnableAutoReconnect = true;
        if (password.Length > 0) adv.ClearTextPassword = password;

        // Tell the server how dense this screen is, so text is not tiny on high-DPI displays.
        try
        {
            IMsRdpExtendedSettings ext = (IMsRdpExtendedSettings)rdp.Ocx;
            object desktopScale = (uint)scale;
            object deviceScale = (uint)(scale >= 180 ? 180 : scale >= 140 ? 140 : 100);
            ext.put_Property("DesktopScaleFactor", ref desktopScale);
            ext.put_Property("DeviceScaleFactor", ref deviceScale);
        }
        catch (Exception) { }

        SetBounds(bounds);
        Trace.Log("Connect() to " + Str(msg, "server") + ":" + Int(msg, "port", 3389));
        ocx.Connect();
        Trace.Log("Connect() returned");
    }

    /// <summary>The remote desktop size for a pane: within the protocol's limits, even numbers.</summary>
    static Size DesktopSize(Size pane)
    {
        int w = Math.Max(640, Math.Min(8192, pane.Width)) & ~1;
        int h = Math.Max(480, Math.Min(8192, pane.Height)) & ~1;
        return new Size(w, h);
    }

    void SetBounds(Rectangle r)
    {
        if (r.Width < 1 || r.Height < 1) { Hide(); return; }
        bool resized = r.Size != bounds.Size;
        bounds = r;
        shown = true;
        placed = Rectangle.Empty;
        Follow();
        if (resized && connected) { resizeTimer.Stop(); resizeTimer.Start(); }
    }

    /** The pane's rectangle on screen: `bounds` is relative to the TermBridge window's client area. */
    Rectangle ScreenBounds()
    {
        if (parent == IntPtr.Zero) return bounds;
        POINT p = new POINT();
        p.X = bounds.X;
        p.Y = bounds.Y;
        ClientToScreen(parent, ref p);
        return new Rectangle(p.X, p.Y, bounds.Width, bounds.Height);
    }

    void Follow()
    {
        if (parent != IntPtr.Zero && !IsWindow(parent)) { Quit(); return; }
        if (!shown) return;
        // A minimised owner hides its owned windows by itself; nothing to place meanwhile.
        if (parent != IntPtr.Zero && IsIconic(parent)) return;
        Rectangle r = ScreenBounds();
        if (r == placed && host.Visible) return;
        placed = r;
        // No z-order change: being owned keeps the window just above TermBridge, and raising it
        // would also lift it over other programs' windows.
        SetWindowPos(host.Handle, IntPtr.Zero, r.X, r.Y, r.Width, r.Height, SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW);
        if (!host.Visible) host.Visible = true;
    }

    void Hide()
    {
        if (!shown && !(recording && !host.Visible)) return;
        shown = false;
        placed = Rectangle.Empty;
        if (recording) Park();
        else host.Visible = false;
    }

    /// <summary>
    /// While the session is being recorded the window must keep being drawn: a hidden window gets no pictures.
    /// So it is moved off every screen at its pane's size and stays "shown" to Windows.
    /// </summary>
    void Park()
    {
        Rectangle r = bounds.Width > 0 && bounds.Height > 0 ? bounds : new Rectangle(0, 0, 1280, 800);
        Rectangle screens = SystemInformation.VirtualScreen;
        // A window that was hidden has nothing drawn, and Windows only draws the part that is on a screen (a capture of it is black). So when it
        // was hidden it is first shown at its pane for a moment (a brief flash over the page), then moved out.
        bool fresh = !host.Visible && parent != IntPtr.Zero && !IsIconic(parent);
        Rectangle at = fresh ? ScreenBounds() : new Rectangle(screens.Right + 300, screens.Top, r.Width, r.Height);
        SetWindowPos(host.Handle, IntPtr.Zero, at.X, at.Y, r.Width, r.Height, SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW);
        if (!host.Visible) host.Visible = true;
        if (fresh)
        {
            parkTimer.Stop();
            parkTimer.Start();
        }
        // A window shown again after being hidden has nothing drawn yet (a capture would get a black picture): paint it, children included.
        RedrawWindow(host.Handle, IntPtr.Zero, IntPtr.Zero, 0x0001 | 0x0004 | 0x0080 | 0x0100);
    }

    void ParkAway()
    {
        Rectangle r = bounds.Width > 0 && bounds.Height > 0 ? bounds : new Rectangle(0, 0, 1280, 800);
        Rectangle screens = SystemInformation.VirtualScreen;
        SetWindowPos(host.Handle, IntPtr.Zero, screens.Right + 300, screens.Top, r.Width, r.Height, SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW);
    }

    void SetRecording(bool on)
    {
        recording = on;
        if (on && !shown) Park();
        else if (!on && !shown) host.Visible = false;
    }

    /// <summary>
    /// The tab moved to another TermBridge window: that window becomes the owner (GWLP_HWNDPARENT sets
    /// the owner of a popup window; the window stays WS_POPUP, so it is still not a child). The window is
    /// hidden first and stays hidden until fresh bounds arrive, so it is never drawn over the wrong window.
    /// </summary>
    void SetOwner(string handleText)
    {
        long h;
        if (parent == IntPtr.Zero || !long.TryParse(handleText, out h) || h == 0 || !IsWindow(new IntPtr(h)))
        {
            Emit("error", "The new owner window is not valid.");
            return;
        }
        // Hide() does nothing for a window that is not shown, and a stray 30 ms Follow must not show it.
        shown = false;
        placed = Rectangle.Empty;
        host.Visible = false;
        recording = false;
        parent = new IntPtr(h);
        if (IntPtr.Size == 8) SetWindowLongPtr64(host.Handle, GWLP_HWNDPARENT, parent);
        else SetWindowLong32(host.Handle, GWLP_HWNDPARENT, parent.ToInt32());
        // Report who owns it now, as Windows says it (the test compares this with the window it expects).
        Emit("owner", GetWindow(host.Handle, GW_OWNER).ToInt64().ToString());
    }

    /// <summary>Gives the keyboard to the remote desktop, e.g. when its tab is clicked.</summary>
    void Focus()
    {
        if (!shown) return;
        try
        {
            // The window is a top-level window of its own, so it must be made the active one
            // first. Windows allows this because TermBridge, which started this process, is in
            // the foreground when it asks.
            if (parent != IntPtr.Zero) SetForegroundWindow(host.Handle);
            SetFocus(rdp.Handle);
            rdp.Focus();
        }
        catch (Exception) { }
    }

    /// <summary>Asks the server to resize the session to the pane. Until it does, smart sizing scales the picture.</summary>
    void MatchRemoteSize()
    {
        if (!connected || finished) return;
        try
        {
            Size s = DesktopSize(bounds.Size);
            dynamic ocx = rdp.Ocx;
            ocx.UpdateSessionDisplaySettings((uint)s.Width, (uint)s.Height, (uint)s.Width, (uint)s.Height, (uint)0, (uint)scale, (uint)100);
        }
        catch (Exception) { }
    }

    void Quit()
    {
        Trace.Log("quit");
        finished = true;
        try { if (connected) ((dynamic)rdp.Ocx).Disconnect(); }
        catch (Exception) { }
        Application.ExitThread();
        // The control can keep the message loop alive while it disconnects; do not wait for it.
        new Thread(delegate () { Thread.Sleep(1500); Environment.Exit(0); }) { IsBackground = true }.Start();
    }

    // ---------------------------------------------------------------- events

    public void Connected()
    {
        connected = true;
        Emit("connected", null);
        // The pane may have changed size while signing in.
        resizeTimer.Stop();
        resizeTimer.Start();
    }

    public void Disconnected(int reason)
    {
        connected = false;
        string text = "";
        try
        {
            dynamic ocx = rdp.Ocx;
            int extended = (int)ocx.ExtendedDisconnectReason;
            text = (string)ocx.GetErrorDescription((uint)reason, (uint)extended);
        }
        catch (Exception) { }
        if (reason == 1 || reason == 2) text = "The remote desktop session ended.";
        else if (reason == 3) text = "The remote computer ended the session.";
        if (string.IsNullOrWhiteSpace(text)) text = "Remote Desktop disconnected (code " + reason + ").";
        Finish(text.Replace("\r", "").Replace("\n", " ").Trim());
    }

    void Finish(string message)
    {
        if (finished) return;
        finished = true;
        Emit("disconnected", message);
    }

    void ReportFocus()
    {
        DateTime now = DateTime.UtcNow;
        if ((now - lastFocus).TotalMilliseconds < 150) return;
        lastFocus = now;
        Emit("focus", null);
    }

    // Mouse presses anywhere in this process's windows mean the user chose this session.
    public bool PreFilterMessage(ref Message m)
    {
        if (m.Msg == 0x0201 || m.Msg == 0x0204 || m.Msg == 0x0207) ReportFocus();
        return false;
    }

    public void Emit(string name, string message)
    {
        Trace.Log("emit " + name + (message != null ? ": " + message : ""));
        Dictionary<string, object> o = new Dictionary<string, object>();
        o["event"] = name;
        if (message != null) o["message"] = message;
        string line = json.Serialize(o);
        lock (outLock)
        {
            try
            {
                Stream stdout = Console.OpenStandardOutput();
                byte[] bytes = new UTF8Encoding(false).GetBytes(line + "\n");
                stdout.Write(bytes, 0, bytes.Length);
                stdout.Flush();
            }
            catch (Exception) { }
        }
    }

    // ---------------------------------------------------------------- helpers

    static string Str(Dictionary<string, object> m, string key)
    {
        object v;
        return m.TryGetValue(key, out v) && v != null ? Convert.ToString(v) : "";
    }

    static int Int(Dictionary<string, object> m, string key, int fallback)
    {
        object v;
        if (!m.TryGetValue(key, out v) || v == null) return fallback;
        try { return (int)Math.Round(Convert.ToDouble(v)); }
        catch (Exception) { return fallback; }
    }

    static Rectangle RectOf(Dictionary<string, object> m)
    {
        return new Rectangle(Int(m, "x", 0), Int(m, "y", 0), Int(m, "width", 0), Int(m, "height", 0));
    }
}
