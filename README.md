# Dashboard Finanze (financial-app)

App full-stack **React (TypeScript + Vite) + FastAPI** che visualizza bollette luce/gas/acqua/TARI, spese condominio, costi ACI, buste paga, estratti conto e una overview entrate/uscite. I PDF arrivano da cartelle **Google Drive** del cliente (o da upload diretto dall'app) e diventano dati query-ready tramite un pipeline ETL di 3 notebook Databricks. Progettata per girare sia su **Databricks Apps** sia su **qualsiasi altro hosting** (Docker, Kubernetes, VPS, PaaS).

## Funzionalità

- **Pagine dashboard**: Overview (entrate/uscite, aggregazione per documento o voce), Bollette (luce, gas, acqua, TARI, condominio, ACI con filtro per targa), Stipendio, Estratti Conto (header + movimenti paginati, filtro IBAN/conto). Filtri per fornitore/gruppo, anno e periodo; drill-down documento → voci; link al PDF originale su Google Drive.
- **Pannello ⚙️ Elaborazione** (pulsante in fondo alla sidebar, non più un pulsante Aggiorna per pagina):
  - **1 · Carica nuovi PDF**: upload diretto dall'app (input file multiplo, scelta della fonte). I file finiscono nell'inbox di staging e vengono elaborati dal notebook 01 insieme a quelli di Google Drive. Un PDF il cui contenuto è già in tabella (stesso `content_hash`) viene rifiutato (409): ricaricare un documento non crea duplicati.
  - **2 · Elabora (job ETL)**: selezione delle fonti da processare (Luce/Gas/Acqua/TARI/Condominio/ACI/Stipendio/Estratti Conto) e lancio del job **Framework ETL finanze**, che esegue in sequenza i notebook 01 → 02 → 03.
  - **Barra di avanzamento**: polling dello stato del run con le 3 fasi (01 Estrazione, 02 Trasformazione, 03 View), percentuale e stato di ogni fase; al termine, il pulsante «Ricarica i dati» ricarica la pagina forzando il refresh delle cache backend (TTL 5 min).
- **Robustezza**: navigazione derivata dal config del cliente con fallback + banner giallo se il config non è raggiungibile; errori 500 generici con error id correlabile ai log; health check «deep» (config + warehouse); fail-closed su config illeggibile (503, nessun tipo mostrato).

## Architettura

```
Google Drive (cartelle del cliente)      Upload dall'app (inbox di staging)
        |                                        POST /api/upload/{fonte}
        v                                                |
   +------------------------------------------------------------+
   | NB01 01_Estrazione_Raw: PDF -> tabelle raw (AI/parser)     |
   | NB02 02_Trasformazione_Cur: raw -> cur header/dettaglio     | <- Job "Framework ETL finanze"
   | NB03 03_Views_Overview: view overview per l'app             |    (parametri: catalog, fonti, full_rewrite)
   +------------------------------------------------------------+
        v  Unity Catalog (workspace.raw.* / workspace.cur.*)
React Frontend (TypeScript + Vite) -> build statica in backend/static
    |  fetch relativi /api/... (nessun URL hardcoded: portabile)
FastAPI Backend (backend/main.py)
    |  backend/datasource.py (livello dati switchabile via env)
Databricks (SQL warehouse + Unity Catalog)   oppure   DuckDB su parquet locali (data/)
```

Il backend dati è selezionato dalla variabile `DATA_BACKEND` (default **diverso per target di deploy**):

- `databricks` (default in piattaforma: Databricks Apps e avvio locale senza env) — statement execution su SQL warehouse. Dentro Databricks Apps usa l'auth dell'app; da host esterno servono `DATABRICKS_HOST` + `DATABRICKS_TOKEN` (PAT con accesso alle tabelle) e `BOLLETTE_WAREHOUSE_ID`.
- `local` (default nell'immagine Docker: il `Dockerfile` la imposta, container autonomo) — DuckDB sugli export parquet in `DATA_DIR` (default `./data`). Nessuna dipendenza da Databricks a runtime. Nota: in modalità `local` gli endpoint ETL (`/api/upload`, `/api/etl/runs`, `/api/etl/runs/{run_id}`) non sono disponibili (richiedono il backend Databricks).

> Per usare il container con backend `databricks`, imposta esplicitamente `-e DATA_BACKEND=databricks` e le variabili della Modalità B.

## Pipeline ETL (Framework)

I tre notebook vivono nella folder `/Workspace/Users/<utente>/Framework/` e sono orchestrati dal job **«Framework ETL finanze»** (job id configurabile via `ETL_JOB_ID`, default `854037408981558`). Ogni task riceve i parametri del job tramite riferimenti dinamici `{{job.parameters.<nome>}}`.

- **Parametri del job**: `catalog` (default `workspace`), `fonti` (default `luce,gas,acqua,tari,condominio,aci,stipendio,estratti_conto`), `full_rewrite` (default `no`). Dal frontend si lanciano solo le fonti selezionate.
- **NB01 · 01_Estrazione_Raw** (widget `CATALOG`, `FONTI` multiselect, `REPROCESS`) — legge i PDF delle fonti selezionate da due tipi di source, per fornitore, come definite nel config:
  - cartelle **Google Drive** tramite connessione Unity Catalog del cliente (read-only);
  - **volumi UC** — usati dall'**inbox di staging** `/Volumes/<catalog>/staging/uploads/<fonte>/`, dove arrivano i PDF caricati dall'app. I file in inbox il cui `content_hash` (sha256 del PDF) è già in tabella vengono saltati: un upload duplicato non crea righe.
  Ogni tabella raw (`workspace.raw.<raw_table>`) ha la colonna `content_hash` (aggiunta/backfill idempotenti a ogni run) e a fine run segnala i duplicati (stesso hash, file_path diverso). I documenti non riconosciuti (nessun fornitore rilevato dal testo) NON vengono caricati.
- **NB02 · 02_Trasformazione_Cur** (widget `CATALOG`, `FONTI`, `FULL_REWRITE`) — per ogni documento nuovo o cambiato: estrazione/normalizzazione di header + voci e MERGE nelle tabelle `workspace.cur.<cur_table>_header/_dettaglio`. Prima del MERGE elimina le voci di dettaglio dei documenti in elaborazione, così una fonte con voci ridotte non lascia righe orfane. `FULL_REWRITE=yes` ricarica da zero le fonti selezionate.
- **NB03 · 03_Views_Overview** (widget `CATALOG`) — ricrea la view dell'overview leggendo dal config **solo le fonti attive** e i **nomi reali delle tabelle cur** (nessun nome cablato); fail-closed se il config non è leggibile.

**Permessi del service principal dell'app** (`app-4ldekw financial-app`): `SELECT` a livello catalog `workspace` (letture), `USE SCHEMA` su `workspace.staging` + `WRITE VOLUME` su `workspace.staging.uploads` (upload PDF), `CAN_MANAGE_RUN` sul job ETL (lancio dal frontend).

### Config del cliente

Tutto è guidato dal JSON `/Volumes/<catalog>/config/clienti/<catalog>.json` (volume UC `config`): fonti attive del cliente, fornitori per fonte con le loro `sources` (drive/volume + connessione), nomi delle tabelle `raw_table`/`cur_table`, vista overview e metadati UI (icone, label di navigazione). Se il config non è leggibile: `/api/bollette` risponde 503 (fail-closed), il frontend mostra un banner giallo e usa la navigazione di default, NB03 si blocca.

## Migrazione su un hosting diverso da Databricks

### Modalità A — dati locali (zero dipendenze da Databricks)

1. Esporta i dati una tantum (o quando vuoi aggiornarli):
   ```bash
   pip install -r requirements-local.txt
   python scripts/export_to_local.py          # crea data/*.parquet
   ```
   (dentro Databricks usa l'auth di sessione; da fuori imposta `DATABRICKS_HOST` e `DATABRICKS_TOKEN`)
2. Build del frontend e avvio:
   ```bash
   npm install && npm run build
   DATA_BACKEND=local uvicorn backend.main:app --host 0.0.0.0 --port 8000
   ```
3. Proteggi l'app (fuori da Databricks non c'è auth piattaforma):
   ```bash
   APP_USERNAME=admin APP_PASSWORD=segreta DATA_BACKEND=local uvicorn backend.main:app ...
   ```
   → HTTP Basic su tutta l'app (se le variabili non sono impostate, nessuna auth aggiuntiva: su Databricks Apps continua a funzionare come prima).

### Modalità B — Databricks come backend dati remoto

```bash
DATA_BACKEND=databricks \
DATABRICKS_HOST=https://<workspace-url> \
DATABRICKS_TOKEN=<PAT con accesso alle tabelle workspace.cur.*> \
BOLLETTE_WAREHOUSE_ID=<warehouse-id> \
uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

### Docker (qualsiasi host con Docker/K8s)

```bash
docker build -t financial-app .
docker run -p 8000:8000 \
  -e APP_USERNAME=admin -e APP_PASSWORD=segreta \
  -v $(pwd)/data:/app/data financial-app
```

L'immagine usa già `DATA_BACKEND=local` e legge i parquet dal volume `/app/data`.

### Requisiti dell'host di destinazione

- **Runtime**: Python 3.11+ (FastAPI/uvicorn/duckdb) — oppure solo Docker (nessun requisito locale)
- **Build**: Node.js 20+ (solo per compilare il frontend; non serve a runtime se usi l'immagine Docker)
- **Risorse**: ~100–200 MB RAM, CPU minima, porta HTTP 8000 (o quella dell'host)
- **Storage**: una cartella/volume per `data/*.parquet` (pochi MB) se usi la modalità locale
- **HTTPS**: da fornire con l'hosting (reverse proxy, LoadBalancer, ecc. — su Databricks Apps era incluso)
- **Nessun database gestito** richiesto: DuckDB è embedded
- **Variabili d'ambiente**: vedi tabella sotto

| Variabile | Default | Note |
| --- | --- | --- |
| `DATA_BACKEND` | `databricks` | `local` (DuckDB) o `databricks` |
| `DATA_DIR` | `./data` | Solo modalità `local` |
| `BOLLETTE_CATALOG` | `workspace` | Catalog Unity Catalog delle tabelle |
| `BOLLETTE_WAREHOUSE_ID` | primo disponibile | Solo backend `databricks` |
| `DATABRICKS_HOST` / `DATABRICKS_TOKEN` | — | Solo backend `databricks` da host esterno |
| `APP_USERNAME` / `APP_PASSWORD` | non impostate | Abilitano HTTP Basic (consigliate fuori Databricks) |
| `ETL_JOB_ID` | `854037408981558` | Job Lakeflow «Framework ETL finanze» lanciato da `/api/etl/runs` (solo backend `databricks`) |

## Sviluppo locale

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements-local.txt   # locale  |  pip install -r requirements.txt  # con Databricks
uvicorn backend.main:app --reload --host 0.0.0.0 --port 8000
```

In un altro terminale (frontend con proxy /api → localhost:8000):

```bash
npm install
npm run dev    # http://localhost:5173
```

## Deploy su Databricks Apps

`app.yaml` (comando `uvicorn backend.main:app`) + `manifest.yaml`. Deploy SNAPSHOT dalla cartella dell'app:

```bash
databricks apps deploy financial-app --mode SNAPSHOT
```

La build (npm install + tsc + vite build del frontend) è eseguita dalla piattaforma durante il deploy: non serve npm in locale. Se il comando CLI viene bloccato dal guardrail (il path del sorgente contiene `databricks_apps`), si può lanciare il deploy via REST:

```
POST /api/2.0/apps/financial-app/deployments
{"source_code_path": "/Workspace/.../nodejs-fastapi-financial-app"}
```

Dopo il deploy, verificare `/api/health` (deep: config + warehouse). Il backend dati di default resta `databricks`.

## API

Tutti gli errori 500 restituiscono un dettaglio generico `errore interno (id <err>)` con dettagli tecnici solo nei log, correlabili tramite l'id.

- `GET /api/health` — health check deep: carica il config e lancia `SELECT 1` sul warehouse; risposta `{status: healthy|degraded, checks: {config, dati}}`, cachata 60 s.
- `GET /api/fonti` — fonti attive + metadati UI (navigazione sidebar) dal config del cliente. Se fallisce, il frontend usa la navigazione di default mostrando un banner di avviso.
- `GET /api/bollette?tipo=luce|gas|acqua|tari|condominio|aci|stipendio|estratti_conto` — header + voci di dettaglio; `tipo` validato sul config (invalido → 400; config illeggibile → 503 fail-closed). `refresh=true` salta la cache (TTL 5 min).
- `GET /api/overview` — righe overview entrate/uscite (livelli documento/voce; default `documento` per evitare doppio conteggio).
- `POST /api/upload/{fonte}?filename=<nome.pdf>` — **body = PDF raw** (non multipart). Scrive nell'inbox `/Volumes/<catalog>/staging/uploads/<fonte>/<nome>` che NB01 legge al prossimo run. Validazioni: fonte attiva (400), solo `.pdf` (400), file non vuoto (400), max 20 MB (413), contenuto già in tabella per `content_hash` (409, nessun duplicato caricato). Risposta `{ok, fonte, file_name, size_bytes, inbox_path}`. Solo con `DATA_BACKEND=databricks`.
- `POST /api/etl/runs` — body JSON `{"fonti": ["luce", "gas", ...]}`: lancia il job ETL (run-now) con i parametri `catalog` e `fonti`. Fonti non attive o lista vuota → 400. Risposta `{run_id}`.
- `GET /api/etl/runs/{run_id}` — stato del run per la barra di avanzamento: `{run_id, state, running, progress (0-100), tasks: [{task_key, label, state}]}`; fasi 01 Estrazione, 02 Trasformazione, 03 View con stati `PENDING/RUNNING/SUCCESS/FAILED/UPSTREAM_FAILED/...`.
- `GET /docs` — documentazione interattiva FastAPI.
