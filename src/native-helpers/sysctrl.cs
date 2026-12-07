using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Management;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;
#if HAS_SMTC
using Windows.Foundation;
using Windows.Media.Control;
using Windows.Storage.Streams;
#endif

namespace MacDeskSysCtrl
{
    // Ultra-lightweight persistent native helper for:
    //   1) Windows CoreAudio Master Volume & Mute (<1ms) + real-time IAudioEndpointVolumeCallback
    //      + Output Device Switching (IPolicyConfig) + Per-App Volume Mixer (IAudioSessionManager2)
    //   2) Windows 10 native Volume/Media OSD suppressor (NativeHWNDHost/DirectUIHWND + SetWinEventHook)
    //   3) External Monitor Hardware DDC/CI Brightness (dxva2.dll) + Laptop WMI Panel Brightness
    //      with a non-blocking latest-value coalescing worker thread (zero slider lag!)
    //   4) Physical NIC live rx/tx byte counters (queried only on GET)
    //
    // Protocol (UTF-8 lines):
    //   GET            -> STATE <vol> <muted> <bri> <rx> <tx> <briMode>
    //   VOL <0-100>    -> STATE ...
    //   VOLSTEP <d>    -> STATE ...
    //   MUTE <0|1>     -> STATE ...
    //   TOGGLEMUTE     -> STATE ...
    //   LISTAUDIO      -> AUDIO <json>
    //   SETDEV <id>    -> STATE ... + AUDIO <json>
    //   APPVOL <k> <v> -> AUDIO <json>
    //   APPMUTE <k> <m>-> AUDIO <json>
    //   HIDEOSD <0|1>  -> suppress / restore Win10 native Volume/Media black box
    //   BRI <0-100>    -> STATE ...  (immediate <0.5ms ack; hardware write coalesced on worker thread)
    //   REFRESHDISPLAY -> re-probes DDC/CI & WMI monitors -> STATE ...
    //   GUARD <json>   -> store crash-guard actions (latest wins; "GUARD null" clears), no reply
    //   QUIT           -> clean exit (restores Win10 OSD if hidden; crash guard NOT applied)
    //   stdin EOF without QUIT (parent Electron crashed / was killed) -> apply crash guard, then exit
    internal static class Program
    {
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentProcessId();

        private static readonly uint SelfPid = GetCurrentProcessId();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool K32EmptyWorkingSet(IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetProcessWorkingSetSize(IntPtr hProcess, IntPtr dwMinimumWorkingSetSize, IntPtr dwMaximumWorkingSetSize);

        private static readonly Guid MACDESK_VOL_CTX = new Guid("7A4D4143-4445-534B-564F-4C554D453031");

        // ---------- CoreAudio COM ----------
        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
        private class MMDeviceEnumeratorComObject { }

        [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
        private class CPolicyConfigClient { }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROPERTYKEY
        {
            public Guid fmtid;
            public uint pid;
            public PROPERTYKEY(Guid fmtid, uint pid) { this.fmtid = fmtid; this.pid = pid; }
        }

        // Exact 24-byte x64 PROPVARIANT layout (vt@0, union pointer@8)
        [StructLayout(LayoutKind.Explicit, Size = 24)]
        private struct PROPVARIANT
        {
            [FieldOffset(0)] public ushort vt;
            [FieldOffset(8)] public IntPtr pwszVal;
        }

        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PROPVARIANT pvar);

        private static readonly PROPERTYKEY PKEY_Device_FriendlyName = new PROPERTYKEY(new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), 14);
        private static readonly PROPERTYKEY PKEY_Device_DeviceDesc = new PROPERTYKEY(new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), 2);

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceEnumerator
        {
            [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
            [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
            [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
            [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr pClient);
            [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr pClient);
        }

        [ComImport, Guid("7991EEC9-7E89-4D85-8390-6C703CEC60C0"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMNotificationClient
        {
            [PreserveSig] int OnDeviceStateChanged([MarshalAs(UnmanagedType.LPWStr)] string deviceId, uint newState);
            [PreserveSig] int OnDeviceAdded([MarshalAs(UnmanagedType.LPWStr)] string pwstrDeviceId);
            [PreserveSig] int OnDeviceRemoved([MarshalAs(UnmanagedType.LPWStr)] string deviceId);
            [PreserveSig] int OnDefaultDeviceChanged(int flow, int role, [MarshalAs(UnmanagedType.LPWStr)] string defaultDeviceId);
            [PreserveSig] int OnPropertyValueChanged([MarshalAs(UnmanagedType.LPWStr)] string pwstrDeviceId, PROPERTYKEY key);
        }

        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceCollection
        {
            [PreserveSig] int GetCount(out uint pcDevices);
            [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDevice
        {
            [PreserveSig] int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
            [PreserveSig] int OpenPropertyStore(uint stgmAccess, out IPropertyStore ppProperties);
            [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
            [PreserveSig] int GetState(out uint pdwState);
        }

        [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPropertyStore
        {
            [PreserveSig] int GetCount(out uint cProps);
            [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
            [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
            [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
            [PreserveSig] int Commit();
        }

        [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioEndpointVolume
        {
            [PreserveSig] int RegisterControlChangeNotify(IntPtr pNotify);
            [PreserveSig] int UnregisterControlChangeNotify(IntPtr pNotify);
            [PreserveSig] int GetChannelCount(out uint pnChannelCount);
            [PreserveSig] int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
            [PreserveSig] int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
            [PreserveSig] int GetMasterVolumeLevel(out float pfLevelDB);
            [PreserveSig] int GetMasterVolumeLevelScalar(out float pfLevel);
            [PreserveSig] int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
            [PreserveSig] int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
            [PreserveSig] int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
            [PreserveSig] int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
            [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
            [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
        }

        [ComImport, Guid("657804FA-D6AD-4496-8A60-352752AF4F89"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioEndpointVolumeCallback
        {
            [PreserveSig] int OnNotify(IntPtr pNotify);
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct AUDIO_VOLUME_NOTIFICATION_DATA
        {
            public Guid guidEventContext;
            [MarshalAs(UnmanagedType.Bool)] public bool bMuted;
            public float fMasterVolume;
            public uint nChannels;
        }

        [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionManager2
        {
            [PreserveSig] int GetAudioSessionControl(IntPtr AudioSessionGuid, uint StreamFlags, [MarshalAs(UnmanagedType.IUnknown)] out object SessionControl);
            [PreserveSig] int GetSimpleAudioVolume(IntPtr AudioSessionGuid, uint StreamFlags, out ISimpleAudioVolume AudioVolume);
            [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
            [PreserveSig] int RegisterSessionNotification(IntPtr SessionNotification);
            [PreserveSig] int UnregisterSessionNotification(IntPtr SessionNotification);
            [PreserveSig] int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string sessionID, IntPtr duckNotification);
            [PreserveSig] int UnregisterDuckNotification(IntPtr duckNotification);
        }

        [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionEnumerator
        {
            [PreserveSig] int GetCount(out int SessionCount);
            [PreserveSig] int GetSession(int SessionIndex, [MarshalAs(UnmanagedType.IUnknown)] out object Session);
        }

        [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionControl2
        {
            // Inherited IAudioSessionControl slots (exact vtable order)
            [PreserveSig] int GetState(out int pRetVal);
            [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
            [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
            [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
            [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
            [PreserveSig] int GetGroupingParam(out Guid pRetVal);
            [PreserveSig] int SetGroupingParam(ref Guid Override, ref Guid EventContext);
            [PreserveSig] int RegisterAudioSessionNotification(IntPtr NewNotification);
            [PreserveSig] int UnregisterAudioSessionNotification(IntPtr NewNotification);
            // IAudioSessionControl2 unique slots
            [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
            [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
            [PreserveSig] int GetProcessId(out uint pRetVal);
            [PreserveSig] int IsSystemSoundsSession();
            [PreserveSig] int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
        }

        [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface ISimpleAudioVolume
        {
            [PreserveSig] int SetMasterVolume(float fLevel, ref Guid EventContext);
            [PreserveSig] int GetMasterVolume(out float pfLevel);
            [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid EventContext);
            [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
        }

        [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioMeterInformation
        {
            [PreserveSig] int GetPeakValue(out float pfPeak);
        }

        [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPolicyConfig
        {
            [PreserveSig] int GetMixFormat();
            [PreserveSig] int GetDeviceFormat();
            [PreserveSig] int ResetDeviceFormat();
            [PreserveSig] int SetDeviceFormat();
            [PreserveSig] int GetProcessingPeriod();
            [PreserveSig] int SetProcessingPeriod();
            [PreserveSig] int GetShareMode();
            [PreserveSig] int SetShareMode();
            [PreserveSig] int GetPropertyValue();
            [PreserveSig] int SetPropertyValue();
            [PreserveSig] int SetDefaultEndpoint([In, MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, [In] int eRole);
            [PreserveSig] int SetEndpointVisibility();
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

        private sealed class PidPathEntry
        {
            public string Path;
            public int Tick;
        }
        private static readonly object pidPathLock = new object();
        private static readonly Dictionary<uint, PidPathEntry> pidPathCache = new Dictionary<uint, PidPathEntry>();

        private static string GetProcessImagePath(uint pid)
        {
            if (pid == 0) return "";
            int now = Environment.TickCount;
            lock (pidPathLock)
            {
                PidPathEntry hit;
                if (pidPathCache.TryGetValue(pid, out hit))
                {
                    uint ttl = string.IsNullOrEmpty(hit.Path) ? 4000U : 45000U;
                    if (unchecked((uint)(now - hit.Tick)) < ttl) return hit.Path;
                }
            }
            string resolved = "";
            IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
            if (h != IntPtr.Zero)
            {
                try
                {
                    var sb = new StringBuilder(512);
                    uint sz = (uint)sb.Capacity;
                    if (QueryFullProcessImageName(h, 0, sb, ref sz) && sz > 0) resolved = sb.ToString();
                }
                catch { }
                finally { CloseHandle(h); }
            }
            lock (pidPathLock)
            {
                if (pidPathCache.Count > 512) pidPathCache.Clear();
                pidPathCache[pid] = new PidPathEntry { Path = resolved, Tick = now };
            }
            return resolved;
        }

        private static string ReadDeviceProp(IMMDevice dev, PROPERTYKEY key)
        {
            IPropertyStore store = null;
            PROPVARIANT pv = new PROPVARIANT();
            try
            {
                if (dev.OpenPropertyStore(0, out store) != 0 || store == null) return "";
                if (store.GetValue(ref key, out pv) != 0) return "";
                if (pv.vt == 31 && pv.pwszVal != IntPtr.Zero)
                    return Marshal.PtrToStringUni(pv.pwszVal) ?? "";
                return "";
            }
            catch { return ""; }
            finally
            {
                try { PropVariantClear(ref pv); } catch { }
                if (store != null) try { Marshal.ReleaseComObject(store); } catch { }
            }
        }

        private static string InferDeviceKind(string fullName, string desc)
        {
            string s = ((fullName ?? "") + " " + (desc ?? "")).ToLowerInvariant();
            if (s.Contains("bluetooth") || s.Contains("蓝牙") || s.Contains("airpods") || s.Contains("buds") || s.Contains("hands-free") || s.Contains("bth")) return "bluetooth";
            if (s.Contains("headphone") || s.Contains("headset") || s.Contains("earphone") || s.Contains("耳机") || s.Contains("耳麦")) return "headphones";
            if (s.Contains("hdmi") || s.Contains("display") || s.Contains("monitor") || s.Contains("nvidia") || s.Contains("amd") || s.Contains("显示器") || s.Contains("电视")) return "hdmi";
            if (s.Contains("usb") || s.Contains("dac")) return "usb";
            return "speaker";
        }

        private static string ShortDeviceName(string friendly, string desc)
        {
            string d = Regex.Replace((desc ?? "").Trim(), "\\s+", " ");
            string f = Regex.Replace((friendly ?? "").Trim(), "\\s+", " ");
            if (string.IsNullOrEmpty(f)) return string.IsNullOrEmpty(d) ? "扬声器" : d;
            int l = f.IndexOf('(');
            int r = f.LastIndexOf(')');
            if (l > 0 && r > l + 1)
            {
                string inner = f.Substring(l + 1, r - l - 1).Trim();
                string low = inner.ToLowerInvariant();
                bool genericDrv = low.Contains("realtek") || low.Contains("high definition audio") || low.Contains("intel") || low.Contains("amd") || low.Contains("nvidia") || low.Contains("usb audio");
                string prefix = f.Substring(0, l).Trim();
                bool genericPrefix = prefix == "耳机" || prefix == "头戴式耳机" || prefix.Equals("Headphones", StringComparison.OrdinalIgnoreCase) || prefix.Equals("Headset", StringComparison.OrdinalIgnoreCase);
                if (genericPrefix && !genericDrv)
                {
                    inner = Regex.Replace(inner, "\\s*(Stereo|Hands-Free AG Audio|Hands-Free|AG Audio)$", "", RegexOptions.IgnoreCase).Trim();
                    if (inner.Length > 0) return inner.Length > 20 ? inner.Substring(0, 20) : inner;
                }
                if (!string.IsNullOrEmpty(prefix)) return prefix.Length > 20 ? prefix.Substring(0, 20) : prefix;
            }
            if (!string.IsNullOrEmpty(d) && d.Length <= 20) return d;
            return f.Length > 20 ? f.Substring(0, 20) : f;
        }

        private static volatile string currentDeviceShortName = "扬声器";

        private static bool GetDefaultRenderEndpoint(IMMDeviceEnumerator en, out IMMDevice dev)
        {
            dev = null;
            if (en == null) return false;
            if (en.GetDefaultAudioEndpoint(0, 1, out dev) == 0 && dev != null) return true; // eMultimedia
            if (en.GetDefaultAudioEndpoint(0, 0, out dev) == 0 && dev != null) return true; // eConsole fallback
            dev = null;
            return false;
        }

        private static void WithAudio(Action<IAudioEndpointVolume> fn)
        {
            IMMDeviceEnumerator en = null;
            IMMDevice dev = null;
            object rawObj = null;
            try
            {
                en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                if (!GetDefaultRenderEndpoint(en, out dev)) return;
                Guid iid = typeof(IAudioEndpointVolume).GUID;
                if (dev.Activate(ref iid, 23, IntPtr.Zero, out rawObj) != 0 || rawObj == null) return;
                var aev = rawObj as IAudioEndpointVolume;
                if (aev != null) fn(aev);
            }
            catch { }
            finally
            {
                if (rawObj != null) try { Marshal.ReleaseComObject(rawObj); } catch { }
                if (dev != null) try { Marshal.ReleaseComObject(dev); } catch { }
                if (en != null) try { Marshal.ReleaseComObject(en); } catch { }
            }
        }

        private static void ReadAudio(out int vol, out bool muted)
        {
            int v = 50;
            bool m = false;
            WithAudio(aev =>
            {
                float level;
                if (aev.GetMasterVolumeLevelScalar(out level) == 0)
                    v = Math.Max(0, Math.Min(100, (int)Math.Round(level * 100.0)));
                bool mu;
                if (aev.GetMute(out mu) == 0) m = mu;
            });
            vol = v;
            muted = m;
        }

        private static void SetAudioVolume(int pct)
        {
            pct = Math.Max(0, Math.Min(100, pct));
            WithAudio(aev =>
            {
                Guid g = MACDESK_VOL_CTX;
                aev.SetMasterVolumeLevelScalar(pct / 100.0f, ref g);
                if (pct > 0) aev.SetMute(false, ref g);
            });
        }

        private static void StepAudioVolume(int delta)
        {
            WithAudio(aev =>
            {
                float level = 0.5f;
                bool muted = false;
                aev.GetMasterVolumeLevelScalar(out level);
                aev.GetMute(out muted);
                int cur = Math.Max(0, Math.Min(100, (int)Math.Round(level * 100.0)));
                int next = Math.Max(0, Math.Min(100, cur + delta));
                Guid g = MACDESK_VOL_CTX;
                aev.SetMasterVolumeLevelScalar(next / 100.0f, ref g);
                if (delta > 0 && muted && next > 0) aev.SetMute(false, ref g);
            });
        }

        private static void SetAudioMute(bool mute)
        {
            WithAudio(aev =>
            {
                Guid g = MACDESK_VOL_CTX;
                aev.SetMute(mute, ref g);
            });
        }

        // ---------- Real-Time Event-Driven CoreAudio Callbacks (<5ms volume & device events) ----------
        private static readonly object audioHookLock = new object();
        private static IMMDeviceEnumerator liveEnum = null;
        private static IMMDevice liveDev = null;
        private static IAudioEndpointVolume liveVol = null;
        private static string liveDeviceId = "";
        private static VolumeCallbackImpl volCbObj = null;
        private static IntPtr volCbPtr = IntPtr.Zero;
        private static DeviceNotifyCallbackImpl devCbObj = null;
        private static IntPtr devCbPtr = IntPtr.Zero;

        private sealed class VolumeCallbackImpl : IAudioEndpointVolumeCallback
        {
            public int OnNotify(IntPtr pNotify)
            {
                if (pNotify == IntPtr.Zero) return 0;
                try
                {
                    var d = (AUDIO_VOLUME_NOTIFICATION_DATA)Marshal.PtrToStructure(pNotify, typeof(AUDIO_VOLUME_NOTIFICATION_DATA));
                    int vol = Math.Max(0, Math.Min(100, (int)Math.Round(d.fMasterVolume * 100.0)));
                    int muted = d.bMuted ? 1 : 0;
                    int isSelf = d.guidEventContext == MACDESK_VOL_CTX ? 1 : 0;
                    string devName = currentDeviceShortName ?? "扬声器";
                    WriteLineSafe("VOLEVENT " + vol + " " + muted + " " + isSelf + " " + devName);
                    if (hideNativeOsd && isSelf == 0)
                    {
                        ScheduleCoalescedOsdRescan();
                    }
                }
                catch { }
                return 0;
            }
        }

        private sealed class DeviceNotifyCallbackImpl : IMMNotificationClient
        {
            public int OnDeviceStateChanged(string deviceId, uint newState) { return 0; }
            public int OnDeviceAdded(string pwstrDeviceId) { return 0; }
            public int OnDeviceRemoved(string deviceId) { return 0; }
            public int OnPropertyValueChanged(string pwstrDeviceId, PROPERTYKEY key) { return 0; }
            public int OnDefaultDeviceChanged(int flow, int role, string defaultDeviceId)
            {
                if (flow == 0 && (role == 0 || role == 1)) // eRender + (eConsole | eMultimedia)
                {
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        try
                        {
                            RehookDefaultVolumeCallback(true);
                        }
                        catch { }
                    });
                }
                return 0;
            }
        }

        private static void RehookDefaultVolumeCallback(bool emitChanged)
        {
            lock (audioHookLock)
            {
                if (liveEnum == null) return;
                try
                {
                    IMMDevice dev;
                    if (liveEnum.GetDefaultAudioEndpoint(0, 1, out dev) != 0 || dev == null)
                    {
                        if (liveEnum.GetDefaultAudioEndpoint(0, 0, out dev) != 0 || dev == null) return;
                    }
                    string devId = "";
                    try { dev.GetId(out devId); } catch { }
                    if (emitChanged && !string.IsNullOrEmpty(devId) && devId == liveDeviceId && liveVol != null)
                    {
                        try { Marshal.ReleaseComObject(dev); } catch { }
                        return;
                    }
                    if (liveVol != null && volCbPtr != IntPtr.Zero)
                    {
                        try { liveVol.UnregisterControlChangeNotify(volCbPtr); } catch { }
                    }
                    if (liveVol != null) { try { Marshal.ReleaseComObject(liveVol); } catch { } liveVol = null; }
                    if (liveDev != null) { try { Marshal.ReleaseComObject(liveDev); } catch { } liveDev = null; }

                    liveDev = dev;
                    liveDeviceId = devId ?? "";
                    string fn = ReadDeviceProp(dev, PKEY_Device_FriendlyName);
                    string dd = ReadDeviceProp(dev, PKEY_Device_DeviceDesc);
                    currentDeviceShortName = ShortDeviceName(fn, dd);
                    Guid iid = typeof(IAudioEndpointVolume).GUID;
                    object obj;
                    if (dev.Activate(ref iid, 23, IntPtr.Zero, out obj) == 0 && obj != null)
                    {
                        liveVol = (IAudioEndpointVolume)obj;
                        if (volCbObj == null) volCbObj = new VolumeCallbackImpl();
                        if (volCbPtr == IntPtr.Zero) volCbPtr = Marshal.GetComInterfaceForObject(volCbObj, typeof(IAudioEndpointVolumeCallback));
                        liveVol.RegisterControlChangeNotify(volCbPtr);
                    }
                    if (emitChanged)
                    {
                        WriteLineSafe("DEVCHANGED " + currentDeviceShortName);
                        EmitState(false);
                    }
                }
                catch { }
            }
        }

        private static void InitAudioCallbacks()
        {
            lock (audioHookLock)
            {
                try
                {
                    liveEnum = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                    devCbObj = new DeviceNotifyCallbackImpl();
                    devCbPtr = Marshal.GetComInterfaceForObject(devCbObj, typeof(IMMNotificationClient));
                    liveEnum.RegisterEndpointNotificationCallback(devCbPtr);
                }
                catch { }
            }
            RehookDefaultVolumeCallback(false);
        }

        private static void CleanupAudioCallbacks()
        {
            lock (audioHookLock)
            {
                try
                {
                    if (liveVol != null && volCbPtr != IntPtr.Zero) liveVol.UnregisterControlChangeNotify(volCbPtr);
                }
                catch { }
                try
                {
                    if (liveEnum != null && devCbPtr != IntPtr.Zero) liveEnum.UnregisterEndpointNotificationCallback(devCbPtr);
                }
                catch { }
                if (volCbPtr != IntPtr.Zero) { try { Marshal.Release(volCbPtr); } catch { } volCbPtr = IntPtr.Zero; }
                if (devCbPtr != IntPtr.Zero) { try { Marshal.Release(devCbPtr); } catch { } devCbPtr = IntPtr.Zero; }
                if (liveVol != null) { try { Marshal.ReleaseComObject(liveVol); } catch { } liveVol = null; }
                if (liveDev != null) { try { Marshal.ReleaseComObject(liveDev); } catch { } liveDev = null; }
                if (liveEnum != null) { try { Marshal.ReleaseComObject(liveEnum); } catch { } liveEnum = null; }
            }
        }

        // ---------- Audio Output Devices & Per-App Volume Mixer ----------
        private sealed class SessionAgg
        {
            public string Key;
            public uint Pid;
            public string Name;
            public string ExePath;
            public int Volume;
            public bool Muted;
            public bool Active;
            public bool IsSystem;
        }

        private static string SessionFriendlyName(string dispName, string exePath, bool isSys)
        {
            if (isSys) return "系统声音";
            string d = (dispName ?? "").Trim();
            if (!string.IsNullOrEmpty(d) && !d.StartsWith("@") && !d.Contains("AudioSrv.Dll")) return d;
            if (!string.IsNullOrEmpty(exePath))
            {
                try
                {
                    string bn = Path.GetFileNameWithoutExtension(exePath);
                    string low = bn.ToLowerInvariant();
                    if (low == "chrome") return "Google Chrome";
                    if (low == "msedge") return "Microsoft Edge";
                    if (low == "firefox") return "Firefox";
                    if (low == "cloudmusic") return "网易云音乐";
                    if (low == "qqmusic") return "QQ 音乐";
                    if (low == "kugou") return "酷狗音乐";
                    if (low == "kwmusic" || low == "kuwomusic") return "酷我音乐";
                    if (low == "soda" || low == "qishui" || low == "sodamusic") return "汽水音乐";
                    if (low == "yesplaymusic") return "YesPlayMusic";
                    if (low == "lx-music-desktop") return "洛雪音乐";
                    if (low == "foobar2000") return "foobar2000";
                    if (low == "musicbee") return "MusicBee";
                    if (low == "douyin") return "抖音";
                    if (low == "weixin" || low == "wechat") return "微信";
                    if (low == "qq") return "QQ";
                    if (low == "spotify") return "Spotify";
                    if (low == "potplayermini64" || low == "potplayermini") return "PotPlayer";
                    if (low == "vlc") return "VLC";
                    if (low == "bilibili") return "哔哩哔哩";
                    if (low == "wemeetapp" || low == "wemeet") return "腾讯会议";
                    if (low == "obs64" || low == "obs32") return "OBS Studio";
                    if (low == "feishu" || low == "lark") return "飞书";
                    if (low == "dingtalk") return "钉钉";
                    if (low == "code") return "VS Code";
                    return bn;
                }
                catch { }
            }
            return "应用程序";
        }

        private static string BuildAudioDetailJson()
        {
            int curVol; bool curMuted;
            ReadAudio(out curVol, out curMuted);
            string defaultId = "";
            string defaultName = currentDeviceShortName ?? "扬声器";
            var devSb = new StringBuilder();
            var sessMap = new Dictionary<string, SessionAgg>(StringComparer.OrdinalIgnoreCase);
            var sessOrder = new List<string>();

            IMMDeviceEnumerator en = null;
            IMMDevice defDev = null;
            IMMDeviceCollection col = null;
            try
            {
                en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                if (GetDefaultRenderEndpoint(en, out defDev))
                {
                    string did;
                    if (defDev.GetId(out did) == 0 && did != null) defaultId = did;
                    string fn = ReadDeviceProp(defDev, PKEY_Device_FriendlyName);
                    string dd = ReadDeviceProp(defDev, PKEY_Device_DeviceDesc);
                    defaultName = ShortDeviceName(fn, dd);
                    currentDeviceShortName = defaultName;

                    // Enumerate per-app audio sessions on default output device
                    Guid iidMgr = typeof(IAudioSessionManager2).GUID;
                    object mgrObj;
                    if (defDev.Activate(ref iidMgr, 23, IntPtr.Zero, out mgrObj) == 0 && mgrObj != null)
                    {
                        IAudioSessionEnumerator sEnum = null;
                        try
                        {
                            var mgr = mgrObj as IAudioSessionManager2;
                            if (mgr != null && mgr.GetSessionEnumerator(out sEnum) == 0 && sEnum != null)
                            {
                                int cnt = 0;
                                sEnum.GetCount(out cnt);
                                uint myPid = SelfPid;
                                for (int i = 0; i < cnt; i++)
                                {
                                    object sObj = null;
                                    try
                                    {
                                        if (sEnum.GetSession(i, out sObj) != 0 || sObj == null) continue;
                                        var sc2 = sObj as IAudioSessionControl2;
                                        var sav = sObj as ISimpleAudioVolume;
                                        if (sc2 == null || sav == null) continue;

                                        int state = 0;
                                        sc2.GetState(out state);
                                        if (state == 2) continue; // Expired

                                        bool isSys = sc2.IsSystemSoundsSession() == 0;
                                        uint pid = 0;
                                        sc2.GetProcessId(out pid);
                                        if (!isSys && (pid == 0 || pid == myPid)) continue;

                                        string disp = "";
                                        sc2.GetDisplayName(out disp);
                                        string exe = isSys ? "" : GetProcessImagePath(pid);
                                        if (!isSys && string.IsNullOrEmpty(exe) && state != 1) continue;
                                        if (!isSys && !string.IsNullOrEmpty(exe))
                                        {
                                            string lowExe = Path.GetFileName(exe).ToLowerInvariant();
                                            if (lowExe == "electron.exe" && disp.ToLowerInvariant().Contains("macdesk")) continue;
                                        }

                                        float sv = 1.0f; bool sm = false;
                                        sav.GetMasterVolume(out sv);
                                        sav.GetMute(out sm);
                                        int pct = Math.Max(0, Math.Min(100, (int)Math.Round(sv * 100.0)));
                                        bool active = state == 1;

                                        string key = isSys ? "system" : (!string.IsNullOrEmpty(exe) ? Path.GetFileName(exe).ToLowerInvariant() : ("pid:" + pid));
                                        SessionAgg agg;
                                        if (!sessMap.TryGetValue(key, out agg))
                                        {
                                            agg = new SessionAgg
                                            {
                                                Key = key,
                                                Pid = pid,
                                                Name = SessionFriendlyName(disp, exe, isSys),
                                                ExePath = exe,
                                                Volume = pct,
                                                Muted = sm,
                                                Active = active,
                                                IsSystem = isSys,
                                            };
                                            sessMap[key] = agg;
                                            sessOrder.Add(key);
                                        }
                                        else
                                        {
                                            if (active) agg.Active = true;
                                            // Prefer active session's volume/mute state
                                            if (active) { agg.Volume = pct; agg.Muted = sm; }
                                        }
                                    }
                                    catch { }
                                    finally
                                    {
                                        if (sObj != null) try { Marshal.ReleaseComObject(sObj); } catch { }
                                    }
                                }
                            }
                        }
                        finally
                        {
                            if (sEnum != null) try { Marshal.ReleaseComObject(sEnum); } catch { }
                            try { Marshal.ReleaseComObject(mgrObj); } catch { }
                        }
                    }
                }

                // Enumerate all active playback endpoints
                if (en.EnumAudioEndpoints(0, 1, out col) == 0 && col != null)
                {
                    uint dCnt = 0;
                    col.GetCount(out dCnt);
                    bool first = true;
                    for (uint i = 0; i < dCnt; i++)
                    {
                        IMMDevice d = null;
                        try
                        {
                            if (col.Item(i, out d) != 0 || d == null) continue;
                            string id = "";
                            d.GetId(out id);
                            if (string.IsNullOrEmpty(id)) continue;
                            string fn = ReadDeviceProp(d, PKEY_Device_FriendlyName);
                            string dd = ReadDeviceProp(d, PKEY_Device_DeviceDesc);
                            string shortN = ShortDeviceName(fn, dd);
                            string kind = InferDeviceKind(fn, dd);
                            bool isDef = string.Equals(id, defaultId, StringComparison.OrdinalIgnoreCase);
                            if (!first) devSb.Append(',');
                            first = false;
                            devSb.Append("{\"id\":\"").Append(JsonEsc(id))
                                .Append("\",\"name\":\"").Append(JsonEsc(string.IsNullOrEmpty(fn) ? shortN : fn))
                                .Append("\",\"shortName\":\"").Append(JsonEsc(shortN))
                                .Append("\",\"kind\":\"").Append(JsonEsc(kind))
                                .Append("\",\"isDefault\":").Append(isDef ? "true" : "false").Append('}');
                        }
                        catch { }
                        finally { if (d != null) try { Marshal.ReleaseComObject(d); } catch { } }
                    }
                }
            }
            catch { }
            finally
            {
                if (col != null) try { Marshal.ReleaseComObject(col); } catch { }
                if (defDev != null) try { Marshal.ReleaseComObject(defDev); } catch { }
                if (en != null) try { Marshal.ReleaseComObject(en); } catch { }
            }

            // Sort sessions: active non-system apps first, then inactive apps, then System Sounds last
            sessOrder.Sort((a, b) =>
            {
                var sa = sessMap[a];
                var sb = sessMap[b];
                if (sa.IsSystem != sb.IsSystem) return sa.IsSystem ? 1 : -1;
                if (sa.Active != sb.Active) return sa.Active ? -1 : 1;
                return string.Compare(sa.Name, sb.Name, StringComparison.OrdinalIgnoreCase);
            });

            var sessSb = new StringBuilder();
            for (int i = 0; i < sessOrder.Count; i++)
            {
                var s = sessMap[sessOrder[i]];
                if (i > 0) sessSb.Append(',');
                sessSb.Append("{\"key\":\"").Append(JsonEsc(s.Key))
                    .Append("\",\"pid\":").Append(s.Pid)
                    .Append(",\"name\":\"").Append(JsonEsc(s.Name))
                    .Append("\",\"exePath\":\"").Append(JsonEsc(s.ExePath))
                    .Append("\",\"volume\":").Append(s.Volume)
                    .Append(",\"muted\":").Append(s.Muted ? "true" : "false")
                    .Append(",\"active\":").Append(s.Active ? "true" : "false")
                    .Append(",\"isSystem\":").Append(s.IsSystem ? "true" : "false").Append('}');
            }

            return "{\"volume\":" + curVol
                + ",\"muted\":" + (curMuted ? "true" : "false")
                + ",\"defaultId\":\"" + JsonEsc(defaultId) + "\""
                + ",\"defaultName\":\"" + JsonEsc(defaultName) + "\""
                + ",\"devices\":[" + devSb.ToString() + "]"
                + ",\"sessions\":[" + sessSb.ToString() + "]}";
        }

        private static bool SetDefaultAudioDevice(string deviceId)
        {
            if (string.IsNullOrEmpty(deviceId)) return false;
            IPolicyConfig pc = null;
            try
            {
                pc = (IPolicyConfig)(new CPolicyConfigClient());
                int hr0 = pc.SetDefaultEndpoint(deviceId, 0); // eConsole
                int hr1 = pc.SetDefaultEndpoint(deviceId, 1); // eMultimedia
                int hr2 = pc.SetDefaultEndpoint(deviceId, 2); // eCommunications
                RehookDefaultVolumeCallback(false);
                return hr0 == 0 || hr1 == 0 || hr2 == 0;
            }
            catch { return false; }
            finally { if (pc != null) try { Marshal.ReleaseComObject(pc); } catch { } }
        }

        private static void SetAppSessionAudio(string key, int? volPct, bool? muteVal)
        {
            if (string.IsNullOrEmpty(key)) return;
            IMMDeviceEnumerator en = null;
            IMMDevice defDev = null;
            object mgrObj = null;
            IAudioSessionEnumerator sEnum = null;
            try
            {
                en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                if (!GetDefaultRenderEndpoint(en, out defDev)) return;
                Guid iidMgr = typeof(IAudioSessionManager2).GUID;
                if (defDev.Activate(ref iidMgr, 23, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) return;
                var mgr = mgrObj as IAudioSessionManager2;
                if (mgr == null || mgr.GetSessionEnumerator(out sEnum) != 0 || sEnum == null) return;
                int cnt = 0;
                sEnum.GetCount(out cnt);
                Guid g = MACDESK_VOL_CTX;
                for (int i = 0; i < cnt; i++)
                {
                    object sObj = null;
                    try
                    {
                        if (sEnum.GetSession(i, out sObj) != 0 || sObj == null) continue;
                        var sc2 = sObj as IAudioSessionControl2;
                        var sav = sObj as ISimpleAudioVolume;
                        if (sc2 == null || sav == null) continue;
                        bool isSys = sc2.IsSystemSoundsSession() == 0;
                        uint pid = 0;
                        sc2.GetProcessId(out pid);
                        string exe = isSys ? "" : GetProcessImagePath(pid);
                        string skey = isSys ? "system" : (!string.IsNullOrEmpty(exe) ? Path.GetFileName(exe).ToLowerInvariant() : ("pid:" + pid));
                        if (!string.Equals(skey, key, StringComparison.OrdinalIgnoreCase)) continue;
                        if (volPct.HasValue)
                        {
                            int clamped = Math.Max(0, Math.Min(100, volPct.Value));
                            sav.SetMasterVolume(clamped / 100.0f, ref g);
                            if (clamped > 0) sav.SetMute(false, ref g);
                        }
                        if (muteVal.HasValue)
                        {
                            sav.SetMute(muteVal.Value, ref g);
                        }
                    }
                    catch { }
                    finally { if (sObj != null) try { Marshal.ReleaseComObject(sObj); } catch { } }
                }
            }
            catch { }
            finally
            {
                if (sEnum != null) try { Marshal.ReleaseComObject(sEnum); } catch { }
                if (mgrObj != null) try { Marshal.ReleaseComObject(mgrObj); } catch { }
                if (defDev != null) try { Marshal.ReleaseComObject(defDev); } catch { }
                if (en != null) try { Marshal.ReleaseComObject(en); } catch { }
            }
        }

        // ---------- External Monitor DDC/CI (dxva2.dll) + Laptop WMI Brightness ----------
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private struct PHYSICAL_MONITOR
        {
            public IntPtr hPhysicalMonitor;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string szPhysicalMonitorDescription;
        }

        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, IntPtr lprcMonitor, IntPtr dwData);

        [DllImport("user32.dll")]
        private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool GetNumberOfPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, out uint pdwNumberOfPhysicalMonitors);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool GetPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, uint dwPhysicalMonitorArraySize, [Out] PHYSICAL_MONITOR[] pPhysicalMonitorArray);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool GetMonitorBrightness(IntPtr hMonitor, out uint pdwMinimumBrightness, out uint pdwCurrentBrightness, out uint pdwMaximumBrightness);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool SetMonitorBrightness(IntPtr hMonitor, uint dwNewBrightness);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool DestroyPhysicalMonitors(uint dwPhysicalMonitorArraySize, [In] PHYSICAL_MONITOR[] pPhysicalMonitorArray);

        private sealed class DdcMonitor
        {
            public IntPtr Handle;
            public uint Min;
            public uint Max;
        }

        private static readonly object probeLock = new object();
        private static readonly object ddcLock = new object();
        private static readonly List<PHYSICAL_MONITOR[]> ddcRawGroups = new List<PHYSICAL_MONITOR[]>();
        private static readonly List<DdcMonitor> ddcMonitors = new List<DdcMonitor>();
        private static bool wmiSupported = false;
        private static volatile int currentBri = -1;
        private static string briMode = "none"; // "ddc" | "wmi" | "both" | "none"

        // Coalescing background worker for non-blocking DDC/CI + WMI writes
        private static int pendingBri = -1;
        private static volatile bool workerStop = false;
        private static readonly AutoResetEvent briEvent = new AutoResetEvent(false);

        private static void DisposeDdcLocked()
        {
            ddcMonitors.Clear();
            foreach (var grp in ddcRawGroups)
            {
                try { DestroyPhysicalMonitors((uint)grp.Length, grp); } catch { }
            }
            ddcRawGroups.Clear();
        }

        private static int ReadWmiBrightness()
        {
            try
            {
                using (var searcher = new ManagementObjectSearcher("root\\WMI", "SELECT CurrentBrightness FROM WmiMonitorBrightness"))
                using (var col = searcher.Get())
                {
                    foreach (ManagementObject obj in col)
                    {
                        using (obj)
                        {
                            wmiSupported = true;
                            return Convert.ToInt32(obj["CurrentBrightness"]);
                        }
                    }
                }
            }
            catch { }
            wmiSupported = false;
            return -1;
        }

        private static void SetWmiBrightness(int pct)
        {
            if (!wmiSupported) return;
            try
            {
                using (var searcher = new ManagementObjectSearcher("root\\WMI", "SELECT * FROM WmiMonitorBrightnessMethods"))
                using (var col = searcher.Get())
                {
                    foreach (ManagementObject obj in col)
                    {
                        using (obj)
                        {
                            obj.InvokeMethod("WmiSetBrightness", new object[] { (uint)0, (byte)pct });
                            return;
                        }
                    }
                }
            }
            catch { }
        }

        private static void ProbeDisplays()
        {
            lock (probeLock)
            {
                int ddcInitial = -1;
                bool hasDdc = false;
                lock (ddcLock)
                {
                    DisposeDdcLocked();
                    if (workerStop) return;
                    try
                    {
                        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (hm, hdc, rc, data) =>
                        {
                            uint cnt = 0;
                            if (GetNumberOfPhysicalMonitorsFromHMONITOR(hm, out cnt) && cnt > 0)
                            {
                                var arr = new PHYSICAL_MONITOR[cnt];
                                if (GetPhysicalMonitorsFromHMONITOR(hm, cnt, arr))
                                {
                                    bool anyGood = false;
                                    for (int i = 0; i < cnt; i++)
                                    {
                                        uint min, cur, max;
                                        if (GetMonitorBrightness(arr[i].hPhysicalMonitor, out min, out cur, out max) && max > min)
                                        {
                                            ddcMonitors.Add(new DdcMonitor { Handle = arr[i].hPhysicalMonitor, Min = min, Max = max });
                                            if (ddcInitial < 0)
                                            {
                                                ddcInitial = (int)Math.Round(((cur - min) * 100.0) / (max - min));
                                            }
                                            anyGood = true;
                                        }
                                    }
                                    if (anyGood) ddcRawGroups.Add(arr);
                                    else try { DestroyPhysicalMonitors(cnt, arr); } catch { }
                                }
                            }
                            return true;
                        }, IntPtr.Zero);
                    }
                    catch { }
                    hasDdc = ddcMonitors.Count > 0;
                }

                int wmiInitial = ReadWmiBrightness();
                if (hasDdc && wmiSupported) { briMode = "both"; currentBri = ddcInitial >= 0 ? ddcInitial : wmiInitial; }
                else if (hasDdc) { briMode = "ddc"; currentBri = ddcInitial; }
                else if (wmiSupported) { briMode = "wmi"; currentBri = wmiInitial; }
                else { briMode = "none"; currentBri = -1; }
            }
        }

        private static void BrightnessWorkerLoop()
        {
            while (!workerStop)
            {
                briEvent.WaitOne();
                if (workerStop) break;
                while (!workerStop)
                {
                    int target = Interlocked.Exchange(ref pendingBri, -1);
                    if (target < 0) break;

                    // Write to all external DDC/CI monitors (coalesced, latest value wins!)
                    bool anyDdcFailed = false;
                    lock (ddcLock)
                    {
                        foreach (var m in ddcMonitors)
                        {
                            uint raw = (uint)Math.Round(m.Min + ((m.Max - m.Min) * target) / 100.0);
                            if (!SetMonitorBrightness(m.Handle, raw)) anyDdcFailed = true;
                        }
                    }
                    // If a monitor handle went stale after sleep/hotplug, re-probe once & retry
                    if (anyDdcFailed && !workerStop)
                    {
                        ProbeDisplays();
                        if (workerStop) break;
                        currentBri = target;
                        lock (ddcLock)
                        {
                            foreach (var m in ddcMonitors)
                            {
                                uint raw = (uint)Math.Round(m.Min + ((m.Max - m.Min) * target) / 100.0);
                                SetMonitorBrightness(m.Handle, raw);
                            }
                        }
                    }
                    // Also keep laptop internal panel in sync if present
                    if (wmiSupported && !workerStop) SetWmiBrightness(target);
                }
            }
        }

        // ---------- Physical NIC Counters (cached NIC list = 0.15ms reads, 600x faster than GetAllNetworkInterfaces!) ----------
        private static long lastRx = 0, lastTx = 0;
        private static readonly List<NetworkInterface> cachedNics = new List<NetworkInterface>();
        private static int lastNicProbeTick = 0;

        private static void ProbeNics(bool force)
        {
            int now = Environment.TickCount;
            if (!force && cachedNics.Count > 0 && unchecked((uint)(now - lastNicProbeTick)) < 30000U) return;
            cachedNics.Clear();
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback || ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    string n = (ni.Name + " " + ni.Description).ToLowerInvariant();
                    if (n.Contains("vethernet") || n.Contains("vmware") || n.Contains("virtualbox") || n.Contains("hyper-v") || n.Contains("wsl")) continue;
                    cachedNics.Add(ni);
                }
            }
            catch { }
            lastNicProbeTick = now;
        }

        private static void ReadNetBytes(out long rx, out long tx)
        {
            long nextRx = 0, nextTx = 0;
            ProbeNics(false);
            try
            {
                foreach (NetworkInterface ni in cachedNics)
                {
                    IPInterfaceStatistics st = ni.GetIPStatistics();
                    nextRx += st.BytesReceived;
                    nextTx += st.BytesSent;
                }
                lastRx = nextRx;
                lastTx = nextTx;
            }
            catch
            {
                ProbeNics(true);
            }
            rx = lastRx;
            tx = lastTx;
        }

        private static readonly object stdoutLock = new object();
        private static StreamWriter utf8Out = null;
        private static StreamReader utf8In = null;

        private static void WriteLineSafe(string s)
        {
            lock (stdoutLock)
            {
                // Never let a broken stdout pipe (parent died) crash the helper before the crash guard runs
                try
                {
                    if (utf8Out != null)
                    {
                        utf8Out.WriteLine(s);
                        utf8Out.Flush();
                    }
                    else
                    {
                        Console.Out.WriteLine(s);
                        Console.Out.Flush();
                    }
                }
                catch { }
            }
        }

        private static void EmitState(bool readNet)
        {
            int vol;
            bool muted;
            ReadAudio(out vol, out muted);
            long rx = lastRx, tx = lastTx;
            if (readNet) ReadNetBytes(out rx, out tx);
            WriteLineSafe("STATE " + vol + " " + (muted ? 1 : 0) + " " + currentBri + " " + rx + " " + tx + " " + briMode);
        }

        // ---------- Live CoreAudio Active-Peak & Privacy (Mic/Cam) Probes (zero child processes, split-cadence, single-flight) ----------
        private static string lastAudioActiveJson = "";
        private static int silentProbeStreak = 0;
        private static string lastPrivacyJson = "";
        private static int lastAudioProbeTick = 0;
        private static int lastPrivacyProbeTick = 0;
        private static int lastExplorerPidCheckTick = 0;
        private static int auxProbeInFlight = 0;
        private static volatile bool smtcCurrentlyPlaying = false;

        private static int MediaAppPriority(string exePath)
        {
            if (string.IsNullOrEmpty(exePath)) return 0;
            string low = Path.GetFileNameWithoutExtension(exePath).ToLowerInvariant();
            if (low == "cloudmusic" || low == "qqmusic" || low == "kugou" || low == "kwmusic" || low == "soda" || low == "sodamusic" || low == "spotify" || low == "yesplaymusic" || low == "lx-music-desktop" || low == "foobar2000" || low == "musicbee" || low == "applemusic") return 3;
            if (low == "potplayermini64" || low == "potplayermini" || low == "vlc" || low == "mpv" || low == "bilibili" || low == "douyin") return 2;
            if (low == "msedge" || low == "chrome" || low == "firefox" || low == "brave") return 1;
            return 0;
        }

        private static void EmitActiveAudioSnapshot(bool force)
        {
            uint bestPid = 0;
            string bestExe = "";
            string bestName = "";
            float bestPeak = 0f;
            int bestPrio = -1;

            IMMDeviceEnumerator en = null;
            IMMDevice defDev = null;
            try
            {
                en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                if (GetDefaultRenderEndpoint(en, out defDev))
                {
                    Guid iidMgr = typeof(IAudioSessionManager2).GUID;
                    object mgrObj;
                    if (defDev.Activate(ref iidMgr, 23, IntPtr.Zero, out mgrObj) == 0 && mgrObj != null)
                    {
                        IAudioSessionEnumerator sEnum = null;
                        try
                        {
                            var mgr = mgrObj as IAudioSessionManager2;
                            if (mgr != null && mgr.GetSessionEnumerator(out sEnum) == 0 && sEnum != null)
                            {
                                int cnt = 0;
                                sEnum.GetCount(out cnt);
                                uint myPid = SelfPid;
                                for (int i = 0; i < cnt; i++)
                                {
                                    object sObj = null;
                                    try
                                    {
                                        if (sEnum.GetSession(i, out sObj) != 0 || sObj == null) continue;
                                        var sc2 = sObj as IAudioSessionControl2;
                                        var sav = sObj as ISimpleAudioVolume;
                                        var meter = sObj as IAudioMeterInformation;
                                        if (sc2 == null || sav == null || meter == null) continue;

                                        int st = 0;
                                        sc2.GetState(out st);
                                        if (st != 1) continue; // Active only

                                        if (sc2.IsSystemSoundsSession() == 0) continue;
                                        uint pid = 0;
                                        sc2.GetProcessId(out pid);
                                        if (pid == 0 || pid == myPid) continue;

                                        bool muted = false;
                                        sav.GetMute(out muted);
                                        if (muted) continue;

                                        float peak = 0f;
                                        meter.GetPeakValue(out peak);
                                        if (peak < 0.002f) continue;

                                        string exe = GetProcessImagePath(pid);
                                        if (string.IsNullOrEmpty(exe)) continue;
                                        int prio = MediaAppPriority(exe);
                                        if (prio > bestPrio || (prio == bestPrio && peak > bestPeak))
                                        {
                                            string disp = "";
                                            sc2.GetDisplayName(out disp);
                                            bestPid = pid;
                                            bestExe = exe;
                                            bestName = SessionFriendlyName(disp, exe, false);
                                            bestPeak = peak;
                                            bestPrio = prio;
                                        }
                                    }
                                    catch { }
                                    finally { if (sObj != null) try { Marshal.ReleaseComObject(sObj); } catch { } }
                                }
                            }
                        }
                        finally
                        {
                            if (sEnum != null) try { Marshal.ReleaseComObject(sEnum); } catch { }
                            try { Marshal.ReleaseComObject(mgrObj); } catch { }
                        }
                    }
                }
            }
            catch { }
            finally
            {
                if (defDev != null) try { Marshal.ReleaseComObject(defDev); } catch { }
                if (en != null) try { Marshal.ReleaseComObject(en); } catch { }
            }

            if (bestPid != 0)
            {
                silentProbeStreak = 0;
                // Quantize peak into 3 stable energy bands (25/55/85) so AUDIOACTIVE doesn't churn IPC every 1.4s!
                int rawPct = Math.Max(1, Math.Min(100, (int)Math.Round(bestPeak * 100.0f)));
                int peakPct = rawPct >= 65 ? 85 : (rawPct >= 30 ? 55 : 25);
                string json = "{\"active\":true,\"pid\":" + bestPid + ",\"exe\":\"" + JsonEsc(bestExe) + "\",\"name\":\"" + JsonEsc(bestName) + "\",\"peak\":" + peakPct + "}";
                if (force || json != lastAudioActiveJson)
                {
                    lastAudioActiveJson = json;
                    WriteLineSafe("AUDIOACTIVE " + json);
                }
            }
            else
            {
                silentProbeStreak++;
                // Require 2 consecutive silent checks (~3s) before clearing so brief pauses between songs/sentences don't flicker
                if (force || silentProbeStreak >= 2)
                {
                    string none = "{\"active\":false,\"pid\":0,\"exe\":\"\",\"name\":\"\",\"peak\":0}";
                    if (force || none != lastAudioActiveJson)
                    {
                        lastAudioActiveJson = none;
                        WriteLineSafe("AUDIOACTIVE " + none);
                    }
                }
            }
        }

        private static List<string> ReadActiveConsentApps(string capability)
        {
            var found = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                string rootPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\" + capability;
                using (RegistryKey root = Registry.CurrentUser.OpenSubKey(rootPath))
                {
                    if (root == null) return found;
                    Action<RegistryKey, string> scan = (parent, prefix) =>
                    {
                        foreach (string subName in parent.GetSubKeyNames())
                        {
                            if (string.Equals(subName, "NonPackaged", StringComparison.OrdinalIgnoreCase)) continue;
                            try
                            {
                                using (RegistryKey sub = parent.OpenSubKey(subName))
                                {
                                    if (sub == null) continue;
                                    object startObj = sub.GetValue("LastUsedTimeStart");
                                    object stopObj = sub.GetValue("LastUsedTimeStop");
                                    if (startObj == null || stopObj == null) continue;
                                    long startVal = Convert.ToInt64(startObj);
                                    long stopVal = Convert.ToInt64(stopObj);
                                    if (startVal > 0 && stopVal == 0)
                                    {
                                        string label = subName;
                                        if (prefix == "NonPackaged")
                                        {
                                            string p = subName.Replace('#', '\\');
                                            label = SessionFriendlyName("", p, false);
                                        }
                                        else
                                        {
                                            int us = subName.IndexOf('_');
                                            if (us > 0) label = subName.Substring(0, us);
                                            label = Regex.Replace(label, @"^(Microsoft|Windows)\.", "", RegexOptions.IgnoreCase);
                                        }
                                        if (!string.IsNullOrEmpty(label) && seen.Add(label)) found.Add(label);
                                    }
                                }
                            }
                            catch { }
                        }
                    };
                    scan(root, "");
                    using (RegistryKey np = root.OpenSubKey("NonPackaged"))
                    {
                        if (np != null) scan(np, "NonPackaged");
                    }
                }
            }
            catch { }
            return found;
        }

        private static void EmitPrivacySnapshot(bool force)
        {
            try
            {
                var mic = ReadActiveConsentApps("microphone");
                var cam = ReadActiveConsentApps("webcam");
                var sb = new StringBuilder();
                sb.Append("{\"mic\":[");
                for (int i = 0; i < mic.Count; i++) { if (i > 0) sb.Append(','); sb.Append('"').Append(JsonEsc(mic[i])).Append('"'); }
                sb.Append("],\"cam\":[");
                for (int i = 0; i < cam.Count; i++) { if (i > 0) sb.Append(','); sb.Append('"').Append(JsonEsc(cam[i])).Append('"'); }
                sb.Append("]}");
                string json = sb.ToString();
                if (force || json != lastPrivacyJson)
                {
                    lastPrivacyJson = json;
                    WriteLineSafe("PRIVACY " + json);
                }
            }
            catch { }
        }

        private static void MaybeProbeAuxSignals(bool force)
        {
            if (Interlocked.CompareExchange(ref auxProbeInFlight, 1, 0) != 0) return;
            try
            {
                int now = Environment.TickCount;
                // Keep Explorer-scoped OSD & ShellExperienceHost-scoped Toast WinEvent hooks attached across restarts
                if ((hideNativeOsd || hideNativeToast) && (lastExplorerPidCheckTick == 0 || unchecked((uint)(now - lastExplorerPidCheckTick)) >= 10000U))
                {
                    lastExplorerPidCheckTick = now;
                    if (hideNativeOsd) EnsureOsdHookAttachedToExplorer();
                    if (hideNativeToast) EnsureToastHookAttached();
                }
                // Skip heavy CoreAudio COM session walk when SMTC already reports active playing media
                if (force || (!smtcCurrentlyPlaying && (lastAudioProbeTick == 0 || unchecked((uint)(now - lastAudioProbeTick)) >= 3500U)))
                {
                    lastAudioProbeTick = now;
                    EmitActiveAudioSnapshot(force);
                }
                // Privacy ConsentStore registry walk at 8s cadence (6x fewer registry opens/reads!)
                if (force || lastPrivacyProbeTick == 0 || unchecked((uint)(now - lastPrivacyProbeTick)) >= 8000U)
                {
                    lastPrivacyProbeTick = now;
                    EmitPrivacySnapshot(force);
                }
            }
            finally
            {
                Interlocked.Exchange(ref auxProbeInFlight, 0);
            }
        }

        // ---------- Event-Driven Windows SMTC Multi-Session Now Playing + Timeline + Album Art ----------
        private static string JsonEsc(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c >= 32) sb.Append(c);
            }
            return sb.ToString();
        }

        private static ImageCodecInfo jpegCodecCached = null;

        private static ImageCodecInfo GetJpegCodec()
        {
            if (jpegCodecCached != null) return jpegCodecCached;
            try
            {
                foreach (var c in ImageCodecInfo.GetImageEncoders())
                {
                    if (c.MimeType == "image/jpeg") { jpegCodecCached = c; return c; }
                }
            }
            catch { }
            return null;
        }

#if HAS_SMTC
        private static GlobalSystemMediaTransportControlsSessionManager smtcMgr = null;
        private static GlobalSystemMediaTransportControlsSession smtcSess = null;
        private static readonly List<GlobalSystemMediaTransportControlsSession> hookedSessions = new List<GlobalSystemMediaTransportControlsSession>();
        private static readonly object smtcLock = new object();
        private static readonly object mediaEmitLock = new object();
        private static string preferredAppId = "";
        private static string lastMediaKey = "";
        private static string lastArtDataUrl = "";
        private static string lastSentArtUrl = "";
        private static int artRetryCount = 0;
        private static string lastEmittedMetaSig = "";
        private static double lastEmittedPos = -1;
        private static long lastEmittedPosAtMs = 0;
        private static bool lastEmittedPlaying = false;
        private static int mediaEmitPending = 0;
        private static int mediaEmitForce = 0;

        // Downscales arbitrary SMTC cover art (up to 8MB PNG/JPG/BMP) to crisp 160x160 JPEG (~5-9KB)
        // so album art NEVER allocates on the .NET Large Object Heap (>85KB) and slashes IPC by ~100x!
        private static string DownscaleSmtcArt(byte[] raw, string contentType)
        {
            if (raw == null || raw.Length == 0) return "";
            try
            {
                using (var srcMs = new MemoryStream(raw, false))
                using (var srcImg = Image.FromStream(srcMs, false, false))
                {
                    int sw = Math.Max(1, srcImg.Width);
                    int sh = Math.Max(1, srcImg.Height);
                    const int maxDim = 160;
                    int dw = sw, dh = sh;
                    if (sw > maxDim || sh > maxDim)
                    {
                        if (sw >= sh) { dw = maxDim; dh = Math.Max(1, (int)Math.Round((double)sh * maxDim / sw)); }
                        else { dh = maxDim; dw = Math.Max(1, (int)Math.Round((double)sw * maxDim / sh)); }
                    }
                    using (var dst = new Bitmap(dw, dh, PixelFormat.Format24bppRgb))
                    {
                        using (var g = Graphics.FromImage(dst))
                        {
                            g.Clear(Color.Black);
                            g.CompositingQuality = CompositingQuality.HighQuality;
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.SmoothingMode = SmoothingMode.AntiAlias;
                            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            g.DrawImage(srcImg, new Rectangle(0, 0, dw, dh), new Rectangle(0, 0, sw, sh), GraphicsUnit.Pixel);
                        }
                        using (var outMs = new MemoryStream(8192))
                        {
                            var codec = GetJpegCodec();
                            if (codec != null)
                            {
                                using (var ep = new EncoderParameters(1))
                                {
                                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 84L);
                                    dst.Save(outMs, codec, ep);
                                }
                            }
                            else
                            {
                                dst.Save(outMs, ImageFormat.Jpeg);
                            }
                            return "data:image/jpeg;base64," + Convert.ToBase64String(outMs.GetBuffer(), 0, (int)outMs.Length);
                        }
                    }
                }
            }
            catch
            {
                // Fallback for formats GDI+ cannot decode (e.g. WebP) if reasonably small
                if (raw.Length <= 180 * 1024)
                {
                    string ct = (contentType ?? "").ToLowerInvariant();
                    string mime = ct.Contains("png") ? "image/png" : (ct.Contains("webp") ? "image/webp" : "image/jpeg");
                    return "data:" + mime + ";base64," + Convert.ToBase64String(raw);
                }
                return "";
            }
        }

        private static T WaitOp<T>(IAsyncOperation<T> op, int timeoutMs)
        {
            if (op == null) return default(T);
            var ev = new ManualResetEventSlim(false);
            int finished = 0;
            try
            {
                op.Completed = (info, status) =>
                {
                    if (Interlocked.CompareExchange(ref finished, 0, 0) == 0)
                    {
                        try { ev.Set(); } catch { }
                    }
                    else if (status == AsyncStatus.Completed)
                    {
                        // Late completion after timeout: dispose disposable WinRT objects (e.g. streams) to prevent native leaks
                        try
                        {
                            T late = info.GetResults();
                            var disp = late as IDisposable;
                            if (disp != null) disp.Dispose();
                        }
                        catch { }
                    }
                };
                if (op.Status == AsyncStatus.Started) ev.Wait(timeoutMs);
                Interlocked.Exchange(ref finished, 1);
                if (op.Status == AsyncStatus.Completed) return op.GetResults();
                try { op.Cancel(); } catch { }
                return default(T);
            }
            catch
            {
                Interlocked.Exchange(ref finished, 1);
                return default(T);
            }
            finally
            {
                try { op.Close(); } catch { }
                try { ev.Dispose(); } catch { }
            }
        }

        private static void ScheduleMediaEmit(bool force, int delayMs = 60)
        {
            if (force) Interlocked.Exchange(ref mediaEmitForce, 1);
            if (Interlocked.CompareExchange(ref mediaEmitPending, 1, 0) != 0) return;
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try
                {
                    if (delayMs > 0) Thread.Sleep(delayMs);
                    bool doForce = Interlocked.Exchange(ref mediaEmitForce, 0) != 0;
                    Interlocked.Exchange(ref mediaEmitPending, 0);
                    EmitMediaSnapshot(doForce);
                }
                catch
                {
                    Interlocked.Exchange(ref mediaEmitPending, 0);
                }
            });
        }

        private static int SmtcAppScore(string appId)
        {
            string a = (appId ?? "").ToLowerInvariant();
            if (a.Contains("cloudmusic") || a.Contains("qqmusic") || a.Contains("kugou") || a.Contains("kwmusic") || a.Contains("soda") || a.Contains("spotify") || a.Contains("applemusic") || a.Contains("yesplay") || a.Contains("lx-music") || a.Contains("foobar") || a.Contains("musicbee")) return 3;
            if (a.Contains("potplayer") || a.Contains("vlc") || a.Contains("bilibili") || a.Contains("douyin") || a.Contains("mpv")) return 2;
            return 1;
        }

        private static GlobalSystemMediaTransportControlsSession PickBestSmtcSession(out List<GlobalSystemMediaTransportControlsSession> allList)
        {
            allList = new List<GlobalSystemMediaTransportControlsSession>();
            if (smtcMgr == null) return null;
            try
            {
                var list = smtcMgr.GetSessions();
                if (list != null)
                {
                    for (int i = 0; i < list.Count; i++)
                    {
                        var s = list[i];
                        if (s != null) allList.Add(s);
                    }
                }
            }
            catch { }
            GlobalSystemMediaTransportControlsSession cur = null;
            try { cur = smtcMgr.GetCurrentSession(); } catch { }
            if (cur != null)
            {
                bool exists = false;
                string curId = cur.SourceAppUserModelId ?? "";
                foreach (var s in allList)
                {
                    if (string.Equals(s.SourceAppUserModelId ?? "", curId, StringComparison.OrdinalIgnoreCase)) { exists = true; break; }
                }
                if (!exists) allList.Add(cur);
            }
            if (allList.Count == 0) return null;

            GlobalSystemMediaTransportControlsSession bestPlaying = null;
            int bestPlayingScore = -1;
            GlobalSystemMediaTransportControlsSession prefPlaying = null;
            GlobalSystemMediaTransportControlsSession prefPaused = null;
            GlobalSystemMediaTransportControlsSession curPaused = null;
            GlobalSystemMediaTransportControlsSession firstPaused = null;

            string curApp = cur != null ? (cur.SourceAppUserModelId ?? "") : "";
            string prefApp = preferredAppId ?? "";

            foreach (var s in allList)
            {
                try
                {
                    var pb = s.GetPlaybackInfo();
                    if (pb == null) continue;
                    string aid = s.SourceAppUserModelId ?? "";
                    bool isPref = !string.IsNullOrEmpty(prefApp) && string.Equals(aid, prefApp, StringComparison.OrdinalIgnoreCase);
                    if (pb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing)
                    {
                        if (isPref) prefPlaying = s;
                        int sc = SmtcAppScore(aid);
                        if (sc > bestPlayingScore) { bestPlayingScore = sc; bestPlaying = s; }
                    }
                    else if (pb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused)
                    {
                        if (isPref) prefPaused = s;
                        if (string.Equals(aid, curApp, StringComparison.OrdinalIgnoreCase)) curPaused = s;
                        if (firstPaused == null) firstPaused = s;
                    }
                }
                catch { }
            }

            if (prefPlaying != null) return prefPlaying;
            if (bestPlaying != null) return bestPlaying;
            if (prefPaused != null) return prefPaused;
            if (curPaused != null) return curPaused;
            if (firstPaused != null) return firstPaused;
            return cur ?? allList[0];
        }

        private static void EmitMediaSnapshot(bool force)
        {
            lock (mediaEmitLock)
            {
            try
            {
                List<GlobalSystemMediaTransportControlsSession> allList;
                GlobalSystemMediaTransportControlsSession sess;
                lock (smtcLock)
                {
                    sess = PickBestSmtcSession(out allList);
                    smtcSess = sess;
                }
                if (sess == null)
                {
                    smtcCurrentlyPlaying = false;
                    string noneSig = "none";
                    if (force || noneSig != lastEmittedMetaSig)
                    {
                        lastEmittedMetaSig = noneSig;
                        lastSentArtUrl = "";
                        lastEmittedPlaying = false;
                        lastEmittedPos = -1;
                        WriteLineSafe("MEDIA {\"active\":false,\"playing\":false,\"title\":\"\",\"artist\":\"\",\"app\":\"\",\"art\":\"\",\"pos\":0,\"dur\":0,\"canSeek\":false,\"posAt\":0,\"sessions\":[]}");
                    }
                    return;
                }
                var pb = sess.GetPlaybackInfo();
                bool playing = pb != null && pb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
                bool active = pb != null && (playing || pb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused);
                var props = WaitOp(sess.TryGetMediaPropertiesAsync(), 1500);
                string title = props != null ? (props.Title ?? "").Trim() : "";
                string artist = props != null ? (props.Artist ?? "").Trim() : "";
                string appId = sess.SourceAppUserModelId ?? "";
                if (string.IsNullOrEmpty(title)) active = false;
                smtcCurrentlyPlaying = active && playing;

                // Timeline (real position / duration / seek capability)
                double posSec = 0;
                double durSec = 0;
                bool canSeek = false;
                long posAtMs = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
                try
                {
                    var tl = sess.GetTimelineProperties();
                    if (tl != null)
                    {
                        double endS = tl.EndTime.TotalSeconds;
                        double startS = tl.StartTime.TotalSeconds;
                        double rawPos = tl.Position.TotalSeconds;
                        if (endS > startS && endS > 1.0 && endS < 86400.0)
                        {
                            durSec = Math.Round(endS - startS, 1);
                            double elapsed = 0;
                            if (playing && tl.LastUpdatedTime.Year > 2000)
                            {
                                double delta = (DateTimeOffset.UtcNow - tl.LastUpdatedTime).TotalSeconds;
                                if (delta > 0 && delta < 3600) elapsed = delta;
                            }
                            posSec = Math.Round(Math.Max(0, Math.Min(durSec, (rawPos - startS) + elapsed)), 1);
                            canSeek = pb != null && pb.Controls != null && pb.Controls.IsPlaybackPositionEnabled;
                        }
                    }
                }
                catch { }

                // Fix delayed album art: retry thumbnail if track changed OR previous read had empty art (up to 3 tries)
                string mediaKey = title + "|" + artist + "|" + appId;
                string art = lastArtDataUrl;
                bool needArt = (mediaKey != lastMediaKey) || (active && string.IsNullOrEmpty(lastArtDataUrl) && artRetryCount < 3);
                if (needArt)
                {
                    if (mediaKey != lastMediaKey)
                    {
                        lastMediaKey = mediaKey;
                        artRetryCount = 0;
                        art = "";
                    }
                    else
                    {
                        artRetryCount++;
                    }
                    try
                    {
                        if (active && props != null && props.Thumbnail != null)
                        {
                            using (var st = WaitOp(props.Thumbnail.OpenReadAsync(), 1500))
                            {
                                if (st != null && st.Size > 0 && st.Size <= 8UL * 1024UL * 1024UL)
                                {
                                    using (var dr = new DataReader(st.GetInputStreamAt(0)))
                                    {
                                        uint loaded = WaitOp(dr.LoadAsync((uint)st.Size), 1500);
                                        if (loaded > 0)
                                        {
                                            byte[] buf = new byte[loaded];
                                            dr.ReadBytes(buf);
                                            art = DownscaleSmtcArt(buf, st.ContentType);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    catch { }
                    lastArtDataUrl = art;
                    // If player attached metadata before cover art finished loading, schedule a one-shot delayed retry!
                    if (active && string.IsNullOrEmpty(art) && artRetryCount < 3)
                    {
                        ScheduleMediaEmit(false, artRetryCount == 0 ? 550 : 1200);
                    }
                }

                // Collect multi-session list for quick source switching in Dynamic Island
                var sessSb = new StringBuilder();
                sessSb.Append('[');
                var seenApps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                int sIdx = 0;
                foreach (var s in allList)
                {
                    try
                    {
                        string aid = s.SourceAppUserModelId ?? "";
                        if (string.IsNullOrEmpty(aid) || !seenApps.Add(aid)) continue;
                        var spb = s.GetPlaybackInfo();
                        if (spb == null) continue;
                        bool sp = spb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
                        bool sa = sp || spb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused;
                        if (!sa) continue;
                        if (sIdx++ > 0) sessSb.Append(',');
                        sessSb.Append("{\"app\":\"").Append(JsonEsc(aid)).Append("\",\"playing\":").Append(sp ? "true" : "false").Append('}');
                    }
                    catch { }
                }
                sessSb.Append(']');
                string sessJson = sessSb.ToString();

                // Deduplicate WITHOUT posAtMs so normal playback timeline heartbeats do NOT spam IPC!
                string posStr = posSec.ToString(System.Globalization.CultureInfo.InvariantCulture);
                string durStr = durSec.ToString(System.Globalization.CultureInfo.InvariantCulture);
                string metaSig = (active ? "1" : "0") + "|" + (playing ? "1" : "0") + "|" + mediaKey + "|" + (art.Length) + ":" + (art.Length > 32 ? art.Substring(art.Length - 24) : art) + "|" + durStr + "|" + (canSeek ? "1" : "0") + "|" + sessJson;
                bool posJumped = false;
                if (lastEmittedPos >= 0 && durSec > 0)
                {
                    double expectedPos = lastEmittedPlaying
                        ? Math.Min(durSec, lastEmittedPos + Math.Max(0, (posAtMs - lastEmittedPosAtMs) / 1000.0))
                        : lastEmittedPos;
                    if (Math.Abs(posSec - expectedPos) > 1.8) posJumped = true;
                }
                if (!force && metaSig == lastEmittedMetaSig && !posJumped) return;

                bool artUnchanged = !force && !string.IsNullOrEmpty(art) && art == lastSentArtUrl;
                string wireArt = artUnchanged ? "@same" : art;
                lastEmittedMetaSig = metaSig;
                lastSentArtUrl = art;
                lastEmittedPos = posSec;
                lastEmittedPosAtMs = posAtMs;
                lastEmittedPlaying = playing;

                // Pure base64 / "@same" never needs JsonEsc -> eliminates multi-MB char-by-char string allocation!
                var sb = new StringBuilder(wireArt.Length + sessJson.Length + 256);
                sb.Append("MEDIA {\"active\":").Append(active ? "true" : "false")
                  .Append(",\"playing\":").Append(playing ? "true" : "false")
                  .Append(",\"title\":\"").Append(JsonEsc(title))
                  .Append("\",\"artist\":\"").Append(JsonEsc(artist))
                  .Append("\",\"app\":\"").Append(JsonEsc(appId))
                  .Append("\",\"art\":\"").Append(wireArt)
                  .Append("\",\"pos\":").Append(posStr)
                  .Append(",\"dur\":").Append(durStr)
                  .Append(",\"canSeek\":").Append(canSeek ? "true" : "false")
                  .Append(",\"posAt\":").Append(posAtMs)
                  .Append(",\"sessions\":").Append(sessJson).Append('}');
                WriteLineSafe(sb.ToString());
            }
            catch { }
            }
        }

        private static void HookSmtcSession()
        {
            lock (smtcLock)
            {
                foreach (var old in hookedSessions)
                {
                    try { old.MediaPropertiesChanged -= OnSmtcMediaChanged; } catch { }
                    try { old.PlaybackInfoChanged -= OnSmtcPlaybackChanged; } catch { }
                    try { old.TimelinePropertiesChanged -= OnSmtcTimelineChanged; } catch { }
                }
                hookedSessions.Clear();

                List<GlobalSystemMediaTransportControlsSession> allList;
                smtcSess = PickBestSmtcSession(out allList);
                foreach (var s in allList)
                {
                    try
                    {
                        s.MediaPropertiesChanged += OnSmtcMediaChanged;
                        s.PlaybackInfoChanged += OnSmtcPlaybackChanged;
                        s.TimelinePropertiesChanged += OnSmtcTimelineChanged;
                        hookedSessions.Add(s);
                    }
                    catch { }
                }
            }
            EmitMediaSnapshot(false);
        }

        private static void OnSmtcMediaChanged(GlobalSystemMediaTransportControlsSession sender, MediaPropertiesChangedEventArgs args)
        {
            ScheduleMediaEmit(false, 60);
        }

        private static void OnSmtcPlaybackChanged(GlobalSystemMediaTransportControlsSession sender, PlaybackInfoChangedEventArgs args)
        {
            ScheduleMediaEmit(false, 50);
        }

        private static int lastTimelineEmitTick = 0;
        private static void OnSmtcTimelineChanged(GlobalSystemMediaTransportControlsSession sender, TimelinePropertiesChangedEventArgs args)
        {
            // Throttle frequent player timeline heartbeats (Douyin/Chrome/Bilibili fire 2-4x/sec!) to 2s max
            int now = Environment.TickCount;
            if (lastTimelineEmitTick != 0 && unchecked((uint)(now - lastTimelineEmitTick)) < 2000U) return;
            lastTimelineEmitTick = now;
            ScheduleMediaEmit(false, 180);
        }

        private static void InitSmtcBackground()
        {
            var t = new Thread(() =>
            {
                try
                {
                    smtcMgr = WaitOp(GlobalSystemMediaTransportControlsSessionManager.RequestAsync(), 4000);
                    if (smtcMgr == null) return;
                    smtcMgr.CurrentSessionChanged += (s, a) => ThreadPool.QueueUserWorkItem(_ => HookSmtcSession());
                    smtcMgr.SessionsChanged += (s, a) => ThreadPool.QueueUserWorkItem(_ => HookSmtcSession());
                    HookSmtcSession();
                }
                catch { }
            });
            t.IsBackground = true;
            t.Start();
        }

        private static bool TrySmtcCommand(string cmd)
        {
            GlobalSystemMediaTransportControlsSession sess;
            lock (smtcLock) { sess = smtcSess; }
            if (sess == null) return false;
            try
            {
                if (cmd == "playpause") return WaitOp(sess.TryTogglePlayPauseAsync(), 800);
                if (cmd == "next") return WaitOp(sess.TrySkipNextAsync(), 800);
                if (cmd == "prev") return WaitOp(sess.TrySkipPreviousAsync(), 800);
                if (cmd == "seek-10" || cmd == "seek+10")
                {
                    var tl = sess.GetTimelineProperties();
                    if (tl == null) return false;
                    double delta = cmd == "seek+10" ? 10.0 : -10.0;
                    double target = Math.Max(tl.StartTime.TotalSeconds, Math.Min(tl.EndTime.TotalSeconds, tl.Position.TotalSeconds + delta));
                    return WaitOp(sess.TryChangePlaybackPositionAsync(TimeSpan.FromSeconds(target).Ticks), 800);
                }
            }
            catch { }
            return false;
        }

        private static bool TrySmtcSeek(double sec)
        {
            GlobalSystemMediaTransportControlsSession sess;
            lock (smtcLock) { sess = smtcSess; }
            if (sess == null) return false;
            try
            {
                var tl = sess.GetTimelineProperties();
                double baseStart = tl != null ? tl.StartTime.TotalSeconds : 0;
                double maxEnd = (tl != null && tl.EndTime.TotalSeconds > baseStart) ? tl.EndTime.TotalSeconds : (baseStart + sec);
                double target = Math.Max(baseStart, Math.Min(maxEnd, baseStart + Math.Max(0, sec)));
                return WaitOp(sess.TryChangePlaybackPositionAsync(TimeSpan.FromSeconds(target).Ticks), 800);
            }
            catch { }
            return false;
        }

        private static void SelectSmtcApp(string appId)
        {
            lock (smtcLock) { preferredAppId = (appId ?? "").Trim(); }
            EmitMediaSnapshot(true);
        }
#else
        private static void InitSmtcBackground() { }
        private static void EmitMediaSnapshot(bool force) { }
        private static bool TrySmtcCommand(string cmd) { return false; }
        private static bool TrySmtcSeek(double sec) { return false; }
        private static void SelectSmtcApp(string appId) { }
#endif

        // ---------- Crash Guard: restore desktop state if the parent Electron process dies without QUIT ----------
        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int left, top, right, bottom; }

        // x64: cbSize(4)+pad(4)+hWnd(8)+uCallbackMessage(4)+uEdge(4)+RECT(16)+lParam(8) = 48 bytes
        [StructLayout(LayoutKind.Sequential)]
        private struct APPBARDATA
        {
            public uint cbSize;
            public IntPtr hWnd;
            public uint uCallbackMessage;
            public uint uEdge;
            public RECT rc;
            public IntPtr lParam;
        }

        private const uint ABM_REMOVE = 0x00000001;
        private const uint ABM_SETSTATE = 0x0000000A;
        private const int ABS_AUTOHIDE = 0x0000001;
        private const int ABS_ALWAYSONTOP = 0x0000002;
        private const int SW_HIDE = 0;
        private const int SW_SHOW = 5;
        private const int SW_MINIMIZE = 6;

        [DllImport("shell32.dll")]
        private static extern UIntPtr SHAppBarMessage(uint dwMessage, ref APPBARDATA pData);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int x, y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct WINDOWPLACEMENT
        {
            public int length;
            public int flags;
            public int showCmd;
            public POINT ptMinPosition;
            public POINT ptMaxPosition;
            public RECT rcNormalPosition;
        }

        [DllImport("user32.dll")]
        private static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);

        private delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

        [DllImport("user32.dll")]
        private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);

        [DllImport("user32.dll")]
        private static extern bool UnhookWinEvent(IntPtr hWinEventHook);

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

        [DllImport("user32.dll")]
        private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll")]
        private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

        [DllImport("user32.dll")]
        private static extern bool TranslateMessage(ref MSG lpMsg);

        [DllImport("user32.dll")]
        private static extern IntPtr DispatchMessage(ref MSG lpMsg);

        [DllImport("user32.dll")]
        private static extern bool PostThreadMessage(uint threadId, uint msg, UIntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        // ---------- Windows 10 Native Volume/Media Black Box Suppressor (NativeHWNDHost -> DirectUIHWND) ----------
        private const uint EVENT_OBJECT_CREATE = 0x8000;
        private const uint EVENT_OBJECT_SHOW = 0x8002;
        private const uint WINEVENT_OUTOFCONTEXT = 0x0000;
        private const uint WINEVENT_SKIPOWNPROCESS = 0x0002;
        private const int GWL_STYLE = -16;
        private const int WS_CAPTION = 0x00C00000;
        private const uint GA_ROOT = 2;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOZORDER = 0x0004;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_ASYNCWINDOWPOS = 0x4000;

        private static volatile bool hideNativeOsd = false;
        private static readonly object osdHwndLock = new object();
        private static readonly object osdThreadLock = new object();
        private static readonly HashSet<IntPtr> hiddenOsdHwnds = new HashSet<IntPtr>();
        private static readonly HashSet<IntPtr> regionClippedOsdHwnds = new HashSet<IntPtr>();
        private static readonly Dictionary<IntPtr, long> origOsdPos = new Dictionary<IntPtr, long>();
        private static readonly Dictionary<IntPtr, int> osdSuppressTick = new Dictionary<IntPtr, int>();
        private static WinEventDelegate osdWinEventDelegate = null;
        private static volatile uint osdHookThreadId = 0;
        private static volatile uint osdHookExplorerPid = 0;
        private static Thread osdHookThread = null;
        private static int osdRescanScheduled = 0;

        private delegate bool EnumChildProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumChildWindows(IntPtr hWndParent, EnumChildProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

        [DllImport("user32.dll")]
        private static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateRectRgn(int x1, int y1, int x2, int y2);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr hObject);

        private static uint FindExplorerShellPid()
        {
            try
            {
                IntPtr tray = FindWindow("Shell_TrayWnd", null);
                if (tray == IntPtr.Zero) return 0;
                uint pid = 0;
                GetWindowThreadProcessId(tray, out pid);
                return pid;
            }
            catch { return 0; }
        }

        private static bool HasDirectUiDescendant(IntPtr root)
        {
            if (FindWindowEx(root, IntPtr.Zero, "DirectUIHWND", null) != IntPtr.Zero) return true;
            bool found = false;
            try
            {
                EnumChildWindows(root, (child, lp) =>
                {
                    var sb = new StringBuilder(32);
                    if (GetClassName(child, sb, sb.Capacity) == 12 && sb.ToString() == "DirectUIHWND")
                    {
                        found = true;
                        return false;
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            return found;
        }

        private static bool IsNativeOsdHost(IntPtr h, uint knownExplorerPid = 0)
        {
            if (h == IntPtr.Zero || !IsWindow(h)) return false;
            try
            {
                if (GetWindowTextLength(h) != 0) return false;
                int style = GetWindowLong(h, GWL_STYLE);
                if ((style & WS_CAPTION) == WS_CAPTION) return false;
                uint pid = 0;
                GetWindowThreadProcessId(h, out pid);
                if (pid == 0) return false;
                if (knownExplorerPid != 0)
                {
                    if (pid != knownExplorerPid) return false;
                }
                else
                {
                    string img = GetProcessImagePath(pid);
                    if (string.IsNullOrEmpty(img) || !img.EndsWith("\\explorer.exe", StringComparison.OrdinalIgnoreCase)) return false;
                }
                // Match both direct-child and nested DirectUIHWND (handles Win10 19045 hidden/moved/rebuilt OSD hosts!)
                if (!HasDirectUiDescendant(h)) return false;
                // Keep safe upper-bound size check (allows hidden 0x0 or parked -32000 OSD hosts, rejects full Explorer UI)
                if (!IsIconic(h))
                {
                    RECT rc;
                    if (GetWindowRect(h, out rc))
                    {
                        int w = rc.right - rc.left;
                        int ht = rc.bottom - rc.top;
                        if (w > 1000 || ht > 520) return false;
                    }
                }
                return true;
            }
            catch { return false; }
        }

        private static void ScheduleCoalescedOsdRescan()
        {
            if (Interlocked.CompareExchange(ref osdRescanScheduled, 1, 0) != 0) return;
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try
                {
                    if (hideNativeOsd)
                    {
                        EnsureOsdHookAttachedToExplorer();
                        ScanAndSuppressNativeOsd();
                        Thread.Sleep(110);
                        if (hideNativeOsd) ScanAndSuppressNativeOsd();
                    }
                }
                catch { }
                finally
                {
                    Interlocked.Exchange(ref osdRescanScheduled, 0);
                }
            });
        }

        [DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

        private static void SuppressNativeOsdWindow(IntPtr h, bool allowHidden = false)
        {
            if (h == IntPtr.Zero || !IsWindow(h)) return;
            bool vis = IsWindowVisible(h);
            if (!vis && !allowHidden) return;
            try
            {
                int now = Environment.TickCount;
                bool firstClip = false;
                lock (osdHwndLock)
                {
                    int prevTick;
                    if (vis && osdSuppressTick.TryGetValue(h, out prevTick) && unchecked((uint)(now - prevTick)) < 40U)
                    {
                        return;
                    }
                    if (osdSuppressTick.Count > 32) osdSuppressTick.Clear();
                    osdSuppressTick[h] = now;
                    if (hiddenOsdHwnds.Count > 32) hiddenOsdHwnds.Clear();
                    hiddenOsdHwnds.Add(h);
                    if (regionClippedOsdHwnds.Count > 32) regionClippedOsdHwnds.Clear();
                    firstClip = regionClippedOsdHwnds.Add(h);
                }
                // Snapshot original on-screen position once so RestoreNativeOsd puts it back cleanly on exit
                RECT rc;
                bool movedBackOnScreen = false;
                if (GetWindowRect(h, out rc))
                {
                    if (rc.left > -16000 && rc.top > -16000)
                    {
                        movedBackOnScreen = true;
                        lock (osdHwndLock)
                        {
                            if (!origOsdPos.ContainsKey(h))
                            {
                                if (origOsdPos.Count > 32) origOsdPos.Clear();
                                origOsdPos[h] = (((long)rc.left) << 32) | (uint)rc.top;
                            }
                        }
                    }
                }
                // Clip 100% of NativeHWNDHost + DirectUIHWND pixels to 0x0 empty region AND park off-screen
                // synchronously (no SWP_ASYNCWINDOWPOS 1-frame flash, and NEVER SW_MINIMIZE -> zero Explorer CPU spin!)
                if (firstClip || movedBackOnScreen)
                {
                    IntPtr emptyRgn = CreateRectRgn(0, 0, 0, 0);
                    if (emptyRgn != IntPtr.Zero)
                    {
                        if (SetWindowRgn(h, emptyRgn, true) == 0) DeleteObject(emptyRgn);
                    }
                    SetWindowPos(h, IntPtr.Zero, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                }
                if (vis)
                {
                    // Single async SW_HIDE ONLY (never SW_MINIMIZE -> eliminates Explorer ImmersiveShell spin loop!)
                    ShowWindowAsync(h, SW_HIDE);
                }
                if (firstClip)
                {
                    WriteLineSafe("OSDLOG suppressed hwnd=" + h.ToInt64() + " vis=" + (vis ? 1 : 0));
                }
            }
            catch { }
        }

        private static void ScanAndSuppressNativeOsd()
        {
            uint expPid = FindExplorerShellPid();
            if (expPid == 0) return;
            IntPtr h = IntPtr.Zero;
            int guardCnt = 0;
            while ((h = FindWindowEx(IntPtr.Zero, h, "NativeHWNDHost", null)) != IntPtr.Zero && guardCnt++ < 64)
            {
                // Clip even currently-hidden NativeHWNDHost windows proactively so Frame 1 NEVER flashes!
                if (IsNativeOsdHost(h, expPid)) SuppressNativeOsdWindow(h, true);
            }
        }

        private static void RestoreNativeOsd()
        {
            var targets = new HashSet<IntPtr>();
            var clippedTargets = new HashSet<IntPtr>();
            var savedPos = new Dictionary<IntPtr, long>();
            lock (osdHwndLock)
            {
                foreach (var h in hiddenOsdHwnds) targets.Add(h);
                foreach (var h in regionClippedOsdHwnds)
                {
                    targets.Add(h);
                    clippedTargets.Add(h);
                }
                foreach (var kv in origOsdPos) savedPos[kv.Key] = kv.Value;
                hiddenOsdHwnds.Clear();
                regionClippedOsdHwnds.Clear();
                origOsdPos.Clear();
                osdSuppressTick.Clear();
            }
            uint expPid = FindExplorerShellPid();
            // Also catch any iconic Explorer NativeHWNDHost -> DirectUIHWND from legacy sessions
            IntPtr scan = IntPtr.Zero;
            int guardCnt = 0;
            while ((scan = FindWindowEx(IntPtr.Zero, scan, "NativeHWNDHost", null)) != IntPtr.Zero && guardCnt++ < 64)
            {
                if (IsIconic(scan) && IsNativeOsdHost(scan, expPid)) targets.Add(scan);
            }
            foreach (var h in targets)
            {
                try
                {
                    if (!IsWindow(h)) continue;
                    // Restore window region ONLY for HWNDs that we actually clipped!
                    if (clippedTargets.Contains(h))
                    {
                        SetWindowRgn(h, IntPtr.Zero, true);
                    }
                    long packed;
                    if (savedPos.TryGetValue(h, out packed))
                    {
                        int origX = (int)(packed >> 32);
                        int origY = (int)(packed & 0xFFFFFFFFL);
                        SetWindowPos(h, IntPtr.Zero, origX, origY, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                    }
                    // Silently clear minimized state ONLY if iconic so non-minimized native OSD stays untouched
                    if (IsIconic(h))
                    {
                        var wp = new WINDOWPLACEMENT();
                        wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
                        if (GetWindowPlacement(h, ref wp))
                        {
                            wp.flags = 0;
                            wp.showCmd = SW_HIDE;
                            SetWindowPlacement(h, ref wp);
                        }
                    }
                }
                catch { }
            }
        }

        private static void OnWinEventShow(IntPtr hHook, uint evType, IntPtr hwnd, int idObject, int idChild, uint dwThread, uint dwTime)
        {
            if (!hideNativeOsd || idObject != 0 || idChild != 0 || hwnd == IntPtr.Zero) return;
            if (evType != EVENT_OBJECT_SHOW && evType != EVENT_OBJECT_CREATE) return;
            try
            {
                var clsBuf = new StringBuilder(32);
                int len = GetClassName(hwnd, clsBuf, clsBuf.Capacity);
                if (len <= 0) return;
                string cls = clsBuf.ToString();
                uint expPid = osdHookExplorerPid;
                if (len == 14 && cls == "NativeHWNDHost")
                {
                    if (IsNativeOsdHost(hwnd, expPid)) SuppressNativeOsdWindow(hwnd, evType == EVENT_OBJECT_CREATE);
                }
                else if (len == 12 && cls == "DirectUIHWND")
                {
                    // Catch DirectUIHWND child show/create even if parent NativeHWNDHost stayed WS_VISIBLE!
                    IntPtr root = GetAncestor(hwnd, GA_ROOT);
                    if (root != IntPtr.Zero && root != hwnd)
                    {
                        clsBuf.Clear();
                        if (GetClassName(root, clsBuf, clsBuf.Capacity) == 14 && clsBuf.ToString() == "NativeHWNDHost")
                        {
                            if (IsNativeOsdHost(root, expPid)) SuppressNativeOsdWindow(root, true);
                        }
                    }
                }
            }
            catch { }
        }

        private static void EnsureOsdHookAttachedToExplorer()
        {
            if (!hideNativeOsd) return;
            uint expPid = FindExplorerShellPid();
            if (expPid == 0) return;
            if (osdHookThread != null && osdHookThread.IsAlive && osdHookExplorerPid == expPid) return;
            StopOsdHookThread();
            StartOsdHookThread();
        }

        private static void StartOsdHookThread()
        {
            uint expPid = FindExplorerShellPid();
            // NEVER install a system-wide pid=0 EVENT_OBJECT_SHOW hook across every process on Windows!
            if (expPid == 0) return;
            ManualResetEventSlim readyEvt = null;
            lock (osdThreadLock)
            {
                if (osdHookThread != null && osdHookThread.IsAlive && osdHookExplorerPid == expPid) return;
                osdHookExplorerPid = expPid;
                readyEvt = new ManualResetEventSlim(false);
                var localReady = readyEvt;
                var t = new Thread(() =>
                {
                    MSG pm;
                    PeekMessage(out pm, IntPtr.Zero, 0x0400, 0x0400, 0);
                    uint myTid = GetCurrentThreadId();
                    osdHookThreadId = myTid;
                    osdWinEventDelegate = OnWinEventShow;
                    // Scoped strictly to explorer.exe PID (CREATE..SHOW) -> zero cross-process overhead & zero Frame-1 flash!
                    IntPtr hHook = SetWinEventHook(EVENT_OBJECT_CREATE, EVENT_OBJECT_SHOW, IntPtr.Zero, osdWinEventDelegate, expPid, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
                    try { localReady.Set(); } catch { }
                    if (hideNativeOsd) ScanAndSuppressNativeOsd();
                    MSG msg;
                    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                    {
                        TranslateMessage(ref msg);
                        DispatchMessage(ref msg);
                    }
                    if (hHook != IntPtr.Zero) try { UnhookWinEvent(hHook); } catch { }
                    if (osdHookThreadId == myTid) osdHookThreadId = 0;
                    if (osdHookExplorerPid == expPid) osdHookExplorerPid = 0;
                });
                t.IsBackground = true;
                osdHookThread = t;
                t.Start();
            }
            if (readyEvt != null)
            {
                try { readyEvt.Wait(400); } catch { }
                try { readyEvt.Dispose(); } catch { }
            }
        }

        private static void StopOsdHookThread()
        {
            lock (osdThreadLock)
            {
                uint tid = osdHookThreadId;
                osdHookThreadId = 0;
                osdHookExplorerPid = 0;
                osdHookThread = null;
                if (tid != 0)
                {
                    try { PostThreadMessage(tid, 0x0012, UIntPtr.Zero, IntPtr.Zero); } catch { }
                }
            }
        }

        // ---------- Windows 10/11 Native Toast Banner Suppressor (keeps wpndatabase.db 100% alive!) ----------
        // Scoped strictly to ShellExperienceHost.exe / ShellHost.exe PIDs -> 0% system-wide CPU overhead,
        // zero registry mutation, and native toasts automatically resume on exit or crash!
        private const uint EVENT_OBJECT_UNCLOAKED = 0x8018;
        private static volatile bool hideNativeToast = false;
        private static readonly object toastThreadLock = new object();
        private static readonly object toastHwndLock = new object();
        private static readonly Dictionary<IntPtr, int> toastSuppressTick = new Dictionary<IntPtr, int>();
        private static WinEventDelegate toastWinEventDelegate = null;
        private static volatile uint toastHookThreadId = 0;
        private static string toastHookPidSig = "";
        private static HashSet<uint> toastHostPids = new HashSet<uint>();
        private static Thread toastHookThread = null;
        private static readonly StringBuilder toastClassBuf = new StringBuilder(64);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        private static readonly string[] TOAST_POSITIVE_TITLES = new[]
        {
            "新通知", "新的通知", "New notification", "New Notification",
            "新しい通知", "새 알림", "Neue Benachrichtigung",
            "Nouvelle notification", "Nueva notificación", "Notificación nueva",
        };

        private static readonly string[] TOAST_EXCLUDED_TITLES = new[]
        {
            "操作中心", "Action Center", "通知中心", "Notification Center",
            "快速设置", "Quick settings", "开始", "Start", "搜索", "Search",
            "网络", "Network", "日期", "Date", "音量", "Volume", "声音", "Sound",
            "电池", "Battery", "跳转列表", "Jump List", "输入", "Input",
        };

        private static List<uint> FindToastHostPids()
        {
            var outList = new List<uint>();
            foreach (var procName in new[] { "ShellExperienceHost", "ShellHost" })
            {
                try
                {
                    var procs = Process.GetProcessesByName(procName);
                    foreach (var p in procs)
                    {
                        try { if (p.Id > 0) outList.Add((uint)p.Id); } catch { }
                        finally { try { p.Dispose(); } catch { } }
                    }
                }
                catch { }
            }
            outList.Sort();
            return outList;
        }

        private static bool IsNativeToastBanner(IntPtr h, HashSet<uint> hostPids)
        {
            if (h == IntPtr.Zero || !IsWindow(h) || !IsWindowVisible(h)) return false;
            try
            {
                uint pid = 0;
                GetWindowThreadProcessId(h, out pid);
                if (pid == 0) return false;
                if (hostPids != null && hostPids.Count > 0)
                {
                    if (!hostPids.Contains(pid)) return false;
                }
                else
                {
                    string img = GetProcessImagePath(pid);
                    if (string.IsNullOrEmpty(img)
                        || (!img.EndsWith("\\ShellExperienceHost.exe", StringComparison.OrdinalIgnoreCase)
                            && !img.EndsWith("\\ShellHost.exe", StringComparison.OrdinalIgnoreCase)))
                    {
                        return false;
                    }
                }

                var clsSb = new StringBuilder(64);
                int cn = GetClassName(h, clsSb, clsSb.Capacity);
                if (cn <= 0 || clsSb.ToString() != "Windows.UI.Core.CoreWindow") return false;

                var titleSb = new StringBuilder(128);
                int tn = GetWindowText(h, titleSb, titleSb.Capacity);
                string title = tn > 0 ? titleSb.ToString().Trim() : "";

                if (title.Length > 0)
                {
                    for (int i = 0; i < TOAST_POSITIVE_TITLES.Length; i++)
                    {
                        if (string.Equals(title, TOAST_POSITIVE_TITLES[i], StringComparison.OrdinalIgnoreCase))
                            return true;
                    }
                    for (int i = 0; i < TOAST_EXCLUDED_TITLES.Length; i++)
                    {
                        if (title.IndexOf(TOAST_EXCLUDED_TITLES[i], StringComparison.OrdinalIgnoreCase) >= 0)
                            return false;
                    }
                }

                // Geometry fallback for any other OS locale: bottom-right compact toast popup (never tall Action Center!)
                RECT rc;
                if (!GetWindowRect(h, out rc)) return false;
                int w = rc.right - rc.left;
                int ht = rc.bottom - rc.top;
                int scrW = Math.Max(800, GetSystemMetrics(0));
                int scrH = Math.Max(600, GetSystemMetrics(1));
                return w >= 260 && w <= 560 && ht >= 50 && ht <= 480
                    && rc.right >= scrW - 90 && rc.bottom >= scrH - 160 && rc.top >= scrH / 2;
            }
            catch { return false; }
        }

        private static void SuppressNativeToastWindow(IntPtr h)
        {
            if (h == IntPtr.Zero || !IsWindowVisible(h)) return;
            try
            {
                int now = Environment.TickCount;
                lock (toastHwndLock)
                {
                    int prevTick;
                    if (toastSuppressTick.TryGetValue(h, out prevTick) && unchecked((uint)(now - prevTick)) < 350U)
                        return;
                    if (toastSuppressTick.Count > 32) toastSuppressTick.Clear();
                    toastSuppressTick[h] = now;
                }
                ShowWindowAsync(h, SW_HIDE);
            }
            catch { }
        }

        private static void ScanAndSuppressNativeToasts()
        {
            if (!hideNativeToast) return;
            var pids = new HashSet<uint>(FindToastHostPids());
            if (pids.Count == 0) return;
            IntPtr h = IntPtr.Zero;
            int guardCnt = 0;
            while ((h = FindWindowEx(IntPtr.Zero, h, "Windows.UI.Core.CoreWindow", null)) != IntPtr.Zero && guardCnt++ < 128)
            {
                if (IsWindowVisible(h) && IsNativeToastBanner(h, pids))
                {
                    SuppressNativeToastWindow(h);
                }
            }
        }

        private static void OnWinEventToast(IntPtr hHook, uint evType, IntPtr hwnd, int idObject, int idChild, uint dwThread, uint dwTime)
        {
            if (!hideNativeToast || idObject != 0 || idChild != 0 || hwnd == IntPtr.Zero) return;
            try
            {
                if (!IsWindowVisible(hwnd)) return;
                int now = Environment.TickCount;
                lock (toastHwndLock)
                {
                    int prevTick;
                    if (toastSuppressTick.TryGetValue(hwnd, out prevTick) && unchecked((uint)(now - prevTick)) < 350U)
                        return;
                }
                toastClassBuf.Clear();
                if (GetClassName(hwnd, toastClassBuf, toastClassBuf.Capacity) == 26
                    && toastClassBuf.ToString() == "Windows.UI.Core.CoreWindow")
                {
                    if (IsNativeToastBanner(hwnd, toastHostPids))
                    {
                        SuppressNativeToastWindow(hwnd);
                    }
                }
            }
            catch { }
        }

        private static void EnsureToastHookAttached()
        {
            if (!hideNativeToast) return;
            var pids = FindToastHostPids();
            if (pids.Count == 0) return;
            string sig = string.Join(",", pids);
            if (toastHookThread != null && toastHookThread.IsAlive && toastHookPidSig == sig) return;
            StopToastHookThread();
            StartToastHookThread();
        }

        private static void StartToastHookThread()
        {
            var pids = FindToastHostPids();
            if (pids.Count == 0) return;
            string sig = string.Join(",", pids);
            lock (toastThreadLock)
            {
                if (toastHookThread != null && toastHookThread.IsAlive && toastHookPidSig == sig) return;
                toastHookPidSig = sig;
                toastHostPids = new HashSet<uint>(pids);
                var pidListCopy = new List<uint>(pids);
                var t = new Thread(() =>
                {
                    MSG pm;
                    PeekMessage(out pm, IntPtr.Zero, 0x0400, 0x0400, 0);
                    uint myTid = GetCurrentThreadId();
                    toastHookThreadId = myTid;
                    toastWinEventDelegate = OnWinEventToast;
                    var hooks = new List<IntPtr>();
                    foreach (var p in pidListCopy)
                    {
                        IntPtr hShow = SetWinEventHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_SHOW, IntPtr.Zero, toastWinEventDelegate, p, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
                        if (hShow != IntPtr.Zero) hooks.Add(hShow);
                        IntPtr hUncloak = SetWinEventHook(EVENT_OBJECT_UNCLOAKED, EVENT_OBJECT_UNCLOAKED, IntPtr.Zero, toastWinEventDelegate, p, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
                        if (hUncloak != IntPtr.Zero) hooks.Add(hUncloak);
                    }
                    MSG msg;
                    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                    {
                        TranslateMessage(ref msg);
                        DispatchMessage(ref msg);
                    }
                    foreach (var hk in hooks)
                    {
                        try { UnhookWinEvent(hk); } catch { }
                    }
                    if (toastHookThreadId == myTid) toastHookThreadId = 0;
                    if (toastHookPidSig == sig) toastHookPidSig = "";
                });
                t.IsBackground = true;
                toastHookThread = t;
                t.Start();
            }
        }

        private static void StopToastHookThread()
        {
            lock (toastThreadLock)
            {
                uint tid = toastHookThreadId;
                toastHookThreadId = 0;
                toastHookPidSig = "";
                toastHookThread = null;
                if (tid != 0)
                {
                    try { PostThreadMessage(tid, 0x0012, UIntPtr.Zero, IntPtr.Zero); } catch { }
                }
            }
            lock (toastHwndLock) { toastSuppressTick.Clear(); }
        }

        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll")]
        private static extern bool SetDeviceGammaRamp(IntPtr hDC, ushort[] lpRamp);

        private sealed class CrashGuard
        {
            public bool ShowTaskbar;
            public int AutoHide = -1; // -1 = don't touch, 0 = always-on-top, 1 = auto-hide
            public bool ResetGamma;
            public List<long> AppBars = new List<long>();
        }

        private static readonly object guardLock = new object();
        private static CrashGuard guard = null;

        private static bool JsonBool(string json, string key)
        {
            Match m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*(true|false|1|0|null)", RegexOptions.IgnoreCase);
            return m.Success && (m.Groups[1].Value.ToLowerInvariant() == "true" || m.Groups[1].Value == "1");
        }

        private static void ParseGuard(string json)
        {
            json = (json ?? "").Trim();
            if (json.Length == 0 || json == "null" || json == "{}")
            {
                lock (guardLock) { guard = null; }
                return;
            }
            var g = new CrashGuard();
            g.ShowTaskbar = JsonBool(json, "showTaskbar");
            g.ResetGamma = JsonBool(json, "resetGamma");
            Match ah = Regex.Match(json, "\"autoHide\"\\s*:\\s*(true|false|1|0|null)", RegexOptions.IgnoreCase);
            if (ah.Success)
            {
                string v = ah.Groups[1].Value.ToLowerInvariant();
                if (v == "1" || v == "true") g.AutoHide = 1;
                else if (v == "0" || v == "false") g.AutoHide = 0;
            }
            Match ab = Regex.Match(json, "\"appbars\"\\s*:\\s*\\[([^\\]]*)\\]", RegexOptions.IgnoreCase);
            if (ab.Success)
            {
                foreach (Match n in Regex.Matches(ab.Groups[1].Value, "\\d+"))
                {
                    long h;
                    if (long.TryParse(n.Value, out h) && h != 0) g.AppBars.Add(h);
                }
            }
            lock (guardLock) { guard = g; }
        }

        private static void ApplyGuard()
        {
            CrashGuard g;
            lock (guardLock) { g = guard; }
            if (g == null) return;

            // 1) Unregister orphaned MacDesk appbars so the work area is released
            foreach (long h in g.AppBars)
            {
                try
                {
                    var d = new APPBARDATA();
                    d.cbSize = (uint)Marshal.SizeOf(typeof(APPBARDATA));
                    d.hWnd = new IntPtr(h);
                    SHAppBarMessage(ABM_REMOVE, ref d);
                }
                catch { }
            }

            IntPtr tray = IntPtr.Zero;
            try { tray = FindWindow("Shell_TrayWnd", null); } catch { }

            // 2) Restore the original taskbar auto-hide state
            if (g.AutoHide >= 0 && tray != IntPtr.Zero)
            {
                try
                {
                    var d = new APPBARDATA();
                    d.cbSize = (uint)Marshal.SizeOf(typeof(APPBARDATA));
                    d.hWnd = tray;
                    d.lParam = new IntPtr(g.AutoHide == 1 ? ABS_AUTOHIDE : ABS_ALWAYSONTOP);
                    SHAppBarMessage(ABM_SETSTATE, ref d);
                }
                catch { }
            }

            // 3) Re-show the primary + all secondary taskbars
            if (g.ShowTaskbar)
            {
                try
                {
                    if (tray != IntPtr.Zero) ShowWindow(tray, SW_SHOW);
                    IntPtr w = IntPtr.Zero;
                    int guardCount = 0;
                    while ((w = FindWindowEx(IntPtr.Zero, w, "Shell_SecondaryTrayWnd", null)) != IntPtr.Zero && guardCount++ < 64)
                    {
                        ShowWindow(w, SW_SHOW);
                    }
                    IntPtr start = FindWindow("Button", "Start");
                    if (start == IntPtr.Zero) start = FindWindow("Button", "\u5f00\u59cb");
                    if (start != IntPtr.Zero) ShowWindow(start, SW_SHOW);
                }
                catch { }
            }

            // 4) Reset the screen gamma ramp to linear (undo Night Shift / soft brightness tint)
            if (g.ResetGamma)
            {
                IntPtr hdc = IntPtr.Zero;
                try
                {
                    hdc = GetDC(IntPtr.Zero);
                    if (hdc != IntPtr.Zero)
                    {
                        var ramp = new ushort[256 * 3];
                        for (int i = 0; i < 256; i++)
                        {
                            ushort v = (ushort)(i * 257);
                            ramp[i] = v;
                            ramp[256 + i] = v;
                            ramp[512 + i] = v;
                        }
                        SetDeviceGammaRamp(hdc, ramp);
                    }
                }
                catch { }
                finally
                {
                    if (hdc != IntPtr.Zero) try { ReleaseDC(IntPtr.Zero, hdc); } catch { }
                }
            }
            // 5) Restore Windows 10 native Volume/Media OSD if we suppressed it
            try { RestoreNativeOsd(); } catch { }
        }

        [DllImport("user32.dll")]
        private static extern bool IsHungAppWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

        private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        private const int DWMWA_CLOAKED = 14;
        private const uint PW_RENDERFULLCONTENT = 0x00000002;

        private static int latestThumbReqId = 0;
        private static string pendingThumbArgs = null;
        private static int thumbWorkerActive = 0;

        // Out-of-process single-HWND thumbnail capture via PrintWindow(PW_RENDERFULLCONTENT).
        // Runs on a coalesced latest-wins ThreadPool worker -> 0.00ms Electron UI/renderer blocking!
        private static string CaptureSingleWindowThumb(IntPtr hwnd, int maxW, int maxH)
        {
            try
            {
                if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd) || IsHungAppWindow(hwnd))
                    return "";
                int cloaked = 0;
                try { if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return ""; } catch { }
                RECT raw;
                if (!GetWindowRect(hwnd, out raw)) return "";
                int rw = raw.right - raw.left;
                int rh = raw.bottom - raw.top;
                if (rw < 32 || rh < 24 || rw > 8192 || rh > 8192) return "";

                int cropX = 0, cropY = 0, cropW = rw, cropH = rh;
                RECT ext;
                try
                {
                    if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out ext, Marshal.SizeOf(typeof(RECT))) == 0)
                    {
                        int ex = Math.Max(0, ext.left - raw.left);
                        int ey = Math.Max(0, ext.top - raw.top);
                        int ew = Math.Min(rw - ex, ext.right - ext.left);
                        int eh = Math.Min(rh - ey, ext.bottom - ext.top);
                        if (ew >= 32 && eh >= 24)
                        {
                            cropX = ex; cropY = ey; cropW = ew; cropH = eh;
                        }
                    }
                }
                catch { }

                double scale = Math.Min((double)maxW / cropW, (double)maxH / cropH);
                if (scale > 1.0) scale = 1.0;
                int dw = Math.Max(24, (int)Math.Round(cropW * scale));
                int dh = Math.Max(16, (int)Math.Round(cropH * scale));

                using (var rawBmp = new Bitmap(rw, rh, PixelFormat.Format32bppPArgb))
                {
                    bool ok = false;
                    using (var gSrc = Graphics.FromImage(rawBmp))
                    {
                        IntPtr hdc = gSrc.GetHdc();
                        try
                        {
                            ok = PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT);
                            if (!ok) ok = PrintWindow(hwnd, hdc, 0);
                        }
                        finally
                        {
                            gSrc.ReleaseHdc(hdc);
                        }
                    }
                    if (!ok) return "";

                    using (var dst = new Bitmap(dw, dh, PixelFormat.Format24bppRgb))
                    {
                        using (var gDst = Graphics.FromImage(dst))
                        {
                            gDst.CompositingMode = CompositingMode.SourceCopy;
                            gDst.CompositingQuality = CompositingQuality.HighSpeed;
                            gDst.InterpolationMode = InterpolationMode.HighQualityBilinear;
                            gDst.SmoothingMode = SmoothingMode.None;
                            gDst.PixelOffsetMode = PixelOffsetMode.Half;
                            gDst.DrawImage(rawBmp, new Rectangle(0, 0, dw, dh), new Rectangle(cropX, cropY, cropW, cropH), GraphicsUnit.Pixel);
                        }
                        using (var ms = new MemoryStream(16384))
                        {
                            var codec = GetJpegCodec();
                            if (codec != null)
                            {
                                using (var ep = new EncoderParameters(1))
                                {
                                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 74L);
                                    dst.Save(ms, codec, ep);
                                }
                            }
                            else
                            {
                                dst.Save(ms, ImageFormat.Jpeg);
                            }
                            return "data:image/jpeg;base64," + Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
                        }
                    }
                }
            }
            catch
            {
                return "";
            }
        }

        private static void ProcessThumbArgs(string args)
        {
            if (string.IsNullOrEmpty(args)) return;
            string[] parts = args.Split(' ');
            if (parts.Length < 4) return;
            int reqId, maxW, maxH;
            if (!int.TryParse(parts[0], out reqId)) return;
            if (!int.TryParse(parts[1], out maxW)) maxW = 256;
            if (!int.TryParse(parts[2], out maxH)) maxH = 160;
            maxW = Math.Max(64, Math.Min(480, maxW));
            maxH = Math.Max(40, Math.Min(320, maxH));
            if (Volatile.Read(ref latestThumbReqId) != reqId) return;

            string[] rawHwnds = parts[3].Split(',');
            var sb = new StringBuilder(512);
            sb.Append("THUMBS {\"reqId\":").Append(reqId).Append(",\"thumbs\":{");
            bool first = true;
            int limit = Math.Min(4, rawHwnds.Length);
            for (int i = 0; i < limit; i++)
            {
                if (Volatile.Read(ref latestThumbReqId) != reqId) return;
                long hv;
                if (!long.TryParse(rawHwnds[i].Trim(), out hv) || hv <= 0) continue;
                string url = CaptureSingleWindowThumb(new IntPtr(hv), maxW, maxH);
                if (string.IsNullOrEmpty(url)) continue;
                if (!first) sb.Append(',');
                first = false;
                sb.Append('"').Append(hv).Append("\":\"").Append(url).Append('"');
            }
            sb.Append("}}");
            if (Volatile.Read(ref latestThumbReqId) == reqId)
            {
                WriteLineSafe(sb.ToString());
            }
        }

        private static void ScheduleThumbRequest(string rest)
        {
            if (string.IsNullOrEmpty(rest)) return;
            int sp = rest.IndexOf(' ');
            int reqId;
            if (sp > 0 && int.TryParse(rest.Substring(0, sp), out reqId))
            {
                Volatile.Write(ref latestThumbReqId, reqId);
            }
            Interlocked.Exchange(ref pendingThumbArgs, rest);
            if (Interlocked.CompareExchange(ref thumbWorkerActive, 1, 0) != 0) return;
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try
                {
                    while (true)
                    {
                        string next = Interlocked.Exchange(ref pendingThumbArgs, null);
                        if (next == null)
                        {
                            Interlocked.Exchange(ref thumbWorkerActive, 0);
                            if (Volatile.Read(ref pendingThumbArgs) != null && Interlocked.CompareExchange(ref thumbWorkerActive, 1, 0) == 0)
                                continue;
                            break;
                        }
                        try { ProcessThumbArgs(next); } catch { }
                    }
                }
                catch
                {
                    Interlocked.Exchange(ref thumbWorkerActive, 0);
                }
            });
        }

        [StructLayout(LayoutKind.Sequential, Pack = 8)]
        private struct SHQUERYRBINFO
        {
            public uint cbSize;
            public long i64Size;
            public long i64NumItems;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHQueryRecycleBinW(string pszRootPath, ref SHQUERYRBINFO pSHQueryRBInfo);

        private static long QueryRecycleCount()
        {
            try
            {
                var info = new SHQUERYRBINFO();
                info.cbSize = (uint)Marshal.SizeOf(typeof(SHQUERYRBINFO));
                if (SHQueryRecycleBinW(null, ref info) == 0) return info.i64NumItems < 0 ? 0 : info.i64NumItems;
            }
            catch { }
            return 0;
        }

        [MTAThread]
        private static int Main()
        {
            var utf8NoBom = new UTF8Encoding(false);
            // Under detached/no-console spawn (needed to survive parent Job Object close on crash!),
            // SetConsoleCP/SetConsoleOutputCP throws IOException; wrap std handles directly in UTF-8 streams.
            try { Console.OutputEncoding = utf8NoBom; } catch { }
            try { Console.InputEncoding = utf8NoBom; } catch { }
            try { utf8Out = new StreamWriter(Console.OpenStandardOutput(), utf8NoBom) { AutoFlush = true }; } catch { }
            try { utf8In = new StreamReader(Console.OpenStandardInput(), utf8NoBom); } catch { }
            // Protect WH_KEYBOARD_LL from stop-the-world blocking Gen2 GC pauses!
            try { System.Runtime.GCSettings.LatencyMode = System.Runtime.GCLatencyMode.SustainedLowLatency; } catch { }

            var worker = new Thread(BrightnessWorkerLoop);
            worker.IsBackground = true;
            worker.Start();

            InitAudioCallbacks();
            EmitState(true);

            // Probe DDC/CI + WMI displays on a background thread so audio/net/GUARD/HIDEOSD respond in <40ms!
            var displayProbe = new Thread(() =>
            {
                try
                {
                    ProbeDisplays();
                    EmitState(true);
                    Thread.Sleep(2500);
                    GC.Collect(2, GCCollectionMode.Optimized, false);
                }
                catch { }
            });
            displayProbe.IsBackground = true;
            displayProbe.Start();

            InitSmtcBackground();

            bool cleanQuit = false;
            string line;
            while (true)
            {
                try { line = utf8In != null ? utf8In.ReadLine() : Console.In.ReadLine(); }
                catch { line = null; }
                if (line == null) break; // stdin EOF / broken pipe: parent is gone
                line = line.Trim();
                if (line.Length == 0) continue;
                if (line == "QUIT") { cleanQuit = true; break; }
                try
                {
                if (line.StartsWith("GUARD"))
                {
                    try { ParseGuard(line.Substring(5)); } catch { }
                }
                else if (line == "KEYPING")
                {
                    EmbeddedKeyHook.Ping();
                }
                else if (line.StartsWith("KEYHOOK "))
                {
                    string[] kp = line.Substring(8).Trim().Split(' ');
                    if (kp.Length >= 5)
                    {
                        EmbeddedKeyHook.Configure(
                            kp[0] == "1", kp[1] == "1", kp[2] == "1", kp[3] == "1", kp[4] == "1",
                            (ev) => WriteLineSafe("KEY " + ev)
                        );
                    }
                }
                else if (line == "TRIM" || line == "TRIM DEEP")
                {
                    bool deep = (line == "TRIM DEEP") || !EmbeddedKeyHook.IsActive;
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        bool ok = false;
                        try
                        {
                            if (deep)
                            {
                                // Safe full working-set trim (screen locked/suspended OR keyhook inactive)
                                GC.Collect(2, GCCollectionMode.Forced, true, true);
                                GC.WaitForPendingFinalizers();
                                GC.Collect(2, GCCollectionMode.Forced, true, true);
                                IntPtr self = GetCurrentProcess();
                                try { ok = K32EmptyWorkingSet(self); } catch { }
                                if (!ok) ok = SetProcessWorkingSetSize(self, new IntPtr(-1), new IntPtr(-1));
                            }
                            else
                            {
                                // Non-blocking background GC while WH_KEYBOARD_LL is active (never risks 300ms hook timeout!)
                                GC.Collect(2, GCCollectionMode.Optimized, false);
                                ok = true;
                            }
                        }
                        catch { }
                        WriteLineSafe(ok ? "TRIMMED 1" : "TRIMMED 0");
                    });
                }
                else if (line == "GET")
                {
                    // Fast path (<2ms): never stall on slow DDC/CI or WMI queries during periodic polling!
                    EmbeddedKeyHook.Ping();
                    EmitState(true);
                    ThreadPool.QueueUserWorkItem(_ => MaybeProbeAuxSignals(false));
                }
                else if (line == "LISTAUDIO")
                {
                    WriteLineSafe("AUDIO " + BuildAudioDetailJson());
                }
                else if (line.StartsWith("SETDEV "))
                {
                    string devId = line.Substring(7).Trim();
                    SetDefaultAudioDevice(devId);
                    EmitState(false);
                    WriteLineSafe("AUDIO " + BuildAudioDetailJson());
                }
                else if (line.StartsWith("APPVOL "))
                {
                    string rest = line.Substring(7).Trim();
                    int sp = rest.LastIndexOf(' ');
                    if (sp > 0)
                    {
                        string key = rest.Substring(0, sp).Trim();
                        int v;
                        if (int.TryParse(rest.Substring(sp + 1).Trim(), out v))
                        {
                            SetAppSessionAudio(key, v, null);
                        }
                    }
                    WriteLineSafe("AUDIO " + BuildAudioDetailJson());
                }
                else if (line.StartsWith("APPMUTE "))
                {
                    string rest = line.Substring(8).Trim();
                    int sp = rest.LastIndexOf(' ');
                    if (sp > 0)
                    {
                        string key = rest.Substring(0, sp).Trim();
                        bool m = rest.Substring(sp + 1).Trim() == "1";
                        SetAppSessionAudio(key, null, m);
                    }
                    WriteLineSafe("AUDIO " + BuildAudioDetailJson());
                }
                else if (line.StartsWith("HIDEOSD "))
                {
                    bool on = line.Substring(8).Trim() == "1";
                    hideNativeOsd = on;
                    if (on)
                    {
                        EnsureOsdHookAttachedToExplorer();
                        ScanAndSuppressNativeOsd();
                    }
                    else
                    {
                        StopOsdHookThread();
                        RestoreNativeOsd();
                    }
                }
                else if (line.StartsWith("HIDETOAST "))
                {
                    bool on = line.Substring(10).Trim() == "1";
                    hideNativeToast = on;
                    if (on)
                    {
                        StartToastHookThread();
                        ScanAndSuppressNativeToasts();
                    }
                    else
                    {
                        StopToastHookThread();
                    }
                }
                else if (line == "SUPPRESSTOAST")
                {
                    if (hideNativeToast) ThreadPool.QueueUserWorkItem(_ => ScanAndSuppressNativeToasts());
                }
                else if (line == "GETMEDIA")
                {
                    ThreadPool.QueueUserWorkItem(_ => EmitMediaSnapshot(true));
                }
                else if (line == "RECYCLE")
                {
                    ThreadPool.QueueUserWorkItem(_ => WriteLineSafe("RECYCLE " + QueryRecycleCount()));
                }
                else if (line.StartsWith("THUMBS "))
                {
                    ScheduleThumbRequest(line.Substring(7).Trim());
                }
                else if (line.StartsWith("MEDIASEEK "))
                {
                    double sec;
                    if (double.TryParse(line.Substring(10).Trim(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out sec))
                    {
                        ThreadPool.QueueUserWorkItem(_ =>
                        {
                            TrySmtcSeek(sec);
                            Thread.Sleep(90);
                            EmitMediaSnapshot(true);
                        });
                    }
                }
                else if (line.StartsWith("MEDIASELECT "))
                {
                    string appId = line.Substring(12).Trim();
                    ThreadPool.QueueUserWorkItem(_ => SelectSmtcApp(appId));
                }
                else if (line.StartsWith("MEDIA "))
                {
                    string act = line.Substring(6).Trim();
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        TrySmtcCommand(act);
                        Thread.Sleep(120);
                        EmitMediaSnapshot(true);
                    });
                }
                else if (line == "REFRESHDISPLAY")
                {
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        try
                        {
                            ProbeDisplays();
                            EmitState(false);
                        }
                        catch { }
                    });
                }
                else if (line.StartsWith("VOLSTEP "))
                {
                    int d;
                    if (int.TryParse(line.Substring(8), out d)) StepAudioVolume(d);
                    EmitState(false);
                }
                else if (line.StartsWith("VOL "))
                {
                    int v;
                    if (int.TryParse(line.Substring(4), out v)) SetAudioVolume(v);
                    EmitState(false);
                }
                else if (line.StartsWith("MUTE "))
                {
                    SetAudioMute(line.Substring(5).Trim() == "1");
                    EmitState(false);
                }
                else if (line == "TOGGLEMUTE")
                {
                    int vol; bool m;
                    ReadAudio(out vol, out m);
                    SetAudioMute(!m);
                    EmitState(false);
                }
                else if (line.StartsWith("BRI "))
                {
                    int b;
                    if (int.TryParse(line.Substring(4), out b))
                    {
                        b = Math.Max(0, Math.Min(100, b));
                        currentBri = b;
                        Interlocked.Exchange(ref pendingBri, b);
                        briEvent.Set();
                    }
                    // Immediate non-blocking reply (<0.5ms!) so slider dragging is silky 60fps
                    EmitState(false);
                }
                }
                catch { }
            }

            if (!cleanQuit)
            {
                try { ApplyGuard(); } catch { }
                bool armed;
                lock (guardLock) { armed = guard != null; }
                WriteLineSafe("GUARDED " + (armed ? 1 : 0)); // diagnostic only (stdout is usually gone by now)
            }
            else
            {
                try { RestoreNativeOsd(); } catch { }
            }

            hideNativeOsd = false;
            hideNativeToast = false;
            EmbeddedKeyHook.Stop();
            StopOsdHookThread();
            StopToastHookThread();
            CleanupAudioCallbacks();
            workerStop = true;
            briEvent.Set();
            lock (ddcLock) { DisposeDdcLocked(); }
            return 0;
        }
    }

    // Embedded low-level keyboard & hardware volume/media hook (shares sysctrl CLR -> eliminates a whole .NET process!)
    internal static class EmbeddedKeyHook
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

        private static readonly object stateLock = new object();
        private static volatile bool interceptWinTap = false;
        private static volatile bool interceptWinS = false;
        private static volatile bool interceptWinA = false;
        private static volatile bool interceptVolKeys = false;
        private static volatile bool observeMediaKeys = false;

        private static bool winDown = false;
        private static bool otherKey = false;
        private static long winDownTick = 0;
        private static int swallowedKey = 0;

        // Pre-sized ring buffer for ZERO heap allocations inside WH_KEYBOARD_LL HookCallback!
        // Bit layout of queue item: (action << 16) | winVk
        //   action 1..11 = emit key event string; 101 = SendMaskOnly; 102 = SendMaskAndWinUp(winVk)
        private const int ACT_READY = 1, ACT_WIN_TAP = 2, ACT_WIN_S = 3, ACT_WIN_A = 4;
        private const int ACT_VOL_UP = 5, ACT_VOL_UP_FINE = 6, ACT_VOL_DOWN = 7, ACT_VOL_DOWN_FINE = 8, ACT_VOL_MUTE = 9;
        private const int ACT_MEDIA_PP = 10, ACT_MEDIA_NEXT = 11, ACT_MEDIA_PREV = 12;
        private const int ACT_SEND_MASK = 101, ACT_SEND_MASK_WIN_UP = 102;
        private static readonly string[] EVENT_NAMES = new string[]
        {
            null, "READY", "WIN_TAP", "WIN_S", "WIN_A",
            "VOL_UP", "VOL_UP_FINE", "VOL_DOWN", "VOL_DOWN_FINE", "VOL_MUTE",
            "MEDIA_PLAYPAUSE", "MEDIA_NEXT", "MEDIA_PREV"
        };
        private const int RING_MASK = 63;
        private static readonly int[] ring = new int[64];
        private static int ringHead = 0;
        private static int ringTail = 0;

        private static IntPtr hookId = IntPtr.Zero;
        private static uint hookThreadId = 0;
        private static Thread hookThread = null;
        private static Thread writerThread = null;
        private static LowLevelKeyboardProc hookDelegate;
        private static Action<string> emitter;
        private static readonly AutoResetEvent outSignal = new AutoResetEvent(false);
        private static volatile bool active = false;
        private static int lastPingTick = Environment.TickCount;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public UIntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        private struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int ptX, ptY; }
        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT { public uint type; public INPUTUNION u; }
        [StructLayout(LayoutKind.Explicit)]
        private struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public UIntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public UIntPtr dwExtraInfo; }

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

        public static bool IsActive
        {
            get { return active && hookId != IntPtr.Zero; }
        }

        public static void Ping()
        {
            Thread.VolatileWrite(ref lastPingTick, Environment.TickCount);
        }

        public static void Configure(bool winTap, bool winS, bool winA, bool volKeys, bool mediaObs, Action<string> emitFn)
        {
            Ping();
            interceptWinTap = winTap;
            interceptWinS = winS;
            interceptWinA = winA;
            interceptVolKeys = volKeys;
            observeMediaKeys = mediaObs;
            emitter = emitFn;
            bool any = winTap || winS || winA || volKeys || mediaObs;
            if (!any) { Stop(); return; }

            bool alreadyRunning = false;
            lock (stateLock)
            {
                if (active && hookThread != null && hookThread.IsAlive)
                {
                    alreadyRunning = true;
                }
                else
                {
                    active = true;
                    Thread.VolatileWrite(ref ringHead, 0);
                    Thread.VolatileWrite(ref ringTail, 0);
                    writerThread = new Thread(WriterLoop) { IsBackground = true, Name = "KeyHookWriter", Priority = ThreadPriority.AboveNormal };
                    writerThread.Start();
                    hookThread = new Thread(HookLoop) { IsBackground = true, Name = "KeyHookPump", Priority = ThreadPriority.AboveNormal };
                    hookThread.Start();
                }
            }
            // Emit READY directly from Main without touching SPSC ringTail (HookLoop stays sole producer!)
            if (alreadyRunning && emitFn != null)
            {
                try { emitFn("READY"); } catch { }
            }
        }

        public static void Stop()
        {
            Thread oldHook = null;
            Thread oldWriter = null;
            lock (stateLock)
            {
                active = false;
                uint tid = hookThreadId;
                hookThreadId = 0;
                oldHook = hookThread;
                oldWriter = writerThread;
                hookThread = null;
                writerThread = null;
                if (tid != 0)
                {
                    try { PostThreadMessage(tid, WM_QUIT, UIntPtr.Zero, IntPtr.Zero); } catch { }
                }
                outSignal.Set();
            }
            try { if (oldHook != null && oldHook.IsAlive && oldHook != Thread.CurrentThread) oldHook.Join(400); } catch { }
            try { if (oldWriter != null && oldWriter.IsAlive && oldWriter != Thread.CurrentThread) oldWriter.Join(400); } catch { }
        }

        private static void WriterLoop()
        {
            while (active)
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
                        if (act == ACT_SEND_MASK)
                        {
                            SendMaskOnly();
                        }
                        else if (act == ACT_SEND_MASK_WIN_UP)
                        {
                            SendMaskAndWinUp((ushort)arg);
                        }
                        else if (act > 0 && act < EVENT_NAMES.Length)
                        {
                            var fn = emitter;
                            if (fn != null) fn(EVENT_NAMES[act]);
                        }
                    }
                    catch { }
                }
            }
        }

        private static void HookLoop()
        {
            uint myTid = GetCurrentThreadId();
            hookThreadId = myTid;
            MSG peekMsg;
            PeekMessage(out peekMsg, IntPtr.Zero, WM_USER, WM_USER, PM_NOREMOVE);
            hookDelegate = HookCallback;
            IntPtr localHook = IntPtr.Zero;
            try
            {
                using (Process curProc = Process.GetCurrentProcess())
                using (ProcessModule curMod = curProc.MainModule)
                {
                    localHook = SetWindowsHookEx(WH_KEYBOARD_LL, hookDelegate, GetModuleHandle(curMod.ModuleName), 0);
                }
            }
            catch { localHook = IntPtr.Zero; }

            if (localHook == IntPtr.Zero)
            {
                if (hookThreadId == myTid) { active = false; hookThreadId = 0; }
                return;
            }
            hookId = localHook;
            EnqueueAction(ACT_READY);
            MSG msg;
            while (active && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }
            try { UnhookWindowsHookEx(localHook); } catch { }
            if (hookId == localHook) hookId = IntPtr.Zero;
            if (hookThreadId == myTid) hookThreadId = 0;
        }

        // Ultra-fast, zero-allocation, zero-SendInput-reentrancy low-level keyboard hook (<5us/key!)
        private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                try
                {
                    // Direct unmanaged reads (0 managed heap allocation -> immune to GC pauses!)
                    int vk = Marshal.ReadInt32(lParam, 0);
                    uint flags = (uint)Marshal.ReadInt32(lParam, 8);
                    if (unchecked((uint)(Environment.TickCount - Thread.VolatileRead(ref lastPingTick))) > 5000U)
                    {
                        winDown = false; otherKey = false; swallowedKey = 0;
                        return CallNextHookEx(hookId, nCode, wParam, lParam);
                    }

                    int msg = wParam.ToInt32();
                    bool isDown = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
                    bool isUp = (msg == WM_KEYUP || msg == WM_SYSKEYUP);

                    // Intercept hardware AND driver-injected (Fn-key / headset / mouse macro) volume keys BEFORE LLKHF_INJECTED filter!
                    // MacDesk adjusts audio via CoreAudio COM only (never SendInput VK_VOLUME_*), so zero self-reentrancy!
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

                    // Ignore injected keys for Win-tap synthesis (our own SendInput VK_MASK / Win-up)
                    if ((flags & LLKHF_INJECTED) != 0) return CallNextHookEx(hookId, nCode, wParam, lParam);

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
                                // Offload SendInput to WriterLoop (eliminates WH_KEYBOARD_LL re-entrancy deadlock!)
                                EnqueueAction(ACT_SEND_MASK_WIN_UP, vk);
                                if (elapsed < 750) EnqueueAction(ACT_WIN_TAP);
                                return (IntPtr)1;
                            }
                        }
                        return CallNextHookEx(hookId, nCode, wParam, lParam);
                    }

                    if (winDown && !IsKeyDown(VK_LWIN) && !IsKeyDown(VK_RWIN)) { winDown = false; otherKey = false; swallowedKey = 0; }
                    if (isUp && swallowedKey != 0 && vk == swallowedKey) { swallowedKey = 0; return (IntPtr)1; }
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
    }
}
