Option Explicit

Dim fso, shell, scriptDir, ps1Path, pwshExe, cmdLine
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1Path = fso.BuildPath(scriptDir, "launch-desktop.ps1")

pwshExe = "C:\Program Files\PowerShell\7\pwsh.exe"
If Not fso.FileExists(pwshExe) Then
  pwshExe = "pwsh.exe"
End If

cmdLine = """" & pwshExe & """ -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1Path & """"
shell.Run cmdLine, 0, False
