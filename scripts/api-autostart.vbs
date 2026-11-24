' ============================================================================
' GudangOS — autostart API lewat registry Run (TANPA console window)
' wscript.exe adalah host GUI, jadi tidak ada jendela hitam.
' API dijalankan lewat scripts/api-autostart.js yang men-spawn proses detached
' dan menulis log ke .local\logs\api.log.
' ============================================================================
Option Explicit

Dim sh, fso, base, nodeExe, scriptPath, logDir
base = "C:\IndustrialProgrammer\gudangos"
nodeExe = "C:\Program Files\nodejs\node.exe"
scriptPath = base & "\scripts\api-autostart.js"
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
' 0 = hidden, False = jangan tunggu. api-autostart.js idempoten: kalau port
' sudah melayani, ia keluar sendiri tanpa menjalankan proses kedua.
sh.CurrentDirectory = base
sh.Run """" & nodeExe & """ """ & scriptPath & """", 0, False
