@echo off
REM ============================================================================
REM GudangOS - start / stop PostgreSQL portable (tanpa admin)
REM   scripts\pg-service.cmd start   -> nyalakan (diam, cocok untuk Task Scheduler)
REM   scripts\pg-service.cmd stop    -> matikan dengan rapi
REM   scripts\pg-service.cmd status  -> cek apakah port 55432 melayani koneksi
REM ============================================================================
setlocal
set BASE=C:\IndustrialProgrammer\gudangos
set PGBIN=%BASE%\.local\pgsql\bin
set PGDATA=%BASE%\.local\pgdata
set PGLOG=%BASE%\.local\logs\postgres.log

if /I "%~1"=="start" goto start
if /I "%~1"=="stop" goto stop
if /I "%~1"=="status" goto status
echo Pakai: %~nx0 [start^|stop^|status]
exit /b 1

:start
"%ProgramFiles%\nodejs\node.exe" "%BASE%\scripts\pg-autostart.js"
exit /b %ERRORLEVEL%

:stop
"%PGBIN%\pg_ctl.exe" -D "%PGDATA%" -m fast -w -t 60 stop
exit /b %ERRORLEVEL%

:status
"%PGBIN%\pg_isready.exe" -h 127.0.0.1 -p 55432
exit /b %ERRORLEVEL%
