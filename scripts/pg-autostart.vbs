' ============================================================================
' GudangOS — launcher autostart untuk registry Run (TANPA console window)
' wscript.exe adalah host GUI, jadi tidak ada jendela hitam sama sekali.
' ============================================================================
Option Explicit

Dim sh, fso, base, nodeExe, scriptPath, logDir
base = "C:\IndustrialProgrammer\gudangos"
nodeExe = "C:\Program Files\nodejs\node.exe"
scriptPath = base & "\scripts\pg-start.ps1"
logDir = base & "\.local\logs"

Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FolderExists(logDir) Then
    On Error Resume Next
    fso.CreateFolder logDir
    On Error GoTo 0
End If

If Not fso.FileExists(scriptPath) Then
    ' Tidak ada yang bisa dijalankan; keluar diam-diam agar tidak memunculkan dialog.
    WScript.Quit 1
End If

Set sh = CreateObject("WScript.Shell")
' 0 = hidden, False = jangan tunggu
' pg-start.ps1 menjalankan postmaster dengan console TERSEMBUNYI, sehingga
' backend per koneksi mewarisi console itu dan tidak memunculkan jendela baru.
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptPath & """", 0, False
