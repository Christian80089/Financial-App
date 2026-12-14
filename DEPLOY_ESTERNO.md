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
| `BOLLETTE_CONFIG_SCHEMA` | `workspace.config` | Schema con le tabelle multi-cliente (clienti, clienti_utenti, abbonamenti, fonti_cliente): è da qui che `_ctx_cliente` risolve il `uc_catalog` del cliente e i nomi delle tabelle cur a ogni richiesta |
| `BOLLETTE_STAGING_SCHEMA` | `workspace.staging` | Schema di staging: revisioni_documenti, pagamenti_documenti, volume uploads |
| `APP_USER_AUTH` | `table` | Login per-utente: credenziali verificate su `workspace.config.clienti_utenti.password_hash` (hash PBKDF2). L'identità autenticata decide il cliente: ogni utente vede solo i dati del proprio cliente. Da usare SENZA o accanto a `APP_USERNAME`/`APP_PASSWORD` (account ops) |
| `APP_USERNAME` / `APP_PASSWORD` | credenziali a scelta | Account ops condiviso (Basic auth su tutte le rotte, statici inclusi). Fuori da Databricks Apps serve almeno questo OPPURE `APP_USER_AUTH=table` con password impostate: altrimenti l'app è pubblica. Con più clienti attivi l'account ops riceve 403 (identità anonima) |

Alternativa al M2M: `DATABRICKS_TOKEN` (PAT) — funziona ma è legato a un utente;
il service principal è preferibile.

### 1b. Login per-utente (ogni utente vede solo il proprio cliente)

Con `APP_USER_AUTH=table` il login non è più un account condiviso: ogni
utente ha le sue credenziali in `workspace.config.clienti_utenti.password_hash`
(hash PBKDF2, nessuna password in chiaro). L'identità autenticata è quella che
l'app risolve in cliente (`uc_catalog` + tabelle cur) tramite le tabelle di
config (`clienti`, `clienti_utenti`, `abbonamenti`, `fonti_cliente`): ogni
utente vede solo i dati del proprio cliente. In questa modalità gli header
`X-Forwarded-*` inviati dal client sono ignorati (fuori dalla piattaforma sono
spoofabili). Su Databricks Apps nulla cambia (OAuth della piattaforma).

Impostare le password (per ogni nuovo utente e a ogni rotazione):

```sh
python scripts/set_utente_password.py <identita>     # prompt interattivo
UTENTE_PASSWORD='...' python scripts/set_utente_password.py <identita>
```

Per accedere un utente serve: riga in `clienti_utenti` (identità → cliente),
cliente attivo, abbonamento attivo e password impostata. Revoca dell'accesso
esterno: `password_hash = NULL` (vale nell'app entro 5 minuti, cache identità
/login).

**Pagina di login** (14/12/2026): al posto del popup Basic c'è una pagina web
servita dall'app. Navigazione senza sessione → redirect a `/login`; `POST
/api/login` verifica le credenziali e emette un cookie di sessione firmato
(HMAC, HttpOnly, SameSite=Lax, TTL 7 giorni, `Secure` su HTTPS). Il token è
vincolato all'hash della password: ruotare o revocare una password invalida
anche le sessioni già emesse. Le chiamate API senza sessione ricevono 401
JSON (nessun header `WWW-Authenticate`, quindi niente popup); le credenziali
Basic restano supportate per curl/client API. `POST /api/logout` revoca la
sessione. `APP_SESSION_SECRET` (facoltativo): firmando i cookie con un
segreto stabile i login sopravvivono ai riavvii del container; senza, il
segreto è casuale per processo e ogni riavvio slogga tutti.

**Sezione admin (Gestione utenti)** (14/12/2026): `APP_ADMINS` (email
separate da virgola, es. `christiandelprete01@gmail.com`) abilita il
pulsante 👥 Utenti in fondo alla sidebar (visibile solo a chi è in lista,
verificato dal backend a ogni chiamata). Consente di generare password
casuali (mostrate una sola volta, con copia negli appunti) o impostarne una
scelta (min 8 caratteri) per ogni account in `clienti_utenti`; le sessioni
attive di quell'utente sono invalidate subito. La sezione include anche
**➕ Nuovo utente** (`POST /api/admin/utenti`: email + cliente attivo +
password facoltativa, vuota = generata una volta) e **🗑️ Elimina**
(`POST /api/admin/utenti/delete`: conferma inline; l'admin non può eliminare
il proprio account; i dati del cliente restano intatti). **🚫 Blocca /
✅ Sblocca** (`POST /api/admin/utenti/blocca`: sospende l'accesso all'app
dell'utente — login rifiutato, popup di blocco, 403 sulle API dati — senza
toccare la password, così lo sblocco ripristina l'accesso senza nuove
credenziali; colonne `clienti_utenti.bloccato_at`/`bloccato_da`). La sezione
**🏦 Clienti e piani** gestisce piano e accesso per cliente: **📅 Rinnova**
(`POST /api/admin/abbonamenti` azione `rinnova`: nuova scadenza + piano
facoltativo, crea l'abbonamento se assente; `sospendi`/`riattiva` cambiano
lo stato) e **🚫/✅ cliente** (`POST /api/admin/clienti/stato`: sospende /
riattiva l'intero cliente). Effetto immediato (cache ctx invalidata).
Senza `APP_ADMINS` la sezione è disattivata (403 fail-closed per tutti).

**Impersonazione (accesso assistito, "login as user")** (14/12/2026): le
password NON sono mai mostrate in chiaro (hash irreversibile per
costruzione). L'admin apre una sessione "come utente" con «🕵️ Accedi come»
nella sezione Utenti: cookie dedicato `app_impersona` (firmato, 4 ore,
legato all'hash dell'utente: una rotazione della password invalida anche
l'impersonazione), la sessione admin resta attiva. Banner blu sempre visibile
durante l'accesso assistito, con «Termina». Ogni inizio/fine è loggato
(`IMPERSONAZIONE avviata/terminata`). Questo è il pattern standard di
supporto (Zendesk, Intercom, GitHub staff), alternativo al reset della
password dell'utente.

**Profilo personale (self-service)** (14/12/2026): pulsante 👤 Profilo in
sidebar (visibile a ogni utenza mappata su un cliente). `GET /api/profilo`
mostra identità, cliente, piano/validità abbonamento e stato accesso
esterno (nessun abbonamento richiesto); `POST /api/profilo/password` cambia
la PROPRIA password ({password_attuale, password_nuova}): l'attuale è
obbligatoria se già esiste (verifica PBKDF2 + freno 0,3s), altrimenti è il
primo imposito (utente da piattaforma che abilita l'accesso esterno). Al
cambio: cache identità forzata, le ALTR E sessioni/impersonazioni cadono,
mentre la sessione corrente viene riemessa col nuovo fingerprint. Include
pulsante Esci (logout).

**Dati personali dei clienti** (14/12/2026): colonne aggiunte a
`workspace.config.clienti`: `nome_persona`, `cognome`, `email_personale`,
`telefono`, `indirizzo` (tutte STRING nullable; `nome` resta il nome
"commerciale" del cliente). Visibili nel Profilo (sezione "Dati personali",
modificabile in self-service via `POST /api/profilo/contatti`: campo vuoto =
NULL, max 160 caratteri, aggiornato_at/aggiornato_da tracciati) e nel
pannello 👥 Utenti admin (colonna con nome/cognome, email, telefono,
indirizzo, in sola lettura).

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
  -e BOLLETTE_CONFIG_SCHEMA=workspace.config \
  -e BOLLETTE_STAGING_SCHEMA=workspace.staging \
  -e APP_USER_AUTH=table \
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
