@echo off
title Spideyy WhatsApp Agent
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\spideyy\whatsapp agent\start-whatsapp-agent.ps1"
echo.
echo Startup check finished. The services stay in the background.
echo Dashboard: http://127.0.0.1:8790
echo.
pause
