# Dashboard Finanze (financial-app)

App full-stack **React (TypeScript + Vite) + FastAPI** che visualizza bollette luce/gas/acqua/TARI, spese condominio, costi ACI, buste paga, estratti conto e una overview entrate/uscite. I PDF arrivano dalle cartelle **Google Drive** del cliente e diventano dati query-ready tramite un pipeline ETL di 3 notebook Databricks. Progettata per girare sia su **Databricks Apps** sia su **qualsiasi altro hosting** (Docker, Kubernetes, VPS, PaaS).

## Funzionalità

- **Pagine dashboard**: Overview (entrate/uscite, aggregazione per documento o voce), Bollette (luce, gas, acqua, TARI, condominio, ACI con filtro per targa), Stipendio, Estratti Conto (header + movimenti paginati, filtro IBAN/conto). Filtri per fornitore/gruppo, anno e periodo; drill-down documento → voci; link al PDF originale su Google Drive.
- **Pannello ⚙️ Elaborazione** (pulsante in fondo alla sidebar, non più un pulsante Aggiorna per pagina):
  - **Elabora (job ETL)**: selezione delle fonti da processare (Luce/Gas/Acqua/TARI/Condominio/ACI/Stipendio/Estratti Conto) e lancio del job **Framework ETL finanze**, che esegue in sequenza i notebook 01 → 02 → 03.
  - **Barra di avanzamento**: polling dello stato del run con le 3 fasi (01 Estrazione, 02 Trasformazione, 03 View), percentuale e stato di ogni fase; al termine, il pulsante «Ricarica i dati» ricarica la pagina forzando il refresh delle cache backend (TTL 5 min).
- **Robustezza**: navigazione derivata dal config del cliente con fallback + banner giallo se il config non è raggiungibile; errori 500 generici con error id correlabile ai log; health check «deep» (config + warehouse); fail-closed su config illeggibile (503, nessun tipo mostrato).

## Architettura

```
Google Drive (cartelle del cliente)
        |
        v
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
- `local` (default nell'immagine Docker: il `Dockerfile` la imposta, container autonomo) — DuckDB sugli export parquet in `DATA_DIR` (default `./data`). Nessuna dipendenza da Databricks a runtime. Nota: in modalità `local` gli endpoint ETL (`/api/etl/runs`, `/api/etl/runs/{run_id}`) non sono disponibili (richiedono il backend Databricks).

> Per usare il container con backend `databricks`, imposta esplicitamente `-e DATA_BACKEND=databricks` e le variabili della Modalità B.

## Pipeline ETL (Framework)

I tre notebook vivono nella folder `/Workspace/Users/<utente>/Framework/` e sono orchestrati dal job **«Framework ETL finanze»** (job id configurabile via `ETL_JOB_ID`, default `854037408981558`). Ogni task riceve i parametri del job tramite riferimenti dinamici `{{job.parameters.<nome>}}`.

- **Parametri del job**: `catalog` (default `workspace`), `fonti` (default `luce,gas,acqua,tari,condominio,aci,stipendio,estratti_conto`), `full_rewrite` (default `no`). Dal frontend si lanciano solo le fonti selezionate.
- **NB01 · 01_Estrazione_Raw** (widget `CATALOG`, `FONTI` multiselect, `REPROCESS`) — legge i PDF delle fonti selezionate solo dalle cartelle **Google Drive** del cliente, tramite la connessione Unity Catalog dedicata (read-only), per fornitore come definita nel config.
  Ogni tabella raw (`workspace.raw.<raw_table>`) ha la colonna `content_hash` (aggiunta/backfill idempotenti a ogni run) e a fine run segnala i duplicati (stesso hash, file_path diverso). I documenti non riconosciuti (nessun fornitore rilevato dal testo) NON vengono caricati.
- **NB02 · 02_Trasformazione_Cur** (widget `CATALOG`, `FONTI`, `FULL_REWRITE`) — per ogni documento nuovo o cambiato: estrazione/normalizzazione di header + voci e MERGE nelle tabelle `workspace.cur.<cur_table>_header/_dettaglio`. Prima del MERGE elimina le voci di dettaglio dei documenti in elaborazione, così una fonte con voci ridotte non lascia righe orfane. `FULL_REWRITE=yes` ricarica da zero le fonti selezionate.
- **NB03 · 03_Views_Overview** (widget `CATALOG`) — ricrea la view dell'overview leggendo dal config **solo le fonti attive** e i **nomi reali delle tabelle cur** (nessun nome cablato); fail-closed se il config non è leggibile.

**Permessi del service principal dell'app** (`app-4ldekw financial-app`): `SELECT` a livello catalog `workspace` (letture) e `CAN_MANAGE_RUN` sul job ETL (lancio dal frontend).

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
- `GET /healthz` — **liveness probe** (orchestrazione Docker/K8s/LB): sempre 200 se il processo risponde, nessuna dipendenza esterna, esente autenticazione.
- `GET /readyz` — **readiness probe**: `SELECT 1` sul datasource (esito in cache 30 s), 503 finché non risponde; esente autenticazione. Un container unhealthy NON va riavviato per un warehouse giù: si toglie solo dalla rotazione.
- `GET /api/fonti` — fonti attive + metadati UI (navigazione sidebar) dal config del cliente. Se fallisce, il frontend usa la navigazione di default mostrando un banner di avviso.
- `GET /api/bollette?tipo=luce|gas|acqua|tari|condominio|aci|stipendio|estratti_conto` — header + voci di dettaglio; `tipo` validato sul config (invalido → 400; config illeggibile → 503 fail-closed). `refresh=true` salta la cache (TTL 5 min).
- `GET /api/overview` — righe overview entrate/uscite (livelli documento/voce; default `documento` per evitare doppio conteggio).
- `POST /api/etl/runs` — body JSON `{"fonti": ["luce", "gas", ...]}`: lancia il job ETL (run-now) con i parametri `catalog` e `fonti`. Fonti non attive o lista vuota → 400. Risposta `{run_id}`.
- `GET /api/etl/runs/{run_id}` — stato del run per la barra di avanzamento: `{run_id, state, running, progress (0-100), tasks: [{task_key, label, state}]}`; fasi 01 Estrazione, 02 Trasformazione, 03 View con stati `PENDING/RUNNING/SUCCESS/FAILED/UPSTREAM_FAILED/...`.
- `GET /docs` — documentazione interattiva FastAPI.

## Testing e CI

**Backend (pytest, `tests/`)** — unit e integration leggeri, nessun DB esterno (datasource mockato, Redis in fallback):

```bash
pip install -r requirements-local.txt -r requirements-dev.txt
pytest -v          # 30 test: cache LRU, PBKDF2, sessioni HMAC, retry/timeout
                   # datasource, traduzione DuckDB, probe, shape errori 422/503
```

**Frontend (logica pura)** — `npm run test:kpi` (`scripts/test_kpi.mjs`, 34 criteri di accettazione: n.d. invece di 0 €, fallback mese, doppioni, scadenze, budget).

**CI (GitHub Actions, `.github/workflows/ci.yml`)** — a ogni push/PR su `master`:

1. **backend**: `ruff check` (config in `ruff.toml`) + `pytest`;
2. **frontend**: test KPI + `tsc --noEmit && vite build` + ESLint (**errori bloccanti**, incluse le regressioni `react-hooks/rules-of-hooks`; i warning hanno un budget *ratchet* in `.github/eslint-warnings-baseline` che può solo scendere) + generazione e **commit automatico** di `package-lock.json`;
3. **docker**: build dell'immagine (frontend compilato dentro, runtime non-root con HEALTHCHECK).

**`package-lock.json`**: npm non è eseguibile sul compute Databricks dove si sviluppa (binario incompatibile), quindi è la CI a generarlo e a **committarlo automaticamente** su `master` a ogni push in cui manca o è cambiato. Dalla run successiva l'installazione avviene con `npm ci` (workflow e Dockerfile): build riproducibili e `npm audit` affidabile. I warning ESLint non bloccano la build ma non possono accumularsi: se superano la baseline la run va in rosso, se calano la baseline viene abbassata (e ricommettata) automaticamente.

**Docker**: `docker-compose.yml` aggiunge Redis (tetto `maxmemory`) e resource limits CPU/memoria; con `DATA_BACKEND=databricks` + `REDIS_URL` il deploy è senza stato e le repliche scalano (`--scale app=3`). Dettagli in `DEPLOY_ESTERNO.md` §5.

### Roadmap testing (gap residui)

- [ ] Test E2E browser (Playwright) su app deployata: login, dashboard, filtri, export.
- [ ] Test di integrazione database (SQL warehouse di test o DuckDB con parquet fixture).
- [ ] Migrazioni/versioning schema config (clienti, abbonamenti, piani): oggi le colonne si aggiungono a mano.
- [ ] Ambiente staging separato + deploy automatico da CI.
- [ ] Test di sicurezza automatizzati (audit di secret, penetration test di base; lo scan dipendenze è ora fattibile con `npm audit` sul lockfile committato dalla CI).
- [ ] Frontend unit test (Vitest) dopo lo split di `App.tsx` in moduli.
