"""Routers FastAPI di financial-app, estratti da main.py un dominio per volta.

Ogni modulo definisce ``router`` (APIRouter) e viene registrato in main.py
con ``app.include_router`` PRIMA del mount statico e della rotta SPA
catch-all, così i path dell'API restano prioritari nella risoluzione.

Importato in entrambe le modalità di lancio di main.py (pacchetto
``backend.*`` con ``uvicorn backend.main:app`` o modulo top-level con
``cd backend && uvicorn main:app``): i moduli interni usano il try/except
sugli import relativo/assoluto come main.py.
"""
