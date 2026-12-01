@echo off
rem Builds Roar for Windows from this folder: checks, then the installer and
rem the unpacked app in dist\, so the application carries the current code.
rem The Prowl network daemon and the browser bridge host build from source (Go)
rem and are bundled in every mode: the installer ships them through packaging,
rem the quick build stages them for "npm start".
rem
rem   build.cmd                 type-check, unit tests, then the installer
rem   build.cmd --skip-tests    the installer without running the checks
rem   build.cmd --quick         compile only (out\), for "npm start"; no installer
rem   build.cmd --help
setlocal EnableExtensions
cd /d "%~dp0"

set "SKIP_TESTS="
set "QUICK="

:args
if "%~1"=="" goto :start
if /i "%~1"=="--skip-tests" (set "SKIP_TESTS=1" & shift & goto :args)
if /i "%~1"=="--quick" (set "QUICK=1" & shift & goto :args)
if /i "%~1"=="--help" goto :usage
if /i "%~1"=="-h" goto :usage
if /i "%~1"=="/?" goto :usage
echo Unknown option: %~1
goto :usage_error

:start
echo.
echo === Roar build ===

rem -- Node.js 22.12 or later (README: Development) --
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH. Install Node.js 22.12 or later and try again.
  exit /b 1
)
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)"
if errorlevel 1 (
  for /f %%v in ('node -v') do echo Node.js %%v is too old: Roar needs 22.12 or later.
  exit /b 1
)

rem -- Go builds Prowl and the browser bridge host from source; every mode bundles them --
where go >nul 2>nul
if errorlevel 1 (
  echo Go was not found on PATH. Prowl and the browser bridge host build from source:
  echo install Go from https://go.dev/dl/ and try again.
  exit /b 1
)

rem -- A running Roar locks the files the installer build replaces --
if not defined QUICK (
  tasklist /FI "IMAGENAME eq Roar.exe" /NH 2>nul | find /i "Roar.exe" >nul
  if not errorlevel 1 (
    echo Roar is running. Close it, then run build.cmd again: its files in dist\ are in use.
    exit /b 1
  )
)

rem -- Dependencies: installed, and current with package-lock.json --
set "INSTALL="
if not exist "node_modules\.package-lock.json" set "INSTALL=1"
if not defined INSTALL (
  node -e "const fs=require('fs');process.exit(fs.statSync('package-lock.json').mtimeMs>fs.statSync('node_modules/.package-lock.json').mtimeMs?1:0)"
  if errorlevel 1 set "INSTALL=1"
)
if defined INSTALL (
  echo.
  echo --- Installing dependencies [npm ci]
  call npm ci
  if errorlevel 1 goto :fail
)

rem -- Checks --
if defined SKIP_TESTS (
  echo.
  echo --- Skipping the type-check and unit tests [--skip-tests]
) else (
  echo.
  echo --- Type-check
  call npm run typecheck
  if errorlevel 1 goto :fail
  echo.
  echo --- Unit tests
  call npm test
  if errorlevel 1 goto :fail
)

if defined QUICK (
  echo.
  echo --- Building the Prowl network daemon and staging it [npm run prowl:stage]
  call npm run prowl:deps
  if errorlevel 1 goto :fail
  call npm run prowl:stage
  if errorlevel 1 goto :fail
  echo.
  echo --- Building the browser bridge host [npm run bridge:build]
  call npm run bridge:build
  if errorlevel 1 goto :fail
  echo.
  echo --- Compiling [electron-vite build]
  call npx electron-vite build
  if errorlevel 1 goto :fail
  echo.
  echo Done. The compiled app is in out\. Run it with: npm start
  exit /b 0
)

rem -- Installer: prepares the search and embedding bundles, builds the Prowl
rem -- daemon and its policy [prowl:stage inside dist] and the browser bridge
rem -- host [bridge:build inside dist], compiles, packages --
echo.
echo --- Packaging [npm run dist]
call npm run dist
if errorlevel 1 goto :fail

echo.
echo Done.
for %%f in ("dist\Roar-Setup-*.exe") do echo   Installer:    %%~ff
if exist "dist\win-unpacked\Roar.exe" echo   Unpacked app: %~dp0dist\win-unpacked\Roar.exe
exit /b 0

:fail
echo.
echo Build FAILED (exit code %errorlevel%). See the output above.
exit /b 1

:usage
echo Usage: build.cmd [--skip-tests] [--quick]
echo.
echo   (no options)    type-check, unit tests, then build the Windows installer in dist\
echo   --skip-tests    build the installer without the type-check and unit tests
echo   --quick         compile only, into out\ (run with "npm start"); no installer
echo.
echo The Prowl network daemon and the browser bridge host build from source and
echo are bundled in every mode.
exit /b 0

:usage_error
echo Usage: build.cmd [--skip-tests] [--quick]
exit /b 2
