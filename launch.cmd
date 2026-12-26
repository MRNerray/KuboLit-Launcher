@echo off
rem Запуск Kubolit без окна консоли
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
