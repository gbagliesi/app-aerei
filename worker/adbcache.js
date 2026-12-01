// Cache condivisa delle risposte AeroDataBox + tetto giornaliero di unità (v4.28).
// L'app (telefono, Mac, …) e le notifiche chiedono ad AeroDataBox passando dal Worker, che tiene le risposte nella
// cache di Cloudflare: la stessa richiesta fatta da due dispositivi, o dall'app e dalle notifiche, consuma le unità
// del piano una volta sola.
//
//   GET /adb?path=/flights/...&ttl=900[&prio=bg]   intestazione X-ADB-Key: chiave RapidAPI
//     → la risposta di AeroDataBox così com'è (stesso stato e corpo), con X-Fetched-At (ms) e X-Cache: HIT|MISS|STALE
//     → 429 con X-ADB-Budget: 1 se il tetto del giorno è raggiunto e non c'è una copia vecchia da dare
//   GET /adb/usage → consumo di oggi e del mese, tetto, unità rimaste secondo RapidAPI (se le comunica)
//
// Tetto: ogni giorno (ora italiana) si spendono al massimo ADB_UNITS_DAY unità (variabile del Worker, predefinito 20,
// cioè circa 600 al mese). Se RapidAPI comunica le unità rimaste e la data di rinnovo (intestazioni x-ratelimit-*),
// il tetto diventa "rimaste / giorni al rinnovo", così la quota mensile basta fino in fondo.
// Le richieste di sfondo (aggiornamenti automatici, notifiche, catena) possono usare solo il 50% del tetto:
// il resto resta per ciò che apri tu. Oltre il tetto si risponde con l'ultima copia in cache (anche vecchia).
// Unità stimate per chiamata: voli e tabelloni 2, aeroporti/aerei 1 (AeroDataBox "tier").
//
// La chiave non viene salvata: la cache è separata per chiave (impronta SHA-256).

const ADB_HOST = 'aerodatabox.p.rapidapi.com';
const ALLOWED = /^\/(flights|airports|aircrafts)\//;
const KEEP_S = 3 * 86400;          // la copia resta in cache 3 giorni (per darla quando il tetto è raggiunto)
const DEFAULT_DAY = 20;
const BG_SHARE = 0.5;
export const adbUnits = path => /^\/flights\//.test(path) ? 2 : 1;
const romeDay = (t = Date.now()) => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });

async function keyHash(key) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}
const meterOf = env => env?.WATCHER?.get(env.WATCHER.idFromName('main'));

/** Una richiesta ad AeroDataBox passando dalla cache e dal tetto. Restituisce { status, body, at, hit, stale, budget }. */
export async function adbFetch(key, path, ttl, ctx, env = null, prio = 'fg') {
  ttl = Math.max(60, Math.min(30 * 86400, Math.round(+ttl || 300)));
  const ck = new Request(`https://cache.local/adb/${await keyHash(key)}${path}`);
  const hit = await caches.default.match(ck);
  const hitAt = hit ? +hit.headers.get('X-Fetched-At') || 0 : 0;
  // la cache tiene la risposta più a lungo del ttl chiesto: la uso solo se abbastanza recente
  if (hit && Date.now() - hitAt < ttl * 1000) return { status: hit.status, body: await hit.text(), at: hitAt, hit: true };
  const units = adbUnits(path);
  const meter = meterOf(env);
  if (meter) {
    const u = await (await meter.fetch('https://do/adb/spend', { method: 'POST', body: JSON.stringify({ units, prio, day: +env.ADB_UNITS_DAY || DEFAULT_DAY, path: path.split('?')[0].split('/').slice(0, 3).join('/') }) })).json().catch(() => ({ ok: true }));
    if (!u.ok) {
      if (hit) return { status: hit.status, body: await hit.text(), at: hitAt, hit: true, stale: true, budget: true };
      return { status: 429, body: JSON.stringify({ message: `Tetto giornaliero AeroDataBox raggiunto (${u.used}/${prio === 'bg' ? u.bgCap : u.cap} unità oggi${prio === 'bg' ? ' per gli aggiornamenti automatici' : ''}): uso le altre fonti per non esaurire il piano mensile.`, budget: true }), at: 0, budget: true };
    }
  }
  const r = await fetch(`https://${ADB_HOST}${path}`, { headers: { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': ADB_HOST }, signal: AbortSignal.timeout(20000) });
  const body = await r.text();
  const at = Date.now();
  // quota comunicata da RapidAPI: la passo al contatore per adattare il tetto
  const q = {};
  for (const [k, v] of r.headers) if (/^x-ratelimit-/i.test(k)) q[k.toLowerCase()] = v;
  const tasks = [];
  if (meter && (Object.keys(q).length || r.status === 429)) tasks.push(meter.fetch('https://do/adb/quota', { method: 'POST', body: JSON.stringify({ q, status: r.status, msg: r.ok ? '' : body.slice(0, 200) }) }).catch(() => {}));
  if (r.status === 200 || r.status === 204) {
    tasks.push(caches.default.put(ck, new Response(r.status === 204 ? null : body, { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${Math.max(ttl, KEEP_S)}`, 'X-Fetched-At': String(at) } })));
  } else if (hit) {
    // AeroDataBox in errore (quota finita, …): meglio la copia vecchia di niente
    const all = Promise.all(tasks); if (ctx) ctx.waitUntil(all); else await all;
    return { status: hit.status, body: await hit.text(), at: hitAt, hit: true, stale: true, err: r.status };
  }
  const all = Promise.all(tasks); if (ctx) ctx.waitUntil(all); else await all;
  return { status: r.status, body, at, hit: false };
}

/** GET /adb e /adb/usage dal Worker. */
export async function handleAdb(request, url, ctx, cors, env) {
  const out = (status, body, extra = {}) => new Response(status === 204 ? null : body, { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors, 'Access-Control-Expose-Headers': 'X-Fetched-At, X-Cache, X-ADB-Budget', ...extra } });
  if (url.pathname === '/adb/usage') {
    const meter = meterOf(env);
    if (!meter) return out(501, JSON.stringify({ error: 'contatore non disponibile' }));
    const u = await (await meter.fetch(`https://do/adb/usage?day=${+env.ADB_UNITS_DAY || DEFAULT_DAY}`)).json();
    return out(200, JSON.stringify(u), { 'Cache-Control': 'no-store' });
  }
  const key = (request.headers.get('X-ADB-Key') || '').trim();
  const path = url.searchParams.get('path') || '';
  if (!key) return out(400, JSON.stringify({ message: 'manca la chiave AeroDataBox (intestazione X-ADB-Key)' }));
  if (!ALLOWED.test(path) || path.length > 400) return out(400, JSON.stringify({ message: 'percorso AeroDataBox non ammesso' }));
  try {
    const r = await adbFetch(key, path, url.searchParams.get('ttl'), ctx, env, url.searchParams.get('prio') === 'bg' ? 'bg' : 'fg');
    const extra = { 'X-Cache': r.stale ? 'STALE' : r.hit ? 'HIT' : 'MISS' };
    if (r.at) extra['X-Fetched-At'] = String(r.at);
    if (r.budget) extra['X-ADB-Budget'] = '1';
    return out(r.status, r.body, extra);
  } catch (e) {
    return out(504, JSON.stringify({ message: `AeroDataBox non risponde (${e.message || e})` }));
  }
}

// ---------- contatore nel Durable Object Watcher (vale per tutte le sedi Cloudflare) ----------
function capOf(u, dayDefault) {
  // unità rimaste e rinnovo comunicati da RapidAPI → quanto si può spendere oggi perché bastino fino al rinnovo:
  // (rimaste + già spese oggi al momento della lettura) / giorni al rinnovo
  const q = u.quota;
  if (q && q.remaining != null && Date.now() - q.at < 2 * 86400e3) {
    const days = q.resetAt > Date.now() ? Math.max(1, Math.ceil((q.resetAt - Date.now()) / 86400e3)) : 30;
    const spentAtRead = q.day === u.today.day ? (q.todayAtRead || 0) : 0;
    return Math.max(2, Math.floor((q.remaining + spentAtRead) / days));
  }
  return dayDefault;
}

export async function adbMeter(storage, url, request) {
  const day = romeDay(), month = day.slice(0, 7);
  const u = (await storage.get('adb:usage')) || {};
  if (u.today?.day !== day) {
    u.days = [...(u.days || []), ...(u.today ? [u.today] : [])].slice(-35);
    u.today = { day, units: 0, calls: 0, bg: 0, refused: 0, by: {} };
  }
  if (u.month !== month) { u.month = month; u.monthUnits = 0; }
  const dayDefault = +url.searchParams.get('day') || DEFAULT_DAY;
  if (url.pathname === '/adb/usage') {
    const cap = capOf(u, dayDefault);
    return { ...u, cap, bgCap: Math.floor(cap * BG_SHARE), dayDefault };
  }
  const b = await request.json();
  if (url.pathname === '/adb/quota') {
    const q = b.q || {};
    // RapidAPI: x-ratelimit-<oggetto>-remaining / -limit / -reset (secondi al rinnovo); prendo quelle mensili (non "requests" al secondo)
    const pick = suf => { const k = Object.keys(q).find(k => k.endsWith(`-${suf}`) && !/second|minute/.test(k) && /units|requests/.test(k) && (k.includes('units') || !Object.keys(q).some(x => x.includes('units')))); return k ? +q[k] : null; };
    const remaining = pick('remaining'), limit = pick('limit'), reset = pick('reset');
    u.quota = { at: Date.now(), raw: q, remaining, limit, resetAt: reset != null ? Date.now() + reset * 1000 : null, day: u.today.day, todayAtRead: u.today.units };
    if (b.status === 429 || /monthly|quota/i.test(b.msg || '')) u.quota.exhausted = Date.now();
    await storage.put('adb:usage', u);
    return { ok: true };
  }
  // /adb/spend
  const units = Math.max(1, +b.units || 1), cap = capOf(u, +b.day || dayDefault), bgCap = Math.floor(cap * BG_SHARE);
  const exhausted = u.quota?.exhausted && Date.now() - u.quota.exhausted < 6 * 3600e3;
  if (exhausted || u.today.units + units > cap || (b.prio === 'bg' && u.today.units + units > bgCap)) {
    u.today.refused++;
    await storage.put('adb:usage', u);
    return { ok: false, used: u.today.units, cap, bgCap, exhausted: !!exhausted };
  }
  u.today.units += units; u.today.calls++; u.monthUnits = (u.monthUnits || 0) + units;
  if (b.prio === 'bg') u.today.bg += units;
  const k = b.path || '?'; u.today.by[k] = (u.today.by[k] || 0) + units;
  await storage.put('adb:usage', u);
  return { ok: true, used: u.today.units, cap, bgCap };
}
