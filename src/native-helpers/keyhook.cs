using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace MacDeskKeyHook
{
    // Ultra-lightweight, zero-allocation, zero-SendInput-reentrancy WH_KEYBOARD_LL standalone helper.
    // Offloads SendInput and stdout writes to a dedicated WriterLoop thread so HookCallback returns in <5us.
    internal static class Program
    {
        private const int WH_KEYBOARD_LL = 13;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;
        private const int WM_QUIT = 0x0012;
        private const uint PM_NOREMOVE = 0x0000;
        private const uint WM_USER = 0x0400;

        private const int VK_SHIFT = 0x10;
        private const int VK_CONTROL = 0x11;
        private const int VK_MENU = 0x12;
        private const int VK_LWIN = 0x5B;
        private const int VK_RWIN = 0x5C;
        private const int VK_A = 0x41;
        private const int VK_S = 0x53;
        private const int VK_VOLUME_MUTE = 0xAD;
        private const int VK_VOLUME_DOWN = 0xAE;
        private const int VK_VOLUME_UP = 0xAF;
        private const int VK_MEDIA_NEXT = 0xB0;
        private const int VK_MEDIA_PREV = 0xB1;
        private const int VK_MEDIA_PLAY_PAUSE = 0xB3;
        private const ushort VK_MASK = 0xE8;
        private const uint LLKHF_INJECTED = 0x10;
        private const uint INPUT_KEYBOARD = 1;
        private const uint KEYEVENTF_KEYUP = 0x0002;

        private static volatile bool interceptWinTap = false;
        private static volatile bool interceptWinS = false;
        private static volatile bool interceptWinA = false;
        private static volatile bool interceptVolKeys = false;
        private static volatile bool observeMediaKeys = false;
        private static volatile bool running = true;

        private static bool winDown = false;
        private static bool otherKey = false;
        private static long winDownTick = 0;
        private static int swallowedKey = 0;
        private static int lastPingTick = Environment.TickCount;

        private static IntPtr hookId = IntPtr.Zero;
        private static uint mainThreadId = 0;
        private static LowLevelKeyboardProc hookDelegate;

        private const int RING_MASK = 63;
        private static readonly int[] ring = new int[64];
        private static int ringHead = 0;
        private static int ringTail = 0;
        private static readonly AutoResetEvent outSignal = new AutoResetEvent(false);

        private const int ACT_READY = 1;
        private const int ACT_WIN_TAP = 2;
        private const int ACT_WIN_S = 3;
        private const int ACT_WIN_A = 4;
        private const int ACT_VOL_UP = 5;
        private const int ACT_VOL_UP_FINE = 6;
        private const int ACT_VOL_DOWN = 7;
        private const int ACT_VOL_DOWN_FINE = 8;
        private const int ACT_VOL_MUTE = 9;
        private const int ACT_MEDIA_PP = 10;
        private const int ACT_MEDIA_NEXT = 11;
        private const int ACT_MEDIA_PREV = 12;
        private const int ACT_SEND_MASK = 100;
        private const int ACT_SEND_MASK_WIN_UP = 101;

        private static readonly string[] EVENT_NAMES = new string[]
        {
            "", "READY", "WIN_TAP", "WIN_S", "WIN_A",
            "VOL_UP", "VOL_UP_FINE", "VOL_DOWN", "VOL_DOWN_FINE", "VOL_MUTE",
            "MEDIA_PLAYPAUSE", "MEDIA_NEXT", "MEDIA_PREV",
        };

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public UIntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int ptX;
            public int ptY;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT { public uint type; public InputUnion u; }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx, dy;
            public uint mouseData, dwFlags, time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk, wScan;
            public uint dwFlags, time;
            public UIntPtr dwExtraInfo;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")]
        private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
        [DllImport("user32.dll")]
        private static extern bool TranslateMessage(ref MSG lpMsg);
        [DllImport("user32.dll")]
        private static extern IntPtr DispatchMessage(ref MSG lpMsg);
        [DllImport("user32.dll")]
        private static extern bool PostThreadMessage(uint idThread, uint Msg, UIntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);
        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        private static bool IsKeyDown(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

        private static INPUT KeyInput(ushort vk, bool keyUp)
        {
            INPUT inp = new INPUT();
            inp.type = INPUT_KEYBOARD;
            inp.u.ki.wVk = vk;
            inp.u.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
            inp.u.ki.dwExtraInfo = UIntPtr.Zero;
            return inp;
        }

        private static void EnqueueAction(int act, int arg = 0)
        {
            int next = (ringTail + 1) & RING_MASK;
            if (next != Thread.VolatileRead(ref ringHead))
            {
                ring[ringTail] = (act << 16) | (arg & 0xFFFF);
                Thread.VolatileWrite(ref ringTail, next);
            }
            outSignal.Set();
        }

        private static readonly INPUT[] maskOnlyBuf = new INPUT[2];
        private static readonly INPUT[] maskWinUpBuf = new INPUT[3];
        private static readonly int INPUT_SIZE = Marshal.SizeOf(typeof(INPUT));

        private static void SendMaskOnly()
        {
            maskOnlyBuf[0] = KeyInput(VK_MASK, false);
            maskOnlyBuf[1] = KeyInput(VK_MASK, true);
            SendInput(2, maskOnlyBuf, INPUT_SIZE);
        }

        private static void SendMaskAndWinUp(ushort winVk)
        {
            maskWinUpBuf[0] = KeyInput(VK_MASK, false);
            maskWinUpBuf[1] = KeyInput(VK_MASK, true);
            maskWinUpBuf[2] = KeyInput(winVk, true);
            SendInput(3, maskWinUpBuf, INPUT_SIZE);
        }

        private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                try
                {
                    int vk = Marshal.ReadInt32(lParam, 0);
                    uint flags = (uint)Marshal.ReadInt32(lParam, 8);
                    if ((flags & LLKHF_INJECTED) != 0) return CallNextHookEx(hookId, nCode, wParam, lParam);
                    if (unchecked((uint)(Environment.TickCount - Thread.VolatileRead(ref lastPingTick))) > 5000U)
                    {
                        winDown = false; otherKey = false; swallowedKey = 0;
                        return CallNextHookEx(hookId, nCode, wParam, lParam);
                    }

                    int msg = wParam.ToInt32();
                    bool isDown = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
                    bool isUp = (msg == WM_KEYUP || msg == WM_SYSKEYUP);

                    if (interceptVolKeys && (vk == VK_VOLUME_UP || vk == VK_VOLUME_DOWN || vk == VK_VOLUME_MUTE))
                    {
                        bool noCtrlAltWin = !IsKeyDown(VK_CONTROL) && !IsKeyDown(VK_MENU) && !IsKeyDown(VK_LWIN) && !IsKeyDown(VK_RWIN);
                        if (noCtrlAltWin)
                        {
                            if (isDown)
                            {
                                bool fine = IsKeyDown(VK_SHIFT);
                                if (vk == VK_VOLUME_UP) EnqueueAction(fine ? ACT_VOL_UP_FINE : ACT_VOL_UP);
                                else if (vk == VK_VOLUME_DOWN) EnqueueAction(fine ? ACT_VOL_DOWN_FINE : ACT_VOL_DOWN);
                                else EnqueueAction(ACT_VOL_MUTE);
                            }
                            if (isDown || isUp) return (IntPtr)1;
                        }
                    }

                    if (observeMediaKeys && isDown)
                    {
                        if (vk == VK_MEDIA_PLAY_PAUSE) EnqueueAction(ACT_MEDIA_PP);
                        else if (vk == VK_MEDIA_NEXT) EnqueueAction(ACT_MEDIA_NEXT);
                        else if (vk == VK_MEDIA_PREV) EnqueueAction(ACT_MEDIA_PREV);
                    }

                    if (vk == VK_LWIN || vk == VK_RWIN)
                    {
                        if (isDown)
                        {
                            if (!winDown) { winDown = true; otherKey = false; winDownTick = Environment.TickCount; }
                        }
                        else if (isUp)
                        {
                            bool noMods = !IsKeyDown(VK_CONTROL) && !IsKeyDown(VK_MENU) && !IsKeyDown(VK_SHIFT);
                            long elapsed = unchecked((uint)(Environment.TickCount - winDownTick));
                            bool pureTap = winDown && !otherKey && noMods && interceptWinTap;
                            winDown = false; otherKey = false;
                            if (pureTap)
                            {
                                EnqueueAction(ACT_SEND_MASK_WIN_UP, vk);
                                if (elapsed < 750) EnqueueAction(ACT_WIN_TAP);
                                return (IntPtr)1;
                            }
                        }
                        return CallNextHookEx(hookId, nCode, wParam, lParam);
                    }

                    if (winDown && !IsKeyDown(VK_LWIN) && !IsKeyDown(VK_RWIN))
                    {
                        winDown = false; otherKey = false; swallowedKey = 0;
                    }
                    if (isUp && swallowedKey != 0 && vk == swallowedKey)
                    {
                        swallowedKey = 0;
                        return (IntPtr)1;
                    }
                    if (winDown && isDown)
                    {
                        otherKey = true;
                        if (swallowedKey != 0 && vk == swallowedKey) return (IntPtr)1;
                        bool noOtherMods = !IsKeyDown(VK_SHIFT) && !IsKeyDown(VK_CONTROL) && !IsKeyDown(VK_MENU);
                        if (noOtherMods && vk == VK_S && interceptWinS) { swallowedKey = VK_S; EnqueueAction(ACT_SEND_MASK); EnqueueAction(ACT_WIN_S); return (IntPtr)1; }
                        if (noOtherMods && vk == VK_A && interceptWinA) { swallowedKey = VK_A; EnqueueAction(ACT_SEND_MASK); EnqueueAction(ACT_WIN_A); return (IntPtr)1; }
                    }
                }
                catch { }
            }
            return CallNextHookEx(hookId, nCode, wParam, lParam);
        }

        private static void WriterLoop()
        {
            while (running)
            {
                outSignal.WaitOne();
                int head;
                while ((head = Thread.VolatileRead(ref ringHead)) != Thread.VolatileRead(ref ringTail))
                {
                    int item = ring[head];
                    Thread.VolatileWrite(ref ringHead, (head + 1) & RING_MASK);
                    int act = (item >> 16) & 0xFFFF;
                    int arg = item & 0xFFFF;
                    try
                    {
                        if (act == ACT_SEND_MASK) SendMaskOnly();
                        else if (act == ACT_SEND_MASK_WIN_UP) SendMaskAndWinUp((ushort)arg);
                        else if (act > 0 && act < EVENT_NAMES.Length)
                        {
                            Console.Out.WriteLine(EVENT_NAMES[act]);
                            Console.Out.Flush();
                        }
                    }
                    catch { return; }
                }
            }
        }

        private static void ReaderLoop()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    line = line.Trim();
                    Thread.VolatileWrite(ref lastPingTick, Environment.TickCount);
                    if (line == "QUIT") break;
                    if (line == "PING") continue;
                    if (line.StartsWith("CFG "))
                    {
                        string[] parts = line.Split(' ');
                        if (parts.Length >= 4)
                        {
                            interceptWinTap = parts[1] == "1";
                            interceptWinS = parts[2] == "1";
                            interceptWinA = parts[3] == "1";
                            if (parts.Length >= 5) interceptVolKeys = parts[4] == "1";
                            if (parts.Length >= 6) observeMediaKeys = parts[5] == "1";
                        }
                    }
                }
            }
            catch { }
            finally
            {
                running = false;
                outSignal.Set();
                bool posted = false;
                try { posted = mainThreadId != 0 && PostThreadMessage(mainThreadId, WM_QUIT, UIntPtr.Zero, IntPtr.Zero); } catch { }
                if (!posted)
                {
                    IntPtr h = hookId;
                    try { if (h != IntPtr.Zero) UnhookWindowsHookEx(h); } catch { }
                    Environment.Exit(0);
                }
                else
                {
                    Thread.Sleep(2000);
                    Environment.Exit(0);
                }
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            try { System.Runtime.GCSettings.LatencyMode = System.Runtime.GCLatencyMode.SustainedLowLatency; } catch { }
            if (args.Length >= 3)
            {
                interceptWinTap = args[0] == "1";
                interceptWinS = args[1] == "1";
                interceptWinA = args[2] == "1";
                if (args.Length >= 4) interceptVolKeys = args[3] == "1";
                if (args.Length >= 5) observeMediaKeys = args[4] == "1";
            }

            mainThreadId = GetCurrentThreadId();
            MSG peekMsg;
            PeekMessage(out peekMsg, IntPtr.Zero, WM_USER, WM_USER, PM_NOREMOVE);

            hookDelegate = HookCallback;
            using (Process curProc = Process.GetCurrentProcess())
            using (ProcessModule curMod = curProc.MainModule)
            {
                hookId = SetWindowsHookEx(WH_KEYBOARD_LL, hookDelegate, GetModuleHandle(curMod.ModuleName), 0);
            }

            if (hookId == IntPtr.Zero)
            {
                Console.Error.WriteLine("SetWindowsHookEx failed: " + Marshal.GetLastWin32Error());
                return 1;
            }

            Thread writer = new Thread(WriterLoop) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
            writer.Start();

            Thread reader = new Thread(ReaderLoop) { IsBackground = true };
            reader.Start();

            EnqueueAction(ACT_READY);

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }
            running = false;
            outSignal.Set();
            try { if (hookId != IntPtr.Zero) UnhookWindowsHookEx(hookId); } catch { }
            return 0;
        }
    }
}
