' ============================================================================
' GudangOS — watchdog autostart (registry Run, TANPA console window)
' Menjalankan scripts/watchdog.js yang memeriksa API tiap 5 menit dan
' menyalakannya ulang bila mati. Satu instance saja (lock file di .local).
' ============================================================================
Option Explicit

Dim sh, fso, base, nodeExe, scriptPath, logDir
base = "C:\IndustrialProgrammer\gudangos"
nodeExe = "C:\Program Files\nodejs\node.exe"
scriptPath = base & "\scripts\watchdog.js"
logDir = base & "\.local\logs"

Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FolderExists(logDir) Then
    On Error Resume Next
    fso.CreateFolder logDir
    On Error GoTo 0
End If

If Not fso.FileExists(scriptPath) Then
    WScript.Quit 1
End If
If Not fso.FileExists(nodeExe) Then
    WScript.Quit 1
End If

Set sh = CreateObject("WScript.Shell")
' 0 = hidden, False = jangan tunggu. watchdog menulis sendiri ke .local\logs\watchdog.log
sh.CurrentDirectory = base
sh.Run """" & nodeExe & """ """ & scriptPath & """", 0, False
