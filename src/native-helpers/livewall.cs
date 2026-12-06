using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

namespace MacDeskLiveWall {
  struct TargetRect {
    public int X;
    public int Y;
    public int W;
    public int H;
  }

  static class Win32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindowEx(IntPtr parentHandle, IntPtr childAfter, string className, string windowTitle);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

    [DllImport("user32.dll")]
    public static extern IntPtr GetParent(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    public static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    public static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    public static extern IntPtr GetWindowLong32(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    public static extern IntPtr SetWindowLong32(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    public static long GetWindowLongPtr(IntPtr hWnd, int nIndex) {
      return IntPtr.Size == 8 ? GetWindowLongPtr64(hWnd, nIndex).ToInt64() : GetWindowLong32(hWnd, nIndex).ToInt64();
    }
    public static void SetWindowLongPtr(IntPtr hWnd, int nIndex, long value) {
      if (IntPtr.Size == 8) SetWindowLongPtr64(hWnd, nIndex, new IntPtr(value));
      else SetWindowLong32(hWnd, nIndex, new IntPtr((int)value));
    }

    [DllImport("user32.dll")]
    public static extern bool RedrawWindow(IntPtr hWnd, IntPtr lprcUpdate, IntPtr hrgnUpdate, uint flags);

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, StringBuilder pvParam, uint fWinIni);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, string pvParam, uint fWinIni);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", EntryPoint = "K32EmptyWorkingSet")]
    public static extern bool EmptyWorkingSet(IntPtr hProcess);

    public const int GWL_STYLE = -16;
    public const int GWL_EXSTYLE = -20;
    public const long WS_CHILD = 0x40000000L;
    public const long WS_CLIPSIBLINGS = 0x04000000L;
    public const long WS_POPUP = 0x80000000L;
    public const long WS_CAPTION = 0x00C00000L;
    public const long WS_THICKFRAME = 0x00040000L;
    public const long WS_MINIMIZEBOX = 0x00020000L;
    public const long WS_MAXIMIZEBOX = 0x00010000L;
    public const long WS_SYSMENU = 0x00080000L;
    public const long WS_EX_TRANSPARENT = 0x00000020L;
    public const long WS_EX_TOOLWINDOW = 0x00000080L;
    public const long WS_EX_APPWINDOW = 0x00040000L;
    public const long WS_EX_LAYERED = 0x00080000L;
    public const long WS_EX_NOREDIRECTIONBITMAP = 0x00200000L;
    public const long WS_EX_NOACTIVATE = 0x08000000L;

    public const uint LWA_ALPHA = 0x00000002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_FRAMECHANGED = 0x0020;
    public const uint SWP_SHOWWINDOW = 0x0040;
    public const uint SWP_HIDEWINDOW = 0x0080;
    public const int SW_HIDE = 0;
    public const uint RDW_INVALIDATE = 0x0001;
    public const uint RDW_ERASE = 0x0004;
    public const uint RDW_ALLCHILDREN = 0x0080;
    public const uint RDW_UPDATENOW = 0x0100;
    public const uint SPI_SETDESKWALLPAPER = 0x0014;
    public const uint SPI_GETDESKWALLPAPER = 0x0073;
    public const uint SPIF_SENDCHANGE = 0x0002;
    public const int SM_CXSCREEN = 0;
    public const int SM_CYSCREEN = 1;

    public static void InitDpi() {
      try {
        if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
      } catch { }
      try { SetProcessDPIAware(); } catch { }
    }

    private static void LocateDefView(out IntPtr defViewOwner, out IntPtr defView) {
      IntPtr owner = IntPtr.Zero;
      IntPtr dv = IntPtr.Zero;
      EnumWindows((h, lp) => {
        IntPtr found = FindWindowEx(h, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (found != IntPtr.Zero) {
          owner = h;
          dv = found;
          return false;
        }
        return true;
      }, IntPtr.Zero);
      defViewOwner = owner;
      defView = dv;
    }

    public static bool FindDesktopHost(out IntPtr hostHwnd, out IntPtr insertAfterHwnd, out bool needsLayered, out string mode) {
      hostHwnd = IntPtr.Zero;
      insertAfterHwnd = IntPtr.Zero;
      needsLayered = false;
      mode = "none";

      IntPtr progman = FindWindow("Progman", null);
      if (progman == IntPtr.Zero) return false;

      IntPtr res;
      SendMessageTimeout(progman, 0x052C, new IntPtr(0xD), new IntPtr(0x1), 0x0000, 1000, out res);

      IntPtr defViewOwner, defView;
      LocateDefView(out defViewOwner, out defView);

      if (defViewOwner != IntPtr.Zero) {
        IntPtr topWorkerW = FindWindowEx(IntPtr.Zero, defViewOwner, "WorkerW", null);
        if (topWorkerW != IntPtr.Zero && topWorkerW != defViewOwner) {
          hostHwnd = topWorkerW;
          insertAfterHwnd = IntPtr.Zero;
          needsLayered = false;
          mode = "workerw";
          return true;
        }
      }

      SendMessageTimeout(progman, 0x052C, IntPtr.Zero, IntPtr.Zero, 0x0000, 1000, out res);
      LocateDefView(out defViewOwner, out defView);

      if (defViewOwner != IntPtr.Zero) {
        IntPtr topWorkerW = FindWindowEx(IntPtr.Zero, defViewOwner, "WorkerW", null);
        if (topWorkerW != IntPtr.Zero && topWorkerW != defViewOwner) {
          hostHwnd = topWorkerW;
          insertAfterHwnd = IntPtr.Zero;
          needsLayered = false;
          mode = "workerw-classic";
          return true;
        }
      }

      IntPtr progDefView = FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
      if (progDefView != IntPtr.Zero) {
        long progEx = GetWindowLongPtr(progman, GWL_EXSTYLE);
        bool isRaised = (progEx & WS_EX_NOREDIRECTIONBITMAP) != 0
          || FindWindowEx(progman, IntPtr.Zero, "WorkerW", null) != IntPtr.Zero;
        hostHwnd = progman;
        insertAfterHwnd = progDefView;
        needsLayered = isRaised;
        mode = isRaised ? "progman-raised-24h2" : "progman-defview";
        return true;
      }

      IntPtr childWorker = FindWindowEx(progman, IntPtr.Zero, "WorkerW", null);
      if (childWorker != IntPtr.Zero) {
        hostHwnd = childWorker;
        insertAfterHwnd = IntPtr.Zero;
        needsLayered = false;
        mode = "progman-workerw";
        return true;
      }

      hostHwnd = progman;
      insertAfterHwnd = IntPtr.Zero;
      needsLayered = false;
      mode = "progman-fallback";
      return true;
    }

    public static void RefreshDesktop(IntPtr hostHwnd) {
      try {
        if (hostHwnd != IntPtr.Zero && IsWindow(hostHwnd)) {
          RedrawWindow(hostHwnd, IntPtr.Zero, IntPtr.Zero, RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW);
        }
        IntPtr progman = FindWindow("Progman", null);
        if (progman != IntPtr.Zero) {
          RedrawWindow(progman, IntPtr.Zero, IntPtr.Zero, RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW);
        }
        StringBuilder sb = new StringBuilder(520);
        if (SystemParametersInfo(SPI_GETDESKWALLPAPER, (uint)sb.Capacity, sb, 0)) {
          string wp = sb.ToString();
          if (!string.IsNullOrEmpty(wp) && File.Exists(wp)) {
            SystemParametersInfo(SPI_SETDESKWALLPAPER, 0, wp, SPIF_SENDCHANGE);
          }
        }
      } catch { }
    }
  }

  sealed class MonitorSlot {
    public Window Win;
    public MediaElement Media;
    public IntPtr Hwnd;
    public TargetRect Rect;
    public bool Ready;
    public int Index;
  }

  class LiveWallApp {
    private static readonly object EmitLock = new object();
    private Application app;
    private DispatcherTimer watchdog;
    private readonly List<MonitorSlot> slots = new List<MonitorSlot>();
    private readonly List<TargetRect> targetRects = new List<TargetRect>();

    private IntPtr hostHwnd = IntPtr.Zero;
    private IntPtr insertAfter = IntPtr.Zero;
    private bool needsLayered = false;
    private string attachMode = "none";

    private bool active = false;
    private bool paused = false;
    private bool exiting = false;
    private bool emittedReadyForLoad = false;
    private string currentFile = "";
    private double desiredVolume = 0.0;
    private bool desiredMuted = true;
    private double desiredSpeed = 1.0;
    private Stretch desiredStretch = Stretch.UniformToFill;
    private int parentPid = 0;

    private static void Emit(string line) {
      lock (EmitLock) {
        try {
          Console.WriteLine(line);
          Console.Out.Flush();
        } catch { }
      }
    }

    private static Stretch ParseStretch(string s) {
      if (string.Equals(s, "contain", StringComparison.OrdinalIgnoreCase)) return Stretch.Uniform;
      if (string.Equals(s, "fill", StringComparison.OrdinalIgnoreCase)) return Stretch.Fill;
      return Stretch.UniformToFill;
    }

    private static int ParseInt(string s, int defVal) {
      int v;
      return int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : defVal;
    }

    private static List<TargetRect> ParseRectsSpec(string spec) {
      var list = new List<TargetRect>();
      if (!string.IsNullOrEmpty(spec)) {
        string[] segs = spec.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
        foreach (string seg in segs) {
          string[] nums = seg.Split(',');
          if (nums.Length == 4) {
            int x = ParseInt(nums[0], 0);
            int y = ParseInt(nums[1], 0);
            int w = ParseInt(nums[2], 0);
            int h = ParseInt(nums[3], 0);
            if (w >= 64 && h >= 64) {
              list.Add(new TargetRect { X = x, Y = y, W = w, H = h });
            }
          }
          if (list.Count >= 8) break;
        }
      }
      if (list.Count == 0) {
        list.Add(new TargetRect {
          X = 0,
          Y = 0,
          W = Math.Max(64, Win32.GetSystemMetrics(Win32.SM_CXSCREEN)),
          H = Math.Max(64, Win32.GetSystemMetrics(Win32.SM_CYSCREEN)),
        });
      }
      return list;
    }

    public int Run(string[] args) {
      Win32.InitDpi();
      Console.InputEncoding = Encoding.UTF8;
      Console.OutputEncoding = Encoding.UTF8;

      for (int i = 0; i < args.Length - 1; i++) {
        if (args[i] == "--ppid") parentPid = ParseInt(args[i + 1], 0);
      }

      app = new Application();
      app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

      // Pre-create primary slot offscreen so startup is instant
      EnsureSlotCount(1);

      watchdog = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(2500) };
      watchdog.Tick += OnWatchdogTick;
      watchdog.Start();

      Thread stdinThread = new Thread(ReadStdinLoop) { IsBackground = true, Name = "StdinReader" };
      stdinThread.Start();

      if (parentPid > 0) {
        Thread ppidThread = new Thread(WatchParentLoop) { IsBackground = true, Name = "ParentWatch" };
        ppidThread.Start();
      }

      Emit("HELLO");
      app.Run();
      return 0;
    }

    private MonitorSlot CreateSlot(int index) {
      Window w = new Window {
        Title = "MacDeskLiveWallpaperHost_" + index,
        WindowStyle = WindowStyle.None,
        ResizeMode = ResizeMode.NoResize,
        ShowInTaskbar = false,
        ShowActivated = false,
        AllowsTransparency = false,
        Background = Brushes.Black,
        Left = -32000,
        Top = -32000,
        Width = 320,
        Height = 180,
      };
      MediaElement m = new MediaElement {
        LoadedBehavior = MediaState.Manual,
        UnloadedBehavior = MediaState.Manual,
        ScrubbingEnabled = true,
        Stretch = desiredStretch,
        IsMuted = true,
        Volume = 0.0,
      };
      w.Content = m;

      MonitorSlot slot = new MonitorSlot {
        Win = w,
        Media = m,
        Index = index,
        Ready = false,
      };

      m.MediaOpened += (s, e) => OnSlotMediaOpened(slot);
      m.MediaEnded += (s, e) => OnSlotMediaEnded(slot);
      m.MediaFailed += (s, e) => OnSlotMediaFailed(slot, e);

      w.Show();
      slot.Hwnd = new WindowInteropHelper(w).Handle;
      Win32.ShowWindow(slot.Hwnd, Win32.SW_HIDE);
      return slot;
    }

    private void DestroySlot(MonitorSlot slot) {
      if (slot == null) return;
      try {
        slot.Media.Stop();
        slot.Media.Close();
        slot.Media.Source = null;
      } catch { }
      try {
        if (slot.Hwnd != IntPtr.Zero && Win32.IsWindow(slot.Hwnd)) {
          Win32.ShowWindow(slot.Hwnd, Win32.SW_HIDE);
          Win32.SetParent(slot.Hwnd, IntPtr.Zero);
        }
      } catch { }
      try { slot.Win.Close(); } catch { }
    }

    private void EnsureSlotCount(int desiredCount) {
      int count = Math.Max(1, Math.Min(8, desiredCount));
      while (slots.Count < count) {
        slots.Add(CreateSlot(slots.Count));
      }
      while (slots.Count > count) {
        int last = slots.Count - 1;
        DestroySlot(slots[last]);
        slots.RemoveAt(last);
      }
    }

    private bool EnsureDesktopHost() {
      if (hostHwnd != IntPtr.Zero && Win32.IsWindow(hostHwnd)) return true;
      IntPtr newHost, newAfter;
      bool layered;
      string mode;
      if (!Win32.FindDesktopHost(out newHost, out newAfter, out layered, out mode)) {
        return false;
      }
      hostHwnd = newHost;
      insertAfter = newAfter;
      needsLayered = layered;
      attachMode = mode;
      Emit("ATTACHED " + attachMode);
      return true;
    }

    private bool AttachSlot(MonitorSlot slot) {
      if (slot == null || slot.Hwnd == IntPtr.Zero || !Win32.IsWindow(slot.Hwnd)) return false;
      if (!EnsureDesktopHost()) return false;
      if (Win32.GetParent(slot.Hwnd) == hostHwnd) return true;

      long style = Win32.GetWindowLongPtr(slot.Hwnd, Win32.GWL_STYLE);
      style &= ~(Win32.WS_POPUP | Win32.WS_CAPTION | Win32.WS_THICKFRAME | Win32.WS_MINIMIZEBOX | Win32.WS_MAXIMIZEBOX | Win32.WS_SYSMENU);
      style |= (Win32.WS_CHILD | Win32.WS_CLIPSIBLINGS);
      Win32.SetWindowLongPtr(slot.Hwnd, Win32.GWL_STYLE, style);

      long ex = Win32.GetWindowLongPtr(slot.Hwnd, Win32.GWL_EXSTYLE);
      ex &= ~Win32.WS_EX_APPWINDOW;
      ex |= (Win32.WS_EX_NOACTIVATE | Win32.WS_EX_TRANSPARENT | Win32.WS_EX_TOOLWINDOW);
      if (needsLayered) ex |= Win32.WS_EX_LAYERED;
      else ex &= ~Win32.WS_EX_LAYERED;
      Win32.SetWindowLongPtr(slot.Hwnd, Win32.GWL_EXSTYLE, ex);
      if (needsLayered) {
        Win32.SetLayeredWindowAttributes(slot.Hwnd, 0, 255, Win32.LWA_ALPHA);
      }

      Win32.SetParent(slot.Hwnd, hostHwnd);
      return true;
    }

    private void PositionSlot(MonitorSlot slot, bool showWindow) {
      if (slot == null || slot.Hwnd == IntPtr.Zero || hostHwnd == IntPtr.Zero || !Win32.IsWindow(hostHwnd)) return;
      Win32.RECT hrc;
      Win32.GetWindowRect(hostHwnd, out hrc);
      int w = slot.Rect.W >= 64 ? slot.Rect.W : Math.Max(64, Win32.GetSystemMetrics(Win32.SM_CXSCREEN));
      int h = slot.Rect.H >= 64 ? slot.Rect.H : Math.Max(64, Win32.GetSystemMetrics(Win32.SM_CYSCREEN));
      int relX = slot.Rect.X - hrc.Left;
      int relY = slot.Rect.Y - hrc.Top;
      uint flags = Win32.SWP_NOACTIVATE | Win32.SWP_FRAMECHANGED | (showWindow ? Win32.SWP_SHOWWINDOW : Win32.SWP_HIDEWINDOW);
      Win32.SetWindowPos(slot.Hwnd, insertAfter, relX, relY, w, h, flags);
    }

    private void ApplyAudioToSlot(MonitorSlot slot) {
      if (slot == null) return;
      // Only primary slot (Index == 0) produces audio so multi-monitor never echoes!
      bool muted = slot.Index > 0 || desiredMuted;
      try {
        slot.Media.IsMuted = muted;
        slot.Media.Volume = muted ? 0.0 : desiredVolume;
      } catch { }
    }

    private void StartSlotPlayback(MonitorSlot slot, string filePath) {
      slot.Ready = false;
      try {
        slot.Media.Stop();
        slot.Media.Close();
        slot.Media.Stretch = desiredStretch;
        ApplyAudioToSlot(slot);
        slot.Media.SpeedRatio = desiredSpeed;
        slot.Media.Source = new Uri(filePath, UriKind.Absolute);
        slot.Media.Play();
      } catch (Exception ex) {
        if (slot.Index == 0) {
          Emit("ERROR " + ex.Message.Replace('\r', ' ').Replace('\n', ' '));
          HandleStop(false);
        }
      }
    }

    private void OnSlotMediaOpened(MonitorSlot slot) {
      if (!active || exiting) return;
      slot.Ready = true;
      try {
        slot.Media.Stretch = desiredStretch;
        ApplyAudioToSlot(slot);
        slot.Media.SpeedRatio = desiredSpeed;
      } catch { }
      PositionSlot(slot, true);
      if (paused) {
        try { slot.Media.Pause(); } catch { }
      }
      if (!emittedReadyForLoad && slot.Index == 0) {
        emittedReadyForLoad = true;
        int durMs = slot.Media.NaturalDuration.HasTimeSpan
          ? (int)Math.Round(slot.Media.NaturalDuration.TimeSpan.TotalMilliseconds)
          : 0;
        Emit(string.Format(CultureInfo.InvariantCulture, "READY {0} {1} {2} {3}",
          slot.Media.NaturalVideoWidth, slot.Media.NaturalVideoHeight, durMs, slots.Count));
      }
    }

    private void OnSlotMediaEnded(MonitorSlot slot) {
      if (!active || exiting) return;
      try {
        slot.Media.Position = TimeSpan.FromMilliseconds(1);
        if (!paused) slot.Media.Play();
      } catch { }
    }

    private void OnSlotMediaFailed(MonitorSlot slot, ExceptionRoutedEventArgs e) {
      if (slot.Index != 0) return;
      string msg = (e != null && e.ErrorException != null) ? e.ErrorException.Message : "media_failed";
      msg = msg.Replace('\r', ' ').Replace('\n', ' ').Trim();
      Emit("ERROR " + msg);
      HandleStop(false);
    }

    private void OnWatchdogTick(object sender, EventArgs e) {
      if (exiting || !active) return;
      try {
        bool hostDead = hostHwnd == IntPtr.Zero || !Win32.IsWindow(hostHwnd);
        bool anyDetached = false;
        if (!hostDead) {
          foreach (var slot in slots) {
            if (Win32.GetParent(slot.Hwnd) != hostHwnd) { anyDetached = true; break; }
          }
        }
        if (hostDead || anyDetached) {
          if (hostDead) hostHwnd = IntPtr.Zero;
          if (EnsureDesktopHost()) {
            foreach (var slot in slots) {
              if (AttachSlot(slot) && slot.Ready) PositionSlot(slot, true);
            }
          }
        }
      } catch { }
    }

    private void HandleLoad(string[] parts) {
      // New format: LOAD <fit> <vol> <muted> <speedPct> <rectsSpec> <base64Path> (7 tokens)
      // Legacy format: LOAD <fit> <vol> <muted> <speedPct> <x> <y> <w> <h> <base64Path> (10 tokens)
      string rectsSpec;
      string b64Path;
      if (parts.Length >= 10) {
        rectsSpec = parts[5] + "," + parts[6] + "," + parts[7] + "," + parts[8];
        b64Path = parts[9];
      } else if (parts.Length >= 7) {
        rectsSpec = parts[5];
        b64Path = parts[6];
      } else {
        Emit("ERROR bad_load_args");
        return;
      }

      string filePath;
      try {
        filePath = Encoding.UTF8.GetString(Convert.FromBase64String(b64Path));
      } catch {
        Emit("ERROR bad_path_b64");
        return;
      }
      if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath)) {
        Emit("ERROR file_not_found");
        return;
      }

      desiredStretch = ParseStretch(parts[1]);
      desiredVolume = Math.Max(0, Math.Min(100, ParseInt(parts[2], 0))) / 100.0;
      desiredMuted = ParseInt(parts[3], 1) != 0;
      desiredSpeed = Math.Max(25, Math.Min(200, ParseInt(parts[4], 100))) / 100.0;

      targetRects.Clear();
      targetRects.AddRange(ParseRectsSpec(rectsSpec));

      if (!EnsureDesktopHost()) {
        Emit("ERROR desktop_host_not_found");
        return;
      }

      EnsureSlotCount(targetRects.Count);
      active = true;
      paused = false;
      emittedReadyForLoad = false;
      currentFile = filePath;

      for (int i = 0; i < slots.Count; i++) {
        MonitorSlot slot = slots[i];
        slot.Rect = targetRects[i];
        AttachSlot(slot);
        StartSlotPlayback(slot, filePath);
      }
    }

    private void HandlePause() {
      if (!active || paused) return;
      paused = true;
      foreach (var slot in slots) {
        try { slot.Media.Pause(); } catch { }
      }
      Emit("PAUSED");
    }

    private void HandleResume() {
      if (!active || !paused) return;
      paused = false;
      EnsureDesktopHost();
      foreach (var slot in slots) {
        try {
          if (AttachSlot(slot) && slot.Ready) PositionSlot(slot, true);
          slot.Media.Play();
        } catch { }
      }
      Emit("RESUMED");
    }

    private void HandleVolume(string[] parts) {
      if (parts.Length < 3) return;
      desiredVolume = Math.Max(0, Math.Min(100, ParseInt(parts[1], 0))) / 100.0;
      desiredMuted = ParseInt(parts[2], 1) != 0;
      foreach (var slot in slots) ApplyAudioToSlot(slot);
    }

    private void HandleFit(string[] parts) {
      if (parts.Length < 2) return;
      desiredStretch = ParseStretch(parts[1]);
      foreach (var slot in slots) {
        try { slot.Media.Stretch = desiredStretch; } catch { }
      }
    }

    private void HandleSpeed(string[] parts) {
      if (parts.Length < 2) return;
      desiredSpeed = Math.Max(25, Math.Min(200, ParseInt(parts[1], 100))) / 100.0;
      foreach (var slot in slots) {
        try { slot.Media.SpeedRatio = desiredSpeed; } catch { }
      }
    }

    private void HandleBounds(string[] parts) {
      string spec;
      if (parts.Length >= 5) {
        spec = parts[1] + "," + parts[2] + "," + parts[3] + "," + parts[4];
      } else if (parts.Length >= 2) {
        spec = parts[1];
      } else {
        return;
      }

      List<TargetRect> nextRects = ParseRectsSpec(spec);
      bool countChanged = nextRects.Count != slots.Count;
      targetRects.Clear();
      targetRects.AddRange(nextRects);

      if (!active) return;
      if (!EnsureDesktopHost()) return;

      int oldCount = slots.Count;
      EnsureSlotCount(targetRects.Count);
      for (int i = 0; i < slots.Count; i++) {
        MonitorSlot slot = slots[i];
        slot.Rect = targetRects[i];
        AttachSlot(slot);
        if (i >= oldCount && !string.IsNullOrEmpty(currentFile) && File.Exists(currentFile)) {
          StartSlotPlayback(slot, currentFile);
        } else if (slot.Ready) {
          PositionSlot(slot, true);
        }
      }
      if (countChanged && targetRects.Count < oldCount) {
        Win32.RefreshDesktop(hostHwnd);
      }
    }

    private void HandleReattach() {
      if (!active) return;
      hostHwnd = IntPtr.Zero;
      if (EnsureDesktopHost()) {
        foreach (var slot in slots) {
          if (AttachSlot(slot) && slot.Ready) PositionSlot(slot, true);
        }
      }
    }

    private void HandleStop(bool emitStopped) {
      bool wasActive = active;
      active = false;
      paused = false;
      emittedReadyForLoad = false;
      currentFile = "";
      foreach (var slot in slots) {
        slot.Ready = false;
        try {
          slot.Media.Stop();
          slot.Media.Close();
          slot.Media.Source = null;
        } catch { }
        if (slot.Hwnd != IntPtr.Zero && Win32.IsWindow(slot.Hwnd)) {
          Win32.ShowWindow(slot.Hwnd, Win32.SW_HIDE);
        }
      }
      if (wasActive) {
        Win32.RefreshDesktop(hostHwnd);
      }
      if (emitStopped) Emit("STOPPED");
    }

    private void ShutdownClean() {
      if (exiting) return;
      exiting = true;
      try { if (watchdog != null) watchdog.Stop(); } catch { }
      bool wasActive = active;
      active = false;
      IntPtr prevHost = hostHwnd;
      foreach (var slot in slots) {
        DestroySlot(slot);
      }
      slots.Clear();
      if (wasActive || prevHost != IntPtr.Zero) {
        Win32.RefreshDesktop(prevHost);
      }
      try { if (app != null) app.Shutdown(); } catch { }
    }

    private void DispatchCommand(string line) {
      if (exiting) return;
      string trimmed = (line ?? "").Trim();
      if (trimmed.Length == 0) return;
      string[] parts = trimmed.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
      if (parts.Length == 0) return;
      string cmd = parts[0].ToUpperInvariant();
      switch (cmd) {
        case "LOAD": HandleLoad(parts); break;
        case "PAUSE": HandlePause(); break;
        case "RESUME": HandleResume(); break;
        case "VOLUME": HandleVolume(parts); break;
        case "FIT": HandleFit(parts); break;
        case "SPEED": HandleSpeed(parts); break;
        case "BOUNDS": HandleBounds(parts); break;
        case "REATTACH": HandleReattach(); break;
        case "STOP": HandleStop(true); break;
        case "TRIM":
          try { Win32.EmptyWorkingSet(Win32.GetCurrentProcess()); } catch { }
          break;
        case "PING":
          Emit("PONG");
          break;
        case "QUIT":
          ShutdownClean();
          break;
      }
    }

    private void ReadStdinLoop() {
      try {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
          string captured = line;
          try {
            app.Dispatcher.BeginInvoke(new Action(() => DispatchCommand(captured)));
          } catch { break; }
          if (captured.Trim().Equals("QUIT", StringComparison.OrdinalIgnoreCase)) break;
        }
      } catch { }
      try {
        app.Dispatcher.BeginInvoke(new Action(ShutdownClean));
      } catch {
        Win32.RefreshDesktop(hostHwnd);
        Environment.Exit(0);
      }
      Thread.Sleep(600);
      if (!exiting) {
        Win32.RefreshDesktop(hostHwnd);
        Environment.Exit(0);
      }
    }

    private void WatchParentLoop() {
      try {
        Process p = Process.GetProcessById(parentPid);
        p.WaitForExit();
      } catch { }
      try {
        app.Dispatcher.BeginInvoke(new Action(ShutdownClean));
      } catch {
        Win32.RefreshDesktop(hostHwnd);
        Environment.Exit(0);
      }
    }
  }

  static class Entry {
    [STAThread]
    static int Main(string[] args) {
      return new LiveWallApp().Run(args);
    }
  }
}
