using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace MacDeskKeyHook
{
    internal static class Program
    {
        private const int WH_KEYBOARD_LL = 13;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;
        private const int WM_QUIT = 0x0012;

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
        private const ushort VK_MASK = 0xE8; // Unassigned virtual key used by PowerToys/AHK to mask Start Menu

        private const uint LLKHF_INJECTED = 0x10;
        private const uint INPUT_KEYBOARD = 1;
        private const uint KEYEVENTF_KEYUP = 0x0002;

        private static volatile bool interceptWinTap = true;
        private static volatile bool interceptWinS = true;
        private static volatile bool interceptWinA = true;
        private static volatile bool interceptVolKeys = false;
        private static volatile bool observeMediaKeys = false;

        private static bool winDown = false;
        private static bool otherKey = false;
        private static long winDownTick = 0;
        private static int swallowedKey = 0;

        private static IntPtr hookId = IntPtr.Zero;
        private static uint mainThreadId = 0;
        private static LowLevelKeyboardProc hookDelegate;

        private static readonly ConcurrentQueue<string> outQueue = new ConcurrentQueue<string>();
        private static readonly AutoResetEvent outSignal = new AutoResetEvent(false);
        private static volatile bool running = true;
        // Dead-man heartbeat: if Electron hangs and stops sending PING for >5s, pass all keys through!
        private static int lastPingTick = Environment.TickCount;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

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
        private struct INPUT
        {
            public uint type;
            public INPUTUNION u;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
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
        private static extern bool PostThreadMessage(uint threadId, uint msg, UIntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

        private const uint PM_NOREMOVE = 0x0000;
        private const uint WM_USER = 0x0400;

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        private static bool IsKeyDown(int vk)
        {
            return (GetAsyncKeyState(vk) & 0x8000) != 0;
        }

        private static INPUT KeyInput(ushort vk, bool keyUp)
        {
            INPUT inp = new INPUT();
            inp.type = INPUT_KEYBOARD;
            inp.u.ki.wVk = vk;
            inp.u.ki.wScan = 0;
            inp.u.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
            inp.u.ki.time = 0;
            inp.u.ki.dwExtraInfo = UIntPtr.Zero;
            return inp;
        }

        private static void Emit(string ev)
        {
            outQueue.Enqueue(ev);
            outSignal.Set();
        }

        // Send atomic [0xE8 DOWN, 0xE8 UP] so Windows Explorer will NOT open Start Menu when Win is released.
        private static void SendMaskOnly()
        {
            INPUT[] inputs = new INPUT[2];
            inputs[0] = KeyInput(VK_MASK, false);
            inputs[1] = KeyInput(VK_MASK, true);
            SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        // Send atomic [0xE8 DOWN, 0xE8 UP, winVk UP] and swallow original winVk UP so order is guaranteed.
        private static void SendMaskAndWinUp(ushort winVk)
        {
            INPUT[] inputs = new INPUT[3];
            inputs[0] = KeyInput(VK_MASK, false);
            inputs[1] = KeyInput(VK_MASK, true);
            inputs[2] = KeyInput(winVk, true);
            SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                KBDLLHOOKSTRUCT kb = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                // Always pass through injected keys (including our own 0xE8 mask & MacDesk SendKeys)
                if ((kb.flags & LLKHF_INJECTED) != 0)
                {
                    return CallNextHookEx(hookId, nCode, wParam, lParam);
                }

                // Dead-man safety: if Electron hasn't sent a heartbeat in >5s, pass everything through untouched
                if (unchecked((uint)(Environment.TickCount - Thread.VolatileRead(ref lastPingTick))) > 5000U)
                {
                    winDown = false;
                    otherKey = false;
                    swallowedKey = 0;
                    return CallNextHookEx(hookId, nCode, wParam, lParam);
                }

                int msg = wParam.ToInt32();
                int vk = (int)kb.vkCode;
                bool isDown = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
                bool isUp = (msg == WM_KEYUP || msg == WM_SYSKEYUP);

                // Hardware Volume keys: swallow cleanly BEFORE explorer.exe sees them (zero Win10 black-box flash!)
                if (interceptVolKeys && (vk == VK_VOLUME_UP || vk == VK_VOLUME_DOWN || vk == VK_VOLUME_MUTE))
                {
                    bool noCtrlAltWin = !IsKeyDown(VK_CONTROL) && !IsKeyDown(VK_MENU) && !IsKeyDown(VK_LWIN) && !IsKeyDown(VK_RWIN);
                    if (noCtrlAltWin)
                    {
                        if (isDown)
                        {
                            bool fine = IsKeyDown(VK_SHIFT);
                            if (vk == VK_VOLUME_UP) Emit(fine ? "VOL_UP_FINE" : "VOL_UP");
                            else if (vk == VK_VOLUME_DOWN) Emit(fine ? "VOL_DOWN_FINE" : "VOL_DOWN");
                            else Emit("VOL_MUTE");
                        }
                        if (isDown || isUp) return (IntPtr)1;
                    }
                }

                // Hardware Media keys: observe ONLY (never swallow so every player keeps working!)
                if (observeMediaKeys && isDown)
                {
                    if (vk == VK_MEDIA_PLAY_PAUSE) Emit("MEDIA_PLAYPAUSE");
                    else if (vk == VK_MEDIA_NEXT) Emit("MEDIA_NEXT");
                    else if (vk == VK_MEDIA_PREV) Emit("MEDIA_PREV");
                }

                if (vk == VK_LWIN || vk == VK_RWIN)
                {
                    if (isDown)
                    {
                        if (!winDown)
                        {
                            winDown = true;
                            otherKey = false;
                            winDownTick = Environment.TickCount;
                        }
                    }
                    else if (isUp)
                    {
                        bool noMods = !IsKeyDown(VK_CONTROL) && !IsKeyDown(VK_MENU) && !IsKeyDown(VK_SHIFT);
                        long elapsed = unchecked((uint)(Environment.TickCount - winDownTick));
                        bool pureTap = winDown && !otherKey && noMods && interceptWinTap;
                        winDown = false;
                        otherKey = false;

                        if (pureTap)
                        {
                            SendMaskAndWinUp((ushort)vk);
                            if (elapsed < 750)
                            {
                                Emit("WIN_TAP");
                            }
                            return (IntPtr)1;
                        }
                    }
                    return CallNextHookEx(hookId, nCode, wParam, lParam);
                }

                // Recover cleanly if Win key was released across Lock Screen / UAC
                if (winDown && !IsKeyDown(VK_LWIN) && !IsKeyDown(VK_RWIN))
                {
                    winDown = false;
                    otherKey = false;
                }

                // Swallow matching keyup of an intercepted Win+S / Win+A
                if (isUp && swallowedKey != 0 && vk == swallowedKey)
                {
                    swallowedKey = 0;
                    return (IntPtr)1;
                }

                if (winDown && isDown)
                {
                    otherKey = true;
                    // Swallow key auto-repeat if we already intercepted this key
                    if (swallowedKey != 0 && vk == swallowedKey)
                    {
                        return (IntPtr)1;
                    }
                    bool noOtherMods = !IsKeyDown(VK_SHIFT) && !IsKeyDown(VK_CONTROL) && !IsKeyDown(VK_MENU);

                    if (noOtherMods && vk == VK_S && interceptWinS)
                    {
                        swallowedKey = VK_S;
                        SendMaskOnly();
                        Emit("WIN_S");
                        return (IntPtr)1;
                    }
                    if (noOtherMods && vk == VK_A && interceptWinA)
                    {
                        swallowedKey = VK_A;
                        SendMaskOnly();
                        Emit("WIN_A");
                        return (IntPtr)1;
                    }
                }
            }
            return CallNextHookEx(hookId, nCode, wParam, lParam);
        }

        private static void WriterLoop()
        {
            while (running)
            {
                outSignal.WaitOne(250);
                string line;
                while (outQueue.TryDequeue(out line))
                {
                    try
                    {
                        Console.Out.WriteLine(line);
                        Console.Out.Flush();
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
                // The main thread's message queue is created before this thread starts, so this normally
                // succeeds; if it does not (or the main thread is stuck), never leave an orphaned hook behind.
                bool posted = false;
                try { posted = mainThreadId != 0 && PostThreadMessage(mainThreadId, WM_QUIT, UIntPtr.Zero, IntPtr.Zero); } catch { }
                if (!posted)
                {
                    try { if (hookId != IntPtr.Zero) UnhookWindowsHookEx(hookId); } catch { }
                    Environment.Exit(0);
                }
                else
                {
                    // Safety net: if the message loop does not exit promptly, force the process down.
                    Thread.Sleep(3000);
                    Environment.Exit(0);
                }
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length >= 3)
            {
                interceptWinTap = args[0] == "1";
                interceptWinS = args[1] == "1";
                interceptWinA = args[2] == "1";
                if (args.Length >= 4) interceptVolKeys = args[3] == "1";
                if (args.Length >= 5) observeMediaKeys = args[4] == "1";
            }

            mainThreadId = GetCurrentThreadId();
            // Force creation of this thread's message queue BEFORE the stdin reader can post WM_QUIT to it
            // (PostThreadMessage fails on a thread that has no queue yet -> hook process would run forever).
            MSG peekMsg;
            PeekMessage(out peekMsg, IntPtr.Zero, WM_USER, WM_USER, PM_NOREMOVE);

            Thread writer = new Thread(WriterLoop) { IsBackground = true };
            writer.Start();

            Thread reader = new Thread(ReaderLoop) { IsBackground = true };
            reader.Start();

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

            Emit("READY");

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }

            UnhookWindowsHookEx(hookId);
            running = false;
            outSignal.Set();
            return 0;
        }
    }
}
