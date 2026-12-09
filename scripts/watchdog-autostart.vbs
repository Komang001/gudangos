' ============================================================================
' GudangOS - watchdog autostart (TANPA jendela sama sekali)
' Dipanggil Scheduled Task "GudangOS Watchdog" tiap 5 menit.
' wscript.exe adalah program GUI, jadi tidak ada konsol yang sempat berkedip;
' PowerShell dijalankan dengan window style 0 (hidden) dan tidak ditunggu.
' ============================================================================
Option Explicit

Dim sh, fso, base, scriptPath
base = "C:\IndustrialProgrammer\gudangos"
scriptPath = base & "\scripts\watchdog.ps1"

Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FileExists(scriptPath) Then WScript.Quit 1

Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = base
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptPath & """", 0, False
