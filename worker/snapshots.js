// Copia giornaliera dei tabelloni ufficiali, tenuta nel Durable Object (istanza "snapshots").
// Molti siti degli aeroporti mostrano solo i voli di oggi (o poche ore attorno a adesso): la copia permette
// all'app di sapere quali aerei sono arrivati la sera prima e sono rimasti a terra la notte, e di ricostruire
// la giornata delle compagnie anche per i voli già spariti dal tabellone.
//
//   GET /snap?airport=PSA&nature=A&day=2026-11-10   →  { airport, nature, day, flights: [...], updatedAt }
//
// La copia si aggiorna quando il Worker legge un tabellone (al massimo ogni 15 minuti per aeroporto) e ogni
// ora con un controllo pianificato (cron) per gli aeroporti consultati negli ultimi 3 giorni.
// Per lo storico di puntualità (history.js) un altro controllo legge, a rotazione, anche gli aeroporti consultati negli
// ultimi 60 giorni e quelli di Giuseppe (ALWAYS). Si tengono 4 giorni.

import { REG_BOARDS, ALWAYS } from './adsbwatch.js';
import { histDo, histMark, localStamp } from './history.js';

const KEEP_DAYS = 4;
const THROTTLE_S = 900;
const MAX_CRON_AIRPORTS = 10; // 2 letture per aeroporto; Cloudflare ammette 32 chiamate fra Worker per esecuzione
const FIELDS = ['number', 'airline', 'schedDate', 'sched', 'est', 'estAt', 'actual', 'actualAt', 'status', 'statusCode', 'city', 'cityCode', 'reg', 'type', 'codeshare', 'terminal'];

const slim = f => Object.fromEntries(FIELDS.filter(k => f[k] != null && f[k] !== '').map(k => [k, f[k]]));
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

const stub = env => env.WATCHER.get(env.WATCHER.idFromName('snapshots'));

/** Salva (in sottofondo) il tabellone appena letto; force = senza il limite dei 15 minuti. */
export async function saveSnap(env, airport, nature, flights, force = false) {
  if (!env.WATCHER || !flights?.length) return;
  const mark = new Request(`https://cache.local/snapmark/${airport}/${nature}`);
  if (!force && await caches.default.match(mark)) return;
  await stub(env).fetch('https://do/snap/put', { method: 'POST', body: JSON.stringify({ airport, nature, cron: force, flights: flights.map(slim) }) });
  await caches.default.put(mark, new Response('1', { headers: { 'Cache-Control': `max-age=${THROTTLE_S}` } }));
}

/** GET /snap dal Worker. */
export async function handleSnap(url, env, json) {
  if (!env.WATCHER) return json({ error: 'copie non configurate nel Worker (manca il Durable Object WATCHER)' }, 501);
  const airport = (url.searchParams.get('airport') || '').toUpperCase(), nature = url.searchParams.get('nature') === 'A' ? 'A' : 'D';
  const day = url.searchParams.get('day') || '';
  if (!/^[A-Z]{3}$/.test(airport) || !/^\d{4}-\d\d-\d\d$/.test(day)) return json({ error: 'parametri non validi (airport, nature, day=YYYY-MM-DD)' }, 400);
  const r = await stub(env).fetch(`https://do/snap/get?airport=${airport}&nature=${nature}&day=${day}`);
  return json(await r.json(), r.status, { 'Cache-Control': 'max-age=300' });
}

/** Controllo pianificato: rilegge i tabelloni degli aeroporti consultati di recente e aggiorna la copia. */
export async function cronSnap(env) {
  if (!env.WATCHER) return;
  await cronRead(env, await seenAirports(env, 3));
}

/** Controllo pianificato per lo storico: prima riduce i giorni conclusi, poi legge gli aeroporti che cronSnap non copre. */
export async function cronHistory(env) {
  if (!env.WATCHER) return;
  await stub(env).fetch('https://do/snap/roll', { method: 'POST' }).catch(() => {});
  const recent = await seenAirports(env, 3);
  await cronRead(env, (await seenAirports(env, 60, ALWAYS)).filter(a => !recent.includes(a)));
}

// aeroporti consultati negli ultimi giorni, dal meno letto di recente (REG_BOARDS ha già il suo controllo)
async function seenAirports(env, days, always = []) {
  const r = await stub(env).fetch(`https://do/snap/airports?days=${days}&order=tried&always=${always.join(',')}`);
  return ((await r.json()).airports || []).filter(a => !REG_BOARDS.includes(a));
}
async function cronRead(env, airports) {
  for (const a of airports.slice(0, MAX_CRON_AIRPORTS)) {
    // segnato prima di leggere: se il giro si interrompe (limite di richieste del cron) il prossimo riparte dagli altri
    await stub(env).fetch(`https://do/snap/tried?airport=${a}`, { method: 'POST' }).catch(() => {});
    await readAndSave(env, a);
  }
}
// Ogni tabellone si legge in un'esecuzione separata del Worker (GET /board?…&cron=1, che salva la copia): leggendoli tutti
// nella stessa, il piano gratuito la interrompeva dopo 3 o 4 aeroporti e gli ultimi dell'elenco non venivano mai copiati.
async function readAndSave(env, a) {
  await Promise.all(['D', 'A'].map(async n => {
    try { const r = await env.SELF.fetch(`https://self/board?airport=${a}&nature=${n}&cron=1`); await r.body?.cancel(); } catch { /* sito non raggiungibile: riprovo al prossimo giro */ }
  }));
}

/** Copia di un elenco fisso di aeroporti (quelli che pubblicano le marche), anche se nessuno li consulta. */
export async function cronList(env, list) {
  if (!env.WATCHER) return;
  for (const a of list) await readAndSave(env, a);
}

/** Parte eseguita dentro il Durable Object (storage = this.storage). */
export async function snapDo(storage, url, request) {
  const now = Date.now();
  if (url.pathname === '/snap/roll' || url.pathname === '/snap/history') return histDo(storage, url);
  if (url.pathname === '/snap/tried') { await storage.put(`tried:${url.searchParams.get('airport')}`, now); return { ok: true }; }
  if (url.pathname === '/snap/put' && request.method === 'POST') {
    const { airport, nature, flights, cron } = await request.json();
    if (!/^[A-Z]{3}$/.test(airport || '') || !Array.isArray(flights)) return { error: 'dati non validi' };
    const byDay = new Map();
    for (const f of flights) {
      const d = (f.schedDate || '').slice(0, 10);
      if (!/^\d{4}-\d\d-\d\d$/.test(d)) continue;
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(f);
    }
    const seenAt = localStamp(airport, now) || undefined; // quando è stata letta la riga: serve allo storico
    const oldest = dayOf(now - KEEP_DAYS * 86400e3), newest = dayOf(now + 2 * 86400e3);
    for (const [d, list] of byDay) {
      if (d < oldest || d > newest) continue;
      const key = `snap:${airport}:${nature}:${d}`;
      const cur = (await storage.get(key))?.flights || {};
      for (const f of list) {
        const k = `${f.number}|${f.schedDate}`;
        cur[k] = { ...cur[k], ...f, reg: f.reg || cur[k]?.reg, type: f.type || cur[k]?.type, seenAt };
      }
      await storage.put(key, { flights: cur, updatedAt: new Date(now).toISOString() });
      histMark(storage, airport, nature, d, now);
    }
    if (!cron) await storage.put(`seen:${airport}`, now); // solo le consultazioni vere tengono l'aeroporto nel controllo orario
    // pulizia dei giorni vecchi (una volta al giorno per aeroporto)
    const cleanKey = `clean:${airport}`;
    if ((await storage.get(cleanKey)) !== dayOf(now)) {
      const old = [...(await storage.list({ prefix: `snap:${airport}:` })).keys()].filter(k => k.slice(-10) < oldest);
      if (old.length) await storage.delete(old);
      await storage.put(cleanKey, dayOf(now));
    }
    return { ok: true, days: [...byDay.keys()] };
  }
  if (url.pathname === '/snap/get') {
    const airport = url.searchParams.get('airport'), nature = url.searchParams.get('nature'), day = url.searchParams.get('day');
    const v = await storage.get(`snap:${airport}:${nature}:${day}`);
    return { airport, nature, day, flights: v ? Object.values(v.flights).sort((a, b) => (a.schedDate < b.schedDate ? -1 : 1)) : [], updatedAt: v?.updatedAt || null };
  }
  if (url.pathname === '/snap/airports') {
    const seen = await storage.list({ prefix: 'seen:' });
    const days = +url.searchParams.get('days') || 3, always = (url.searchParams.get('always') || '').split(',').filter(Boolean);
    let airports = [...seen].filter(([, t]) => now - t < days * 86400e3).sort((a, b) => b[1] - a[1]).map(([k]) => k.slice(5));
    if (url.searchParams.get('order') === 'tried') {
      const tried = await storage.list({ prefix: 'tried:' });
      airports = [...new Set([...always, ...airports])].sort((a, b) => (tried.get(`tried:${a}`) || 0) - (tried.get(`tried:${b}`) || 0));
    }
    return { airports };
  }
  return { error: 'not found' };
}
