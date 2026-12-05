using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class TrayBridge
{
    const int TB_BUTTONCOUNT = 0x0418;
    const int TB_GETBUTTON = 0x0417;
    const int TB_GETBUTTONTEXTW = 0x044B;
    const byte TBSTATE_HIDDEN = 0x08;

    const uint PROCESS_VM_OPERATION = 0x0008;
    const uint PROCESS_VM_READ = 0x0010;
    const uint PROCESS_VM_WRITE = 0x0020;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint MEM_COMMIT = 0x1000;
    const uint MEM_RESERVE = 0x2000;
    const uint MEM_RELEASE = 0x8000;
    const uint PAGE_READWRITE = 0x04;

    const int WM_CLOSE = 0x0010;
    const int WM_MOUSEMOVE = 0x0200;
    const int WM_LBUTTONDOWN = 0x0201;
    const int WM_LBUTTONUP = 0x0202;
    const int WM_LBUTTONDBLCLK = 0x0203;
    const int WM_RBUTTONDOWN = 0x0204;
    const int WM_RBUTTONUP = 0x0205;
    const int WM_CONTEXTMENU = 0x007B;
    const int NIN_SELECT = 0x0400;

    const int SW_SHOW = 5;
    const int SW_RESTORE = 9;
    const int GWL_STYLE = -16;
    const int GWL_EXSTYLE = -20;
    const int WS_CAPTION = 0x00C00000;
    const int WS_EX_TOOLWINDOW = 0x00000080;

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    struct TBBUTTON64
    {
        public int iBitmap;
        public int idCommand;
        public byte fsState;
        public byte fsStyle;
        public ushort bReserved0;
        public uint bReserved1;
        public ulong dwData;
        public long iString;
    }

    // Verified Windows 10 x64 Explorer ToolbarWindow32 tray item layout (32 bytes):
    //   0: HWND (8), 8: uID (4), 12: uCallbackMessage (4),
    //  16: Reserved/dwState (4), 20: Reserved/uVersion (4), 24: HICON (8)
    [StructLayout(LayoutKind.Sequential)]
    struct TRAYDATA64
    {
        public ulong hwnd;
        public uint uID;
        public uint uCallbackMessage;
        public uint dwState;
        public uint uVersion;
        public ulong hIcon;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_MEMORY_COUNTERS_EX
    {
        public uint cb;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
        public UIntPtr PrivateUsage;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string cls, string title);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindowEx(IntPtr parent, IntPtr childAfter, string cls, string title);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    static extern bool BringWindowToTop(IntPtr hWnd);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    const uint SMTO_ABORTIFHUNG = 0x0002;

    [DllImport("user32.dll")]
    static extern IntPtr SendMessageTimeout(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    static IntPtr SafeSend(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam, uint timeoutMs = 400)
    {
        IntPtr res;
        IntPtr ok = SendMessageTimeout(hWnd, msg, wParam, lParam, SMTO_ABORTIFHUNG, timeoutMs, out res);
        return ok != IntPtr.Zero ? res : IntPtr.Zero;
    }

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool AllowSetForegroundWindow(uint pid);

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyWidth, uint istep, IntPtr hbr, uint diFlags);

    [StructLayout(LayoutKind.Sequential)]
    struct ICONINFO { public bool fIcon; public int xHotspot, yHotspot; public IntPtr hbmMask, hbmColor; }

    [StructLayout(LayoutKind.Sequential)]
    struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public ushort bmPlanes, bmBitsPixel; public IntPtr bmBits; }

    [DllImport("user32.dll")]
    static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO info);

    [DllImport("gdi32.dll")]
    static extern int GetObject(IntPtr hObj, int cbBuffer, out BITMAP bmp);

    [DllImport("gdi32.dll")]
    static extern bool DeleteObject(IntPtr hObj);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll")]
    static extern IntPtr VirtualAllocEx(IntPtr hProc, IntPtr addr, UIntPtr size, uint allocType, uint protect);

    [DllImport("kernel32.dll")]
    static extern bool VirtualFreeEx(IntPtr hProc, IntPtr addr, UIntPtr size, uint freeType);

    [DllImport("kernel32.dll")]
    static extern bool ReadProcessMemory(IntPtr hProc, IntPtr baseAddr, byte[] buf, int size, out IntPtr read);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr hProc, uint flags, StringBuilder sb, ref int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool K32GetProcessMemoryInfo(IntPtr hProcess, out PROCESS_MEMORY_COUNTERS_EX counters, uint size);

    static string JsonEsc(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(s.Length + 8);
        foreach (char c in s)
        {
            if (c == '\\') sb.Append("\\\\");
            else if (c == '"') sb.Append("\\\"");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\t') sb.Append("\\t");
            else if (c >= 0x20) sb.Append(c);
        }
        return sb.ToString();
    }

    static string GetProcessPathAndMem(uint pid, out int memMB)
    {
        memMB = 0;
        if (pid == 0) return "";
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return "";
        try
        {
            var pmc = new PROCESS_MEMORY_COUNTERS_EX();
            pmc.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX));
            if (K32GetProcessMemoryInfo(h, out pmc, pmc.cb))
            {
                ulong bytes = (ulong)pmc.PrivateUsage;
                if (bytes == 0) bytes = (ulong)pmc.WorkingSetSize;
                memMB = (int)Math.Round(bytes / (1024.0 * 1024.0));
            }
            var sb = new StringBuilder(512);
            int sz = sb.Capacity;
            if (QueryFullProcessImageName(h, 0, sb, ref sz) && sz > 0) return sb.ToString();
        }
        catch { }
        finally { CloseHandle(h); }
        return "";
    }

    static int GetIconPixelWidth(IntPtr hIcon)
    {
        if (hIcon == IntPtr.Zero) return 0;
        ICONINFO info;
        if (!GetIconInfo(hIcon, out info)) return 0;
        int w = 0;
        try
        {
            IntPtr hbm = info.hbmColor != IntPtr.Zero ? info.hbmColor : info.hbmMask;
            if (hbm != IntPtr.Zero)
            {
                BITMAP bm;
                if (GetObject(hbm, Marshal.SizeOf(typeof(BITMAP)), out bm) > 0) w = bm.bmWidth;
            }
        }
        finally
        {
            if (info.hbmColor != IntPtr.Zero) DeleteObject(info.hbmColor);
            if (info.hbmMask != IntPtr.Zero) DeleteObject(info.hbmMask);
        }
        return w;
    }

    static bool HasVisiblePixels(Bitmap bmp)
    {
        int w = bmp.Width, h = bmp.Height;
        BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            int stride = Math.Abs(bd.Stride);
            byte[] px = new byte[stride * h];
            IntPtr start = bd.Stride < 0
                ? new IntPtr(bd.Scan0.ToInt64() + (long)bd.Stride * (h - 1))
                : bd.Scan0;
            Marshal.Copy(start, px, 0, px.Length);
            int visible = 0;
            for (int y = 2; y < h - 2; y += 2)
            {
                int row = y * stride;
                for (int x = 2; x < w - 2; x += 2)
                {
                    if (px[row + x * 4 + 3] > 20)
                    {
                        if (++visible >= 8) return true;
                    }
                }
            }
            return false;
        }
        finally
        {
            bmp.UnlockBits(bd);
        }
    }

    sealed class CachedIconEntry
    {
        public string Url;
        public int SrcWidth;
        public long LastUsed;
    }

    // Small LRU icon cache inside daemon lifetime keyed by (hIcon, exePath)
    static readonly Dictionary<string, CachedIconEntry> iconCache = new Dictionary<string, CachedIconEntry>();
    static long iconCacheClock = 0;
    static readonly Dictionary<string, string> exeDescCache = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

    static void TrimIconCacheIfNeeded()
    {
        if (iconCache.Count <= 120) return;
        var keys = new List<KeyValuePair<string, long>>(iconCache.Count);
        foreach (var kv in iconCache) keys.Add(new KeyValuePair<string, long>(kv.Key, kv.Value.LastUsed));
        keys.Sort((a, b) => a.Value.CompareTo(b.Value));
        int drop = Math.Min(40, keys.Count);
        for (int i = 0; i < drop; i++) iconCache.Remove(keys[i].Key);
    }

    static string IconToPngDataUrl(IntPtr hIcon, string exePath, out int srcWidth)
    {
        srcWidth = 0;
        string ckey = hIcon.ToInt64().ToString() + "|" + (exePath ?? "");
        CachedIconEntry cached;
        if (iconCache.TryGetValue(ckey, out cached))
        {
            cached.LastUsed = ++iconCacheClock;
            srcWidth = cached.SrcWidth;
            return cached.Url;
        }
        try
        {
            using (var bmp = new Bitmap(48, 48, PixelFormat.Format32bppArgb))
            {
                bool drawn = false;
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.Transparent);
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.SmoothingMode = SmoothingMode.HighQuality;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    if (hIcon != IntPtr.Zero)
                    {
                        srcWidth = GetIconPixelWidth(hIcon);
                        int drawSz = (srcWidth > 0 && srcWidth <= 20) ? 32 : 40;
                        int off = (48 - drawSz) / 2;
                        // Prefer Icon.FromHandle -> ToBitmap -> GDI+ HighQualityBicubic (preserves 32bpp alpha & crisp edges!)
                        try
                        {
                            using (var ico = Icon.FromHandle(hIcon))
                            using (var raw = ico.ToBitmap())
                            {
                                if (raw != null && raw.Width > 0 && raw.Height > 0)
                                {
                                    if (srcWidth <= 0) srcWidth = raw.Width;
                                    g.DrawImage(raw, new Rectangle(off, off, drawSz, drawSz), new Rectangle(0, 0, raw.Width, raw.Height), GraphicsUnit.Pixel);
                                    drawn = HasVisiblePixels(bmp);
                                    if (!drawn) g.Clear(Color.Transparent);
                                }
                            }
                        }
                        catch { drawn = false; }
                        if (!drawn)
                        {
                            IntPtr hdc = g.GetHdc();
                            try { drawn = DrawIconEx(hdc, off, off, hIcon, drawSz, drawSz, 0, IntPtr.Zero, 0x0003); }
                            finally { g.ReleaseHdc(hdc); }
                            if (drawn && !HasVisiblePixels(bmp))
                            {
                                drawn = false;
                                g.Clear(Color.Transparent);
                            }
                        }
                    }
                    if (!drawn && !string.IsNullOrEmpty(exePath) && File.Exists(exePath))
                    {
                        try
                        {
                            using (var ic = Icon.ExtractAssociatedIcon(exePath))
                            {
                                if (ic != null)
                                {
                                    using (var raw = ic.ToBitmap())
                                    {
                                        g.DrawImage(raw, new Rectangle(4, 4, 40, 40), new Rectangle(0, 0, raw.Width, raw.Height), GraphicsUnit.Pixel);
                                    }
                                    drawn = HasVisiblePixels(bmp);
                                    if (drawn) srcWidth = 32;
                                }
                            }
                        }
                        catch { }
                    }
                }
                if (!drawn) return "";
                using (var ms = new MemoryStream(2048))
                {
                    bmp.Save(ms, ImageFormat.Png);
                    string url = "data:image/png;base64," + Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
                    TrimIconCacheIfNeeded();
                    iconCache[ckey] = new CachedIconEntry { Url = url, SrcWidth = srcWidth, LastUsed = ++iconCacheClock };
                    return url;
                }
            }
        }
        catch { return ""; }
    }

    static string ReadRemoteUnicodeString(IntPtr hProc, ulong addr, int maxChars)
    {
        if (addr <= 0xFFFF || maxChars <= 0) return "";
        byte[] buf = new byte[maxChars * 2];
        IntPtr read;
        bool ok = ReadProcessMemory(hProc, (IntPtr)addr, buf, buf.Length, out read);
        int avail = (int)Math.Min(buf.Length, Math.Max(0L, read.ToInt64()));
        if (!ok && avail < 2) return "";
        int limit = ok ? (avail > 0 ? avail : buf.Length) : avail;
        int len = 0;
        while (len + 1 < limit && (buf[len] != 0 || buf[len + 1] != 0)) len += 2;
        return len > 0 ? Encoding.Unicode.GetString(buf, 0, len).Trim() : "";
    }

    static readonly Dictionary<string, string> FRIENDLY_NAMES = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        { "wechat", "微信" }, { "weixin", "微信" }, { "qq", "QQ" }, { "tim", "TIM" },
        { "douyin", "抖音" }, { "cloudmusic", "网易云音乐" }, { "qqmusic", "QQ 音乐" },
        { "baidunetdisk", "百度网盘" }, { "baidunetdiskhost", "百度网盘" },
        { "quarkclouddrive", "夸克网盘" }, { "aliyundrive", "阿里云盘" },
        { "clash-verge", "Clash Verge" }, { "clash for windows", "Clash" }, { "mihomo", "Mihomo" },
        { "v2rayn", "v2rayN" }, { "flclash", "FlClash" }, { "steam", "Steam" },
        { "discord", "Discord" }, { "telegram", "Telegram" }, { "feishu", "飞书" },
        { "dingtalk", "钉钉" }, { "wxwork", "企业微信" }, { "wps", "WPS Office" },
        { "snipaste", "Snipaste" }, { "everything", "Everything" }, { "utools", "uTools" },
        { "powertoys", "PowerToys" }, { "onedrive", "OneDrive" },
        { "securityhealthsystray", "Windows 安全中心" }, { "nvtray", "NVIDIA 控制面板" },
        { "nvcontainer", "NVIDIA" }, { "razercentral", "雷蛇云驱动" },
        { "lghub_agent", "罗技 G HUB" }, { "obs64", "OBS Studio" },
        { "thunder", "迅雷" }, { "idm", "IDM 下载器" }, { "idman", "IDM 下载器" },
    };

    static string FriendlyName(string exeName, string exePath, string firstTipLine)
    {
        string mapped;
        if (!string.IsNullOrEmpty(exeName) && FRIENDLY_NAMES.TryGetValue(exeName, out mapped)) return mapped;
        if (!string.IsNullOrEmpty(firstTipLine))
        {
            string s = firstTipLine.Trim();
            // Split status suffix like "Clash Verge - 规则模式" or "微信 (已登录)" -> keep concise readable title
            if (s.Length <= 22) return s;
            int sep = s.IndexOf(" - ");
            if (sep > 1 && sep <= 22) return s.Substring(0, sep).Trim();
            return s.Substring(0, 22);
        }
        if (!string.IsNullOrEmpty(exePath))
        {
            string cachedDesc;
            if (!exeDescCache.TryGetValue(exePath, out cachedDesc))
            {
                cachedDesc = "";
                try
                {
                    if (File.Exists(exePath))
                    {
                        string d = FileVersionInfo.GetVersionInfo(exePath).FileDescription;
                        if (!string.IsNullOrEmpty(d)) cachedDesc = d.Trim();
                    }
                }
                catch { }
                if (exeDescCache.Count > 128) exeDescCache.Clear();
                exeDescCache[exePath] = cachedDesc;
            }
            if (!string.IsNullOrEmpty(cachedDesc))
            {
                return cachedDesc.Length > 24 ? cachedDesc.Substring(0, 24) : cachedDesc;
            }
        }
        return !string.IsNullOrEmpty(exeName) ? exeName : "后台应用";
    }

    static HashSet<uint> CollectVisibleWindowPids()
    {
        var set = new HashSet<uint>();
        EnumWindows((h, lp) =>
        {
            try
            {
                if (!IsWindowVisible(h)) return true;
                int ex = GetWindowLong(h, GWL_EXSTYLE);
                if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
                if (GetWindowTextLength(h) == 0) return true;
                uint p;
                GetWindowThreadProcessId(h, out p);
                if (p != 0) set.Add(p);
            }
            catch { }
            return true;
        }, IntPtr.Zero);
        return set;
    }

    static void ScanToolbar(IntPtr tbHwnd, string zone, uint excludePid, HashSet<uint> visPids, List<string> outJson, HashSet<string> seen)
    {
        if (tbHwnd == IntPtr.Zero) return;
        int count = (int)SafeSend(tbHwnd, TB_BUTTONCOUNT, IntPtr.Zero, IntPtr.Zero);
        if (count <= 0 || count > 240) return;

        uint expPid;
        GetWindowThreadProcessId(tbHwnd, out expPid);
        IntPtr hProc = OpenProcess(PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE, false, expPid);
        if (hProc == IntPtr.Zero) return;

        IntPtr remote = VirtualAllocEx(hProc, IntPtr.Zero, (UIntPtr)1024, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        if (remote == IntPtr.Zero) { CloseHandle(hProc); return; }

        try
        {
            int btnSz = Marshal.SizeOf(typeof(TBBUTTON64));
            int tdSz = Marshal.SizeOf(typeof(TRAYDATA64));
            byte[] btnBuf = new byte[btnSz];
            byte[] tdBuf = new byte[tdSz];
            GCHandle hBtn = GCHandle.Alloc(btnBuf, GCHandleType.Pinned);
            GCHandle hTd = GCHandle.Alloc(tdBuf, GCHandleType.Pinned);
            try
            {
            for (int i = 0; i < count; i++)
            {
                if (SafeSend(tbHwnd, TB_GETBUTTON, (IntPtr)i, remote) == IntPtr.Zero) continue;
                IntPtr read;
                if (!ReadProcessMemory(hProc, remote, btnBuf, btnSz, out read)) continue;

                TBBUTTON64 btn = (TBBUTTON64)Marshal.PtrToStructure(hBtn.AddrOfPinnedObject(), typeof(TBBUTTON64));

                // Only skip buttons Explorer explicitly hid in the toolbar itself
                if ((btn.fsState & TBSTATE_HIDDEN) != 0) continue;
                if (btn.dwData == 0) continue;

                if (!ReadProcessMemory(hProc, (IntPtr)btn.dwData, tdBuf, tdSz, out read)) continue;
                TRAYDATA64 td = (TRAYDATA64)Marshal.PtrToStructure(hTd.AddrOfPinnedObject(), typeof(TRAYDATA64));

                IntPtr ownerHwnd = (IntPtr)td.hwnd;
                if (ownerHwnd == IntPtr.Zero || !IsWindow(ownerHwnd)) continue;

                uint pid;
                GetWindowThreadProcessId(ownerHwnd, out pid);
                if (pid == 0 || (excludePid != 0 && pid == excludePid)) continue;

                string key = td.hwnd.ToString() + ":" + td.uID.ToString();
                if (!seen.Add(key)) continue;

                string tip = "";
                if (btn.iString > 0xFFFF) tip = ReadRemoteUnicodeString(hProc, (ulong)btn.iString, 220);
                if (string.IsNullOrEmpty(tip))
                {
                    int needLen = (int)SafeSend(tbHwnd, TB_GETBUTTONTEXTW, (IntPtr)btn.idCommand, IntPtr.Zero);
                    if (needLen > 0 && needLen < 500)
                    {
                        int tlen = (int)SafeSend(tbHwnd, TB_GETBUTTONTEXTW, (IntPtr)btn.idCommand, remote);
                        if (tlen > 0 && tlen < 500) tip = ReadRemoteUnicodeString(hProc, (ulong)remote.ToInt64(), Math.Min(250, tlen + 1));
                    }
                }

                int memMB;
                string exePath = GetProcessPathAndMem(pid, out memMB);
                string exeName = string.IsNullOrEmpty(exePath) ? "" : Path.GetFileNameWithoutExtension(exePath);
                if (td.uCallbackMessage == 0 && string.IsNullOrEmpty(exePath)) continue;

                // Skip redundant Windows Explorer built-in shell icons (Network / Volume / Power / Action Center)
                // that MacDesk already shows in the top Menu Bar; keep USB Safely Remove hardware icon!
                if (string.Equals(exeName, "explorer", StringComparison.OrdinalIgnoreCase))
                {
                    string lowTip = (tip ?? "").ToLowerInvariant();
                    bool isUsbEject = lowTip.Contains("安全删除") || lowTip.Contains("弹出") || lowTip.Contains("safely remove") || lowTip.Contains("eject");
                    if (!isUsbEject) continue;
                }
                string[] tipLines = string.IsNullOrEmpty(tip)
                    ? new string[0]
                    : tip.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
                string firstLine = tipLines.Length > 0 ? tipLines[0].Trim() : "";
                string shortTitle = FriendlyName(exeName, exePath, firstLine);

                // Clean single-line status subtitle (prefer informative tooltip text different from title)
                string statusText = "";
                if (tipLines.Length > 1) statusText = string.Join(" · ", tipLines, 1, Math.Min(2, tipLines.Length - 1)).Trim();
                else if (!string.IsNullOrEmpty(firstLine) && !string.Equals(firstLine, shortTitle, StringComparison.OrdinalIgnoreCase)) statusText = firstLine;
                if (statusText.Length > 60) statusText = statusText.Substring(0, 60);

                // uVersion in Win10 TRAYDATA: only treat exact 4 as NOTIFYICON_VERSION_4
                uint ver = (td.uVersion == 4) ? 4u : 0u;
                int srcW;
                string iconUrl = IconToPngDataUrl((IntPtr)td.hIcon, exePath, out srcW);
                bool hasWin = visPids.Contains(pid);

                outJson.Add("{"
                    + "\"hwnd\":\"" + td.hwnd.ToString() + "\","
                    + "\"uID\":" + td.uID.ToString() + ","
                    + "\"msg\":" + td.uCallbackMessage.ToString() + ","
                    + "\"pid\":" + pid.ToString() + ","
                    + "\"ver\":" + ver.ToString() + ","
                    + "\"zone\":\"" + zone + "\","
                    + "\"title\":\"" + JsonEsc(shortTitle) + "\","
                    + "\"status\":\"" + JsonEsc(statusText) + "\","
                    + "\"tip\":\"" + JsonEsc(string.IsNullOrEmpty(tip) ? shortTitle : tip) + "\","
                    + "\"exe\":\"" + JsonEsc(exeName) + "\","
                    + "\"path\":\"" + JsonEsc(exePath) + "\","
                    + "\"memMB\":" + memMB.ToString() + ","
                    + "\"hasWindow\":" + (hasWin ? "true" : "false") + ","
                    + "\"iconSmall\":" + ((srcW > 0 && srcW <= 20) ? "true" : "false") + ","
                    + "\"icon\":\"" + iconUrl + "\""
                    + "}");
            }
            }
            finally
            {
                if (hBtn.IsAllocated) hBtn.Free();
                if (hTd.IsAllocated) hTd.Free();
            }
        }
        finally
        {
            VirtualFreeEx(hProc, remote, UIntPtr.Zero, MEM_RELEASE);
            CloseHandle(hProc);
        }
    }

    static string ListAllJson(uint excludePid)
    {
        var items = new List<string>();
        var seen = new HashSet<string>();
        var visPids = CollectVisibleWindowPids();

        // 1. Overflow popup icons (Windows '^' hidden tray icons)
        IntPtr overflow = FindWindow("NotifyIconOverflowWindow", null);
        if (overflow != IntPtr.Zero)
        {
            IntPtr tbOver = FindWindowEx(overflow, IntPtr.Zero, "ToolbarWindow32", null);
            ScanToolbar(tbOver, "overflow", excludePid, visPids, items, seen);
        }

        // 2. Visible notification area icons (Shell_TrayWnd -> TrayNotifyWnd -> SysPager -> ToolbarWindow32)
        IntPtr tray = FindWindow("Shell_TrayWnd", null);
        if (tray != IntPtr.Zero)
        {
            IntPtr notify = FindWindowEx(tray, IntPtr.Zero, "TrayNotifyWnd", null);
            if (notify != IntPtr.Zero)
            {
                IntPtr pager = FindWindowEx(notify, IntPtr.Zero, "SysPager", null);
                IntPtr tbVis = pager != IntPtr.Zero
                    ? FindWindowEx(pager, IntPtr.Zero, "ToolbarWindow32", null)
                    : FindWindowEx(notify, IntPtr.Zero, "ToolbarWindow32", null);
                ScanToolbar(tbVis, "visible", excludePid, visPids, items, seen);
            }
        }

        return "[" + string.Join(",", items.ToArray()) + "]";
    }

    static IntPtr MakeWordPair(int lo, int hi)
    {
        ulong packed = (((ulong)(ushort)hi) << 16) | ((ulong)(ushort)lo);
        return (IntPtr)(long)packed;
    }

    static bool IsForegroundPid(uint pid)
    {
        if (pid == 0) return false;
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return false;
        uint fgPid;
        GetWindowThreadProcessId(fg, out fgPid);
        return fgPid == pid;
    }

    static bool TryRestoreAppWindow(uint pid)
    {
        if (pid == 0) return false;
        IntPtr bestVisible = IntPtr.Zero;
        IntPtr bestHidden = IntPtr.Zero;
        EnumWindows((h, lp) =>
        {
            try
            {
                uint p;
                GetWindowThreadProcessId(h, out p);
                if (p != pid) return true;
                int ex = GetWindowLong(h, GWL_EXSTYLE);
                if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
                int st = GetWindowLong(h, GWL_STYLE);
                bool hasTitle = GetWindowTextLength(h) > 0;
                bool hasCap = (st & WS_CAPTION) == WS_CAPTION;
                if (!hasTitle && !hasCap) return true;
                if (IsWindowVisible(h))
                {
                    if (bestVisible == IntPtr.Zero) bestVisible = h;
                }
                else if (hasTitle && hasCap && bestHidden == IntPtr.Zero)
                {
                    bestHidden = h;
                }
            }
            catch { }
            return true;
        }, IntPtr.Zero);

        IntPtr target = bestVisible != IntPtr.Zero ? bestVisible : bestHidden;
        if (target == IntPtr.Zero) return false;
        AllowSetForegroundWindow(pid);
        if (IsIconic(target)) ShowWindowAsync(target, SW_RESTORE);
        else ShowWindowAsync(target, SW_SHOW);
        BringWindowToTop(target);
        SetForegroundWindow(target);
        return true;
    }

    static bool HasVisibleWindowForPid(uint pid)
    {
        if (pid == 0) return false;
        bool found = false;
        EnumWindows((h, lp) =>
        {
            if (!IsWindowVisible(h)) return true;
            int ex = GetWindowLong(h, GWL_EXSTYLE);
            if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
            if (GetWindowTextLength(h) == 0) return true;
            uint p;
            GetWindowThreadProcessId(h, out p);
            if (p == pid) { found = true; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    static string ClickIconJson(ulong hwndVal, uint uID, uint uMsg, string kind, int x, int y, uint ver)
    {
        IntPtr hWnd = (IntPtr)hwndVal;
        if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return "{\"ok\":false,\"reason\":\"no-window\"}";

        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid != 0) AllowSetForegroundWindow(pid);
        SetForegroundWindow(hWnd);

        IntPtr wpV3 = (IntPtr)uID;
        IntPtr wpV4 = MakeWordPair(x, y);
        bool uipiBlocked = false;

        Action<int> postEv = (ev) =>
        {
            bool ok = (ver == 4)
                ? PostMessage(hWnd, uMsg, wpV4, MakeWordPair(ev, (int)uID))
                : PostMessage(hWnd, uMsg, wpV3, (IntPtr)ev);
            if (!ok && Marshal.GetLastWin32Error() == 5) uipiBlocked = true;
        };

        if (kind == "right")
        {
            postEv(WM_MOUSEMOVE);
            postEv(WM_RBUTTONDOWN);
            postEv(WM_RBUTTONUP);
            if (ver == 4) postEv(WM_CONTEXTMENU);
            return "{\"ok\":" + (!uipiBlocked ? "true" : "false") + ",\"uipi\":" + (uipiBlocked ? "true" : "false") + "}";
        }

        if (kind == "dbl")
        {
            postEv(WM_MOUSEMOVE);
            postEv(WM_LBUTTONDBLCLK);
            postEv(WM_LBUTTONUP);
            if (ver == 4) postEv(NIN_SELECT);
            Thread.Sleep(70);
            bool act = IsForegroundPid(pid);
            if (!act && !uipiBlocked) act = TryRestoreAppWindow(pid);
            return "{\"ok\":true,\"activated\":" + (act ? "true" : "false") + ",\"uipi\":" + (uipiBlocked ? "true" : "false") + "}";
        }

        bool hadWinBefore = HasVisibleWindowForPid(pid);

        // Smart single-click / open:
        // 1) Send clean v3 or v4 single-click (NO duplicate NIN_SELECT on v3 apps!)
        postEv(WM_MOUSEMOVE);
        postEv(WM_LBUTTONDOWN);
        postEv(WM_LBUTTONUP);
        if (ver == 4) postEv(NIN_SELECT);

        // 2) Wait 165ms so slower Electron/Qt toggle apps (Clash/WeChat/Snipaste) finish showing before deciding
        //    whether to auto-promote to double-click (prevents double-toggling apps open then immediately closed!).
        Thread.Sleep(165);
        bool activated = IsForegroundPid(pid) || (!hadWinBefore && HasVisibleWindowForPid(pid));
        if (!activated && !uipiBlocked)
        {
            postEv(WM_LBUTTONDBLCLK);
            postEv(WM_LBUTTONUP);
            Thread.Sleep(85);
            activated = IsForegroundPid(pid) || (!hadWinBefore && HasVisibleWindowForPid(pid));
        }
        if (!activated && !uipiBlocked && ver != 4)
        {
            PostMessage(hWnd, uMsg, wpV4, MakeWordPair(WM_LBUTTONUP, (int)uID));
            PostMessage(hWnd, uMsg, wpV4, MakeWordPair(NIN_SELECT, (int)uID));
            Thread.Sleep(60);
            activated = IsForegroundPid(pid) || (!hadWinBefore && HasVisibleWindowForPid(pid));
        }
        // 3) Final fallback: restore/foreground an existing main window of that PID
        if (!activated && !uipiBlocked)
        {
            activated = TryRestoreAppWindow(pid);
        }
        return "{\"ok\":" + (!uipiBlocked ? "true" : "false") + ",\"activated\":" + (activated ? "true" : "false") + ",\"uipi\":" + (uipiBlocked ? "true" : "false") + "}";
    }

    static readonly HashSet<string> PROTECTED_PROCS = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "explorer", "dwm", "csrss", "winlogon", "lsass", "svchost", "smss", "services", "system", "wininit", "sihost", "shellexperiencehost",
    };

    static string QuitPidJson(uint pid, bool force)
    {
        if (pid == 0) return "{\"ok\":false}";
        try
        {
            int dummyMem;
            string exePath = GetProcessPathAndMem(pid, out dummyMem);
            string exeName = string.IsNullOrEmpty(exePath) ? "" : Path.GetFileNameWithoutExtension(exePath);
            if (pid == (uint)Process.GetCurrentProcess().Id || (!string.IsNullOrEmpty(exeName) && PROTECTED_PROCS.Contains(exeName)))
            {
                return "{\"ok\":false,\"reason\":\"protected\"}";
            }
            if (force)
            {
                using (var p = Process.GetProcessById((int)pid))
                {
                    if (PROTECTED_PROCS.Contains(p.ProcessName)) return "{\"ok\":false,\"reason\":\"protected\"}";
                    p.Kill();
                }
                return "{\"ok\":true,\"forced\":true}";
            }
            int sent = 0;
            EnumWindows((h, lp) =>
            {
                uint p;
                GetWindowThreadProcessId(h, out p);
                if (p == pid)
                {
                    if (PostMessage(h, (uint)WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) sent++;
                }
                return true;
            }, IntPtr.Zero);
            if (sent == 0)
            {
                using (var p = Process.GetProcessById((int)pid))
                {
                    if (PROTECTED_PROCS.Contains(p.ProcessName)) return "{\"ok\":false,\"reason\":\"protected\"}";
                    if (!p.CloseMainWindow()) return "{\"ok\":false,\"needForce\":true}";
                }
            }
            return "{\"ok\":true,\"forced\":false}";
        }
        catch
        {
            return "{\"ok\":false,\"needForce\":true}";
        }
    }

    static void RunDaemon()
    {
        try { Console.InputEncoding = new UTF8Encoding(false); } catch { }
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;
            if (line == "QUIT") break;

            string reqId = "";
            if (line.StartsWith("REQ "))
            {
                int sp1 = line.IndexOf(' ', 4);
                if (sp1 > 4)
                {
                    reqId = line.Substring(4, sp1 - 4).Trim();
                    line = line.Substring(sp1 + 1).Trim();
                }
            }
            string prefix = string.IsNullOrEmpty(reqId) ? "RES " : ("RES " + reqId + " ");

            try
            {
                if (line.StartsWith("LIST"))
                {
                    uint ex = 0;
                    string[] parts = line.Split(' ');
                    if (parts.Length >= 2) uint.TryParse(parts[1], out ex);
                    Console.Out.WriteLine(prefix + ListAllJson(ex));
                    Console.Out.Flush();
                }
                else if (line.StartsWith("CLICK "))
                {
                    string[] p = line.Split(' ');
                    if (p.Length >= 8)
                    {
                        ulong hwnd = ulong.Parse(p[1]);
                        uint uid = uint.Parse(p[2]);
                        uint msg = uint.Parse(p[3]);
                        string kind = p[4];
                        int x = int.Parse(p[5]);
                        int y = int.Parse(p[6]);
                        uint ver = uint.Parse(p[7]);
                        Console.Out.WriteLine(prefix + ClickIconJson(hwnd, uid, msg, kind, x, y, ver));
                    }
                    else Console.Out.WriteLine(prefix + "{\"ok\":false}");
                    Console.Out.Flush();
                }
                else if (line.StartsWith("CLOSE "))
                {
                    string[] p = line.Split(' ');
                    uint pid = p.Length >= 2 ? uint.Parse(p[1]) : 0;
                    bool force = p.Length >= 3 && p[2] == "1";
                    Console.Out.WriteLine(prefix + QuitPidJson(pid, force));
                    Console.Out.Flush();
                }
                else
                {
                    Console.Out.WriteLine(prefix + "{\"ok\":false,\"reason\":\"unknown\"}");
                    Console.Out.Flush();
                }
            }
            catch
            {
                try { Console.Out.WriteLine(prefix + "{\"ok\":false}"); Console.Out.Flush(); } catch { break; }
            }
        }
    }

    static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        if (args.Length > 0 && args[0] == "daemon")
        {
            RunDaemon();
            return 0;
        }
        if (args.Length == 0 || args[0] == "list")
        {
            uint exPid = 0;
            if (args.Length >= 2) uint.TryParse(args[1], out exPid);
            Console.WriteLine(ListAllJson(exPid));
            return 0;
        }
        if (args[0] == "click" && args.Length >= 8)
        {
            ulong hwnd = ulong.Parse(args[1]);
            uint uid = uint.Parse(args[2]);
            uint msg = uint.Parse(args[3]);
            string kind = args[4];
            int x = int.Parse(args[5]);
            int y = int.Parse(args[6]);
            uint ver = uint.Parse(args[7]);
            Console.WriteLine(ClickIconJson(hwnd, uid, msg, kind, x, y, ver));
            return 0;
        }
        if (args[0] == "close" && args.Length >= 2)
        {
            uint pid = uint.Parse(args[1]);
            bool force = args.Length >= 3 && args[2] == "1";
            Console.WriteLine(QuitPidJson(pid, force));
            return 0;
        }
        if (args.Length >= 2 && args[0] == "selftest")
        {
            IntPtr tb = (IntPtr)ulong.Parse(args[1]);
            var items = new List<string>();
            var seen = new HashSet<string>();
            ScanToolbar(tb, "test", 0, new HashSet<uint>(), items, seen);
            Console.WriteLine("[" + string.Join(",", items.ToArray()) + "]");
            return 0;
        }
        return 1;
    }
}
