@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-dataclinic.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo DataClinic desktop launcher exited with code %EXIT_CODE%.
  pause
)
endlocal & exit /b %EXIT_CODE%
