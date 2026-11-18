@echo off
title Bukti RBAC GudangOS
echo ============================================================
echo   BUKTI HAK AKSES TERSIMPAN DI DATABASE
echo ============================================================
echo.
"C:\IndustrialProgrammer\gudangos\.local\pgsql\bin\psql.exe" -h 127.0.0.1 -p 55432 -U postgres -d gudangos -P pager=off -f "C:\IndustrialProgrammer\gudangos\db\tests\cek-cepat.sql"
echo.
echo ============================================================
echo Selesai. Tekan tombol apa saja untuk menutup jendela ini.
pause >nul
