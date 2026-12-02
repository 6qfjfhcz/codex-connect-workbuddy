@echo off
cd /d "C:\Users\lenovo\Doubao\chats\2026-12-01\new-chat\codex-connect-workbuddy"
:loop
"C:\Program Files\nodejs\node.exe" "src\server.mjs" >> "%LOCALAPPDATA%\ccb\bridge.log" 2>&1
ping -n 4 127.0.0.1 >nul
goto loop
