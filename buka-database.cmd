@echo off
title GudangOS - PostgreSQL
"C:\IndustrialProgrammer\gudangos\.local\pgsql\bin\psql.exe" -h 127.0.0.1 -p 55432 -U postgres -d gudangos
echo.
echo Koneksi ditutup. Tekan tombol apa saja untuk keluar.
pause >nul
