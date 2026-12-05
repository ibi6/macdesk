Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electron = dir & "\node_modules\electron\dist\electron.exe"
If fso.FileExists(electron) Then
  sh.Run """" & electron & """ """ & dir & """", 0, False
Else
  MsgBox "Electron runtime not found. Please run 'npm install' in " & dir, 48, "MacDesk"
End If
