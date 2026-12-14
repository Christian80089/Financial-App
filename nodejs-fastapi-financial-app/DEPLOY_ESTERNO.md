# Deploy su hosting esterno — financial-app

L'app è già portabile **senza modifiche al codice**: FastAPI serve anche i
statici React (`backend/static`), il backend dati è switchabile via env e
l'autenticazione a Databricks usa la catena di credenziali del SDK
(`WorkspaceClient()` in `backend/datasource.py` legge automaticamente le
variabili `DATABRICKS_*`). Due modalità di deploy.

## Modalità A — Container collegato a Databricks (consigliata)

L'app gira su qualsiasi host Docker/Kubernetes e interroga in tempo reale il
SQL warehouse via statement execution API.

### 1. Variabili d'ambiente

| Variabile | Valore | Note |
| --- | --- | --- |
| `DATA_BACKEND` | `databricks` | Il Dockerfile default è `local`: impostare esplicitamente |
| `DATABRICKS_HOST` | `https://dbc-28d9b156-25fa.cloud.databricks.com` | L'URL con cui accedi a Databricks (non quello di databricksapps.com) |
| `DATABRICKS_CLIENT_ID` | `2ed809ab-d78f-4f86-9765-c0e0577d3f28` | Service principal dell'app `app-4ldekw financial-app` (M2M) |
| `DATABRICKS_CLIENT_SECRET` | `<secret OAuth M2M>` | Vedi punto 2 — mai nel repo, solo env/secret manager |
| `BOLLETTE_WAREHOUSE_ID` | `016183e324fb1289` | Serverless Starter Warehouse (evita la list-warehouse all'avvio) |
| `BOLLETTE_CATALOG` | `workspace` | Catalog del cliente (default) |
| `APP_USERNAME` / `APP_PASSWORD` | credenziali a scelta | **Obbligatorie fuori da Databricks Apps**: senza il login OAuth della piattaforma l'app sarebbe pubblica (Basic auth su tutte le rotte, statici inclusi) |

Alternativa al M2M: `DATABRICKS_TOKEN` (PAT) — funziona ma è legato a un utente;
il service principal è preferibile.

### 2. Secret OAuth M2M del service principal (una tantum)

Il service principal `app-4ldekw financial-app` ha già i permessi necessari
(`SELECT` + `USE CATALOG/SCHEMA` sul catalog `workspace`, uso del warehouse,
lettura del volume `config/clienti`). Serve solo un **secret OAuth**:

* Console: Admin → Identity → service principal `app-4ldekw financial-app` →
  sezione OAuth/secrets → *Generate secret*.
* Oppure REST (sul workspace host):

  ```sh
  curl -X POST "https://<host-del-workspace>/api/2.0/accounts/servicePrincipals/70374287431780/credentials/secrets" \
    -H "Authorization: Bearer <token-personale>" \
    -d '{"lifetime": "63072000s"}'
  ```

  La risposta contiene il valore `secret` **una sola volta**: copiarlo subito
  nell'env dell'host e non condividerlo (resta visibile in questa chat/documento
  se incollato — usare il secret manager dell'host).

* **Rotazione**: `DELETE .../credentials/secrets/<secret-id>` e ricreare.
  Nota: esiste già un secret attivo usato dalla piattaforma Databricks Apps —
  crearne uno dedicato all'hosting esterno, non riutilizzare/revocare quello.

### 3. Build e run

```sh
docker build -t financial-app .
docker run -d -p 8000:8000 \
  -e DATA_BACKEND=databricks \
  -e DATABRICKS_HOST=https://<host-del-workspace> \
  -e DATABRICKS_CLIENT_ID=2ed809ab-d78f-4f86-9765-c0e0577d3f28 \
  -e DATABRICKS_CLIENT_SECRET=<secret> \
  -e BOLLETTE_WAREHOUSE_ID=016183e324fb1289 \
  -e BOLLETTE_CATALOG=workspace \
  -e APP_USERNAME=admin -e APP_PASSWORD=<password> \
  financial-app
```

Il build compila il frontend con `tsc --noEmit && vite build` (come su
Databricks Apps). Requisiti di rete: egress HTTPS 443 verso `DATABRICKS_HOST`.

### 4. Verifica

```sh
curl -u admin:<password> http://<host>:8000/api/health   # {"status": "healthy"}
curl -u admin:<password> http://<host>:8000/api/fonti      # elenco fonti dal config cliente
```

## Modalità B — Container completamente offline (senza Databricks)

Backend dati DuckDB su export parquet (nessuna credenziale, dati statici):

```sh
python scripts/export_to_local.py        # genera data/*.parquet
docker run -d -p 8000:8000 \
  -e APP_USERNAME=admin -e APP_PASSWORD=<password> \
  -v $(pwd)/data:/app/data financial-app
```

Utile per demo/offline; ricalcolare gli export dopo ogni run ETL.

## Note di sicurezza

* `APP_USERNAME`/`APP_PASSWORD` sono l'unica protezione fuori da Databricks
  Apps: scegliere una password forte e servire solo via HTTPS (reverse proxy
  o terminazione TLS dell'host).
* Il secret M2M ha perimetro minimo (solo lettura su catalog `workspace`);
  eventualmente restringere ulteriormente a `SELECT` sullo schema `cur`.
* Codici d'errore tipici: `401` dal token Databricks → secret scaduto/revocato;
  `PERMISSION_DENIED` → grant mancanti sul catalog/warehouse.
