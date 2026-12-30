# Immagine Docker autonoma: l'app gira su qualsiasi host con Docker/Kubernetes
# senza dipendenze da Databricks.
#
# Build:   docker build -t financial-app .
# Run:     docker run -p 8000:8000 \
#            -e APP_USERNAME=admin -e APP_PASSWORD=segreta \
#            -v $(pwd)/data:/app/data financial-app
#
# Il backend dati di default nel container è `local` (DuckDB sui parquet in
# /app/data, montati come volume).
# Per usare Databricks da remoto (OAuth M2M del service principal, vedi
# DEPLOY_ESTERNO.md):
#   -e DATA_BACKEND=databricks \
#     -e DATABRICKS_HOST=https://<workspace-host> \
#     -e DATABRICKS_CLIENT_ID=<sp-id> -e DATABRICKS_CLIENT_SECRET=<secret> \
#     -e BOLLETTE_WAREHOUSE_ID=<warehouse-id> -e BOLLETTE_CATALOG=workspace \
#     -e APP_USERNAME=admin -e APP_PASSWORD=segreta   # Basic auth: obbligatoria fuori da Databricks Apps

# --- Stage 1: build del frontend React ---
FROM node:20-slim AS frontend
WORKDIR /app
COPY package*.json tsconfig.json ./
COPY frontend/ ./frontend/
# gen-icons.mjs genera le icone PWA in frontend/public/icons/ durante la
# build (npm run build:frontend lo esegue; la cartella è gitignored e va
# creata qui, non esiste nel clone).
COPY scripts/gen-icons.mjs ./scripts/gen-icons.mjs
# Con il package-lock.json committato dalla CI l'installazione è esatta e
# riproducibile (npm ci); fallback a npm install solo se il lockfile manca
# ancora (primissime build dopo il clone).
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi && npm run build

# --- Stage 2: runtime Python ---
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt constraints.txt requirements-local.txt ./
RUN pip install --no-cache-dir -r requirements-local.txt
# Utente non privilegiato: il processo non gira mai come root.
RUN useradd --system --uid 10001 --no-create-home appuser
COPY --chown=appuser:appuser backend/ ./backend/
COPY --from=frontend --chown=appuser:appuser /app/backend/static ./backend/static
# Deploy senza stato: con DATA_BACKEND=databricks + REDIS_URL il container non
# ha alcuno stato su disco (dati sul warehouse, sessioni/rate-limit/run ETL
# su Redis) e le repliche sono intercambiabili. /app/data serve SOLO al
# backend local (DuckDB read-only sugli export parquet, montati come volume).
RUN mkdir -p /app/data && chown appuser:appuser /app/data
ENV DATA_BACKEND=local DATA_DIR=/app/data \
    PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER appuser
EXPOSE 8000
# Liveness probe del container: solo /healthz (il processo risponde), così un
# warehouse o un Redis giù NON fanno riavviare il container. La readiness
# (GET /readyz: datasource verificato) è per il load balancer/orchestratore:
# Docker non distingue liveness/readiness come Kubernetes.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3).status == 200 else 1)"]
CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
