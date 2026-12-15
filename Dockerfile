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
COPY package.json tsconfig.json ./
COPY frontend/ ./frontend/
RUN npm install && npm run build

# --- Stage 2: runtime Python ---
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt constraints.txt requirements-local.txt ./
RUN pip install --no-cache-dir -r requirements-local.txt
COPY backend/ ./backend/
COPY --from=frontend /app/backend/static ./backend/static
ENV DATA_BACKEND=local DATA_DIR=/app/data
EXPOSE 8000
CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
