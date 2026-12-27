@echo off
chcp 65001 >nul
title Explorador del radar
cd /d "%~dp0"
set PY=
where py >nul 2>nul && set PY=py -3
if not defined PY (where python >nul 2>nul && set PY=python)
if not defined PY (
  echo Falta Python. Instálalo desde https://www.python.org/downloads/
  echo y marca la casilla "Add python.exe to PATH". Luego abre este archivo otra vez.
  pause
  exit /b 1
)
if not exist entorno\listo.txt (
  echo Preparando el explorador. Solo pasa la primera vez y tarda unos minutos...
  %PY% -m venv entorno || goto fallo
  entorno\Scripts\python -m pip install --disable-pip-version-check -r requirements.txt || goto fallo
  echo ok> entorno\listo.txt
)
entorno\Scripts\python explorador.py %*
pause
exit /b 0
:fallo
echo.
echo No se pudo preparar el explorador. Revisa tu internet y que Python esté
echo instalado desde https://www.python.org/downloads/ y vuelve a intentarlo.
pause
exit /b 1
