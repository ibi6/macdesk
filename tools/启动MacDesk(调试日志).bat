@echo off
chcp 65001 >nul
cd /d "%~dp0.."
if exist "node_modules\electron\dist\electron.exe" (
  "node_modules\electron\dist\electron.exe" "." --settings
) else (
  echo 未找到 Electron，正在尝试 npm start...
  npm start
)
pause
