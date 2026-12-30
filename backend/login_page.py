# --- Pagina di login (modalità APP_USER_AUTH=table, hosting esterno) ---
# Pagina self-contained servita da FastAPI (niente dipendenze frontend):
# fa POST a /api/login e riceve il cookie di sessione firmato. Su Databricks
# Apps non è usata (login OAuth della piattaforma).
_LOGIN_PAGE_HTML = """<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Accesso — Dashboard Finanze</title>
<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="#6366f1">
<link rel="icon" href="/icons/icon-192.png" sizes="192x192">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Finanze">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:linear-gradient(135deg,#0b1220 0%,#131c2e 45%,#081118 100%); color:#e6e6e6;
         font-family:Inter,system-ui,"Segoe UI",Roboto,sans-serif; }
  body::before { content:''; position:fixed; inset:-40%; pointer-events:none; z-index:0;
         background:radial-gradient(600px 500px at 20% 10%,rgba(99,102,241,.24),transparent 65%),
                    radial-gradient(500px 400px at 80% 85%,rgba(14,165,233,.18),transparent 65%); }
  .card { width:100%; max-width:390px; padding:2.55rem 2.35rem; background:rgba(18,26,38,.92);
          border:1px solid rgba(99,102,241,.24); border-radius:18px; backdrop-filter:blur(14px);
          box-shadow:0 18px 55px rgba(2,8,20,.65); animation:card-in .35s cubic-bezier(.22,1,.36,1); }
  @keyframes card-in { from { opacity:0; transform:translateY(14px) scale(.98); } to { opacity:1; transform:none; } }
  h1 { margin:0 0 .35rem; font-size:1.35rem; }
  p.sub { margin:0 0 1.75rem; color:#8b98a5; font-size:.9rem; }
  label { display:block; margin-bottom:.35rem; font-size:.85rem; color:#aab6c2; }
  input { width:100%; padding:.65rem .8rem; margin-bottom:1.1rem; background:#0f1419;
          color:#e6e6e6; border:1px solid #2c3742; border-radius:8px; font-size:1rem; }
  input:focus { outline:none; border-color:#818cf8; box-shadow:0 0 0 3px rgba(99,102,241,.22); }
  button:focus-visible { outline:2px solid rgba(129,140,248,.7); outline-offset:2px; }
  .pwd { position:relative; margin-bottom:1.1rem; }
  .pwd input { margin-bottom:0; padding-right:2.8rem; }
  .pwd .toggle { position:absolute; right:.5rem; top:50%; transform:translateY(-50%);
                  width:auto; padding:.2rem; margin:0; background:none; border:none;
                  color:#8b98a5; font-size:1rem; cursor:pointer; border-radius:4px; }
  .pwd .toggle:hover { background:none; color:#e6e6e6; }
  button { width:100%; padding:.72rem; background:linear-gradient(90deg,#6366f1,#2563eb); border:none;
           border-radius:10px; color:#fff; font-size:1rem; font-weight:600; cursor:pointer;
           transition:transform .18s ease,box-shadow .18s ease,filter .18s ease; box-shadow:0 6px 16px rgba(37,99,235,.32); }
  button:hover { transform:translateY(-1px); filter:brightness(1.05); box-shadow:0 9px 20px rgba(37,99,235,.38); }
  button:active { transform:translateY(0) scale(.985); }
  button:disabled { opacity:.55; cursor:default; transform:none; filter:none; }
  .pwd .toggle { box-shadow:none; background:transparent; }
  .errore { display:none; margin:0 0 1rem; padding:.65rem .85rem; background:rgba(239,68,68,.14);
            border:1px solid rgba(248,113,113,.4); color:#fda4af; border-radius:10px; font-size:.85rem; }
  .nota { margin:1.25rem 0 0; font-size:.75rem; color:#66727e; text-align:center; }
</style>
</head>
<body>
  <form class="card" id="f">
    <h1>Dashboard Finanze</h1>
    <p class="sub">Accedi con le credenziali del tuo cliente</p>
    <div class="errore" id="err"></div>
    <label for="u">Email</label>
    <input id="u" type="text" required autofocus autocomplete="username">
    <label for="p">Password</label>
    <div class="pwd">
      <input id="p" type="password" required autocomplete="current-password">
      <button type="button" class="toggle" id="toggle" aria-label="Mostra password">👁️</button>
    </div>
    <button type="submit" id="b">Accedi</button>
    <p class="nota">Password dimenticata? Contatta l'amministrazione.</p>
  </form>
<script>
  const f = document.getElementById('f'), err = document.getElementById('err'),
        b = document.getElementById('b'), u = document.getElementById('u'),
        p = document.getElementById('p'), tg = document.getElementById('toggle');
  tg.addEventListener('click', () => {
    const mostra = p.type === 'password';
    p.type = mostra ? 'text' : 'password';
    tg.textContent = mostra ? '🙈' : '👁️';
  });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.style.display = 'none'; b.disabled = true; b.textContent = 'Accesso in corso…';
    try {
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: u.value, password: p.value }),
      });
      if (r.ok) { location.replace('/'); return; }
      const d = await r.json().catch(() => ({}));
      err.textContent = d.detail || 'Credenziali non valide';
      err.style.display = 'block';
    } catch (ex) {
      err.textContent = 'Errore di rete, riprova';
      err.style.display = 'block';
    } finally {
      b.disabled = false; b.textContent = 'Accedi';
    }
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
</script>
</body>
</html>"""
