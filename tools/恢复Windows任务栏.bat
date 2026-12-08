@echo off
chcp 65001 >nul
echo 正在恢复 Windows 原生任务栏、色温与窗口区域...

if exist "%~dp0macdesk-guard.exe" (
  "%~dp0macdesk-guard.exe" --restore-now --restore-gamma
  echo 已通过 macdesk-guard 完成恢复！
  timeout /t 2 >nul
  exit /b 0
)

if exist "%~dp0..\target\release\macdesk-guard.exe" (
  "%~dp0..\target\release\macdesk-guard.exe" --restore-now --restore-gamma
  echo 已通过 macdesk-guard 完成恢复！
  timeout /t 2 >nul
  exit /b 0
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Add-Type 'using System;using System.Runtime.InteropServices;[StructLayout(LayoutKind.Sequential)]public struct RECT{public int l,t,r,b;}[StructLayout(LayoutKind.Sequential)]public struct ABD{public uint cb;public IntPtr hw;public uint cbMsg;public uint edge;public RECT rc;public IntPtr lp;}public class TB{[DllImport(\"user32.dll\")]public static extern IntPtr FindWindow(string c,string t);[DllImport(\"user32.dll\")]public static extern IntPtr FindWindowEx(IntPtr p,IntPtr a,string c,string t);[DllImport(\"user32.dll\")]public static extern int SetWindowRgn(IntPtr h,IntPtr r,bool redraw);[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int n);[DllImport(\"shell32.dll\")]public static extern UIntPtr SHAppBarMessage(uint m,ref ABD d);}';" ^
  "$h=[TB]::FindWindow('Shell_TrayWnd',$null); if($h -ne 0){[TB]::SetWindowRgn($h,[IntPtr]::Zero,$true)|Out-Null; [TB]::ShowWindow($h,5)|Out-Null; $d=New-Object ABD; $d.cb=[Runtime.InteropServices.Marshal]::SizeOf($d); $d.hw=$h; $d.lp=[IntPtr]::Zero; [TB]::SHAppBarMessage(10,[ref]$d)|Out-Null};" ^
  "$w=[IntPtr]::Zero; while(($w=[TB]::FindWindowEx([IntPtr]::Zero,$w,'Shell_SecondaryTrayWnd',$null)) -ne 0){[TB]::SetWindowRgn($w,[IntPtr]::Zero,$true)|Out-Null; [TB]::ShowWindow($w,5)|Out-Null};" ^
  "Write-Host 'Windows 原生任务栏已恢复常驻显示！'"
timeout /t 2 >nul
