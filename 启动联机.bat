@echo off
chcp 65001 >nul
title Online Game

echo ========================================
echo   Starting game + online server
echo ========================================
echo.
echo   Front:  http://localhost:5173
echo   Online: ws://localhost:8081   (built in)
echo.
echo   Open in TWO different browsers
echo   (Chrome + Edge, NOT two tabs)
echo ========================================
echo.

cd /d %~dp0
npm run dev

pause
