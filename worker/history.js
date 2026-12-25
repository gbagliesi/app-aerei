// Storico di puntualità: ogni mattina la copia dei tabelloni del giorno prima (snapshots.js) si riduce a una riga per
// volo e per lato (partenza o arrivo) con il ritardo finale, tenuta 120 giorni in SQLite nello stesso Durable Object
// ("snapshots"). Nessuna richiesta in più ad AeroDataBox o FlightAware: solo tabelloni ufficiali.
//
//   GET /history?numbers=FR6184,FR6185&dep=PSA&arr=BRI
//     → { dep: { iata, since, flights: [{ day, sched, delay, approx, state }] } | null, arr: {...} | null, days }
//
// delay = minuti rispetto all'orario programmato (negativo = in anticipo); state = 'canceled' | 'diverted' | assente;
// approx = orario non dichiarato effettivo dall'aeroporto (ultima stima vista, o "atterrato" senza orario).
// Il giorno in corso (e ieri, prima della riduzione) si legge direttamente dalla copia dei tabelloni.

import { airportByIata, OFFICIAL_AIRPORTS } from '../js/airports.js';

const KEEP_DAYS = 120;
const SHOW_DAYS = 90;
const FINAL_H = 10;              // il giorno G è definitivo dalle 10 UTC di G+1 (voli atterrati dopo mezzanotte)
const MAX_WRITES_DAY = 50000;    // il piano gratuito di Cloudflare ammette 100000 righe scritte al giorno in tutto l'account
const CLEAN_MS = 7 * 86400e3;    // la pulizia scorre tutta la tabella: una volta alla settimana basta

const dayOf = ms => new Date(ms).toISOString().slice(0, 10);
const isFinal = (day, now) => now >= Date.parse(`${day}T00:00:00Z`) + (24 + FINAL_H) * 3600e3;
const min = s => Date.parse(`${s.slice(0, 16)}:00Z`) / 60e3; // orari locali: servono solo le differenze

/** "HH:MM" nel giorno più plausibile rispetto all'orario programmato (un volo non anticipa di oltre 3 ore). */
function near(sched, hm) {
  const m = /^(\d\d):(\d\d)/.exec(hm || '');
  if (!m) return null;
  let t = min(`${sched.slice(0, 10)}T${m[1]}:${m[2]}`);
  if (t - min(sched) < -180) t += 1440;
  else if (t - min(sched) > 1260) t -= 1440;
  return t;
}
const at = (sched, full, hm) => (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(full || '') ? min(full.replace(' ', 'T')) : near(sched, hm));

/** Esito di una riga della copia: { delay, approx, state } oppure null se non si sa come è andata. */
export function outcome(f, nature) {
  const sched = f.schedDate, st = (f.status || '').toLowerCase();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(sched || '')) return null;
  if (/cancel|annul|soppress/.test(st)) return { delay: null, approx: 0, state: 'canceled' };
  if (/dirott|divert|dérout/.test(st)) return { delay: null, approx: 0, state: 'diverted' };
  const seen = f.seenAt ? min(f.seenAt) : null;
  const done = nature === 'A' ? /atterr|landed|arrived|arrivat/.test(st) : /decoll|partito|departed|in volo|airborne|en route/.test(st);
  const est = at(sched, f.estAt, f.est), act = at(sched, f.actualAt, f.actual);
  let t = null, approx = 0;
  // un orario "effettivo" successivo alla lettura è in realtà una stima
  if (act != null && !(seen != null && act > seen + 2)) { t = act; approx = act === min(sched) && est == null ? 1 : 0; }
  else {
    const e = est ?? act;
    if (e == null) return null;
    // solo stima: vale se il volo risulta concluso, o se è stata letta quando mancava poco (arrivo) o a orario passato (partenza)
    if (!done && !(seen != null && seen >= e - (nature === 'A' ? 30 : 0))) return null;
    t = e; approx = 1;
  }
  const delay = Math.round(t - min(sched));
  return delay < -180 || delay > 2880 ? null : { delay, approx, state: null };
}

/** Ora locale dell'aeroporto "YYYY-MM-DDTHH:MM", per sapere quando è stata letta una riga. */
export function localStamp(airport, now) {
  const tz = OFFICIAL_AIRPORTS[airport];
  if (!tz) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

function tables(sql) {
  // l'orario fa parte della chiave: un volo a cavallo della mezzanotte può comparire due volte nello stesso giorno
  sql.exec('CREATE TABLE IF NOT EXISTS hist2 (num TEXT, ap TEXT, nat TEXT, day TEXT, sched TEXT, delay INTEGER, approx INTEGER, state TEXT, oth TEXT, PRIMARY KEY (num, ap, nat, day, sched)) WITHOUT ROWID');
  // sigle in code sharing → sigla con cui il volo è salvato
  sql.exec('CREATE TABLE IF NOT EXISTS hist_alias (num TEXT, ap TEXT, nat TEXT, main TEXT, PRIMARY KEY (num, ap, nat)) WITHOUT ROWID');
  // copie giornaliere ancora da ridurre
  sql.exec('CREATE TABLE IF NOT EXISTS hist_todo (ap TEXT, nat TEXT, day TEXT, PRIMARY KEY (ap, nat, day)) WITHOUT ROWID');
}

/** Segna una copia giornaliera come da ridurre (chiamata a ogni salvataggio; non scrive se è già segnata). */
export function histMark(storage, airport, nature, day, now) {
  if (isFinal(day, now)) return; // già ridotta: alcuni tabelloni ripropongono i giorni passati
  tables(storage.sql);
  storage.sql.exec('INSERT OR IGNORE INTO hist_todo VALUES (?, ?, ?)', airport, nature, day);
}

/** Riduce le copie dei giorni conclusi. Si ferma al tetto di righe scritte e riprende il giorno dopo. */
export async function histRoll(storage, now = Date.now()) {
  const sql = storage.sql;
  tables(sql);
  // prima volta: recupera i giorni già in copia
  if (!(await storage.get('hist:init2'))) {
    sql.exec('DROP TABLE IF EXISTS hist'); // prima versione, usata per un'ora il 25/12/2026: si ricostruisce dalle copie
    for (const k of (await storage.list({ prefix: 'seen:' })).keys())
      for (const nat of ['D', 'A']) for (let i = 1; i <= 4; i++) sql.exec('INSERT OR IGNORE INTO hist_todo VALUES (?, ?, ?)', k.slice(5), nat, dayOf(now - i * 86400e3));
    await storage.put('hist:init2', now);
  }
  const today = dayOf(now), w = await storage.get('hist:writes');
  let used = w?.day === today ? w.n : 0, rows = 0, boards = 0;
  for (const { ap, nat, day } of sql.exec('SELECT ap, nat, day FROM hist_todo ORDER BY day').toArray()) {
    if (!isFinal(day, now)) continue;
    if (used >= MAX_WRITES_DAY) break;
    const snap = await storage.get(`snap:${ap}:${nat}:${day}`);
    const best = [];
    for (const f of Object.values(snap?.flights || {})) {
      const o = f.number && outcome(f, nat);
      if (!o) continue;
      // stessa sigla a meno di 3 ore: è lo stesso volo con l'orario programmato cambiato, vale la riga letta per ultima
      const old = best.find(b => b.f.number === f.number && Math.abs(min(b.f.schedDate) - min(f.schedDate)) < 180);
      if (!old) best.push({ f, o });
      else if ((f.seenAt || '') >= (old.f.seenAt || '')) Object.assign(old, { f, o });
    }
    storage.transactionSync(() => {
      for (const { f, o } of best) {
        const num = f.number;
        used += sql.exec('INSERT OR REPLACE INTO hist2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', num, ap, nat, day, f.schedDate.slice(11, 16), o.delay, o.approx, o.state, f.cityCode || null).rowsWritten;
        for (const a of f.codeshare || []) if (a && a !== num)
          used += sql.exec('INSERT INTO hist_alias VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET main = excluded.main WHERE main <> excluded.main', a, ap, nat, num).rowsWritten;
      }
      sql.exec('DELETE FROM hist_todo WHERE ap = ? AND nat = ? AND day = ?', ap, nat, day);
    });
    if (best.length) {
      const k = `hist:since:${ap}:${nat}`, s = await storage.get(k);
      if (!s || day < s) await storage.put(k, day);
    }
    rows += best.length; boards++;
  }
  if (boards) await storage.put('hist:writes', { day: today, n: used });
  if (now - ((await storage.get('hist:clean')) || 0) > CLEAN_MS) {
    sql.exec('DELETE FROM hist2 WHERE day < ?', dayOf(now - KEEP_DAYS * 86400e3));
    await storage.put('hist:clean', now);
  }
  return { boards, rows, writes: used };
}

/** Voli di un lato: righe salvate + giorni non ancora ridotti. */
async function side(storage, numbers, ap, nat, other, now) {
  const sql = storage.sql, q = n => n.map(() => '?').join(',');
  const from = dayOf(now - SHOW_DAYS * 86400e3);
  const pick = nums => sql.exec(`SELECT day, sched, delay, approx, state, oth FROM hist2 WHERE num IN (${q(nums)}) AND ap = ? AND nat = ? AND day >= ?`, ...nums, ap, nat, from).toArray();
  let rows = pick(numbers);
  if (!rows.length) {
    const mains = [...new Set(sql.exec(`SELECT main FROM hist_alias WHERE num IN (${q(numbers)}) AND ap = ? AND nat = ?`, ...numbers, ap, nat).toArray().map(r => r.main))];
    if (mains.length) rows = pick(mains);
  }
  for (const d of [dayOf(now - 86400e3), dayOf(now), dayOf(now + 86400e3)]) {
    if (isFinal(d, now)) continue;
    const snap = await storage.get(`snap:${ap}:${nat}:${d}`);
    for (const f of Object.values(snap?.flights || {})) {
      if (!numbers.includes(f.number) && !(f.codeshare || []).some(n => numbers.includes(n))) continue;
      const o = outcome(f, nat);
      if (o) rows.push({ day: d, sched: f.schedDate.slice(11, 16), ...o, oth: f.cityCode || null });
    }
  }
  const byDay = new Map();
  for (const { oth, ...r } of rows) {
    // stessa sigla usata su un'altra tratta (si confrontano solo codici di aeroporto noti, non di città come LON)
    if (oth && other && oth !== other && airportByIata(oth) && airportByIata(other)) continue;
    byDay.set(`${r.day} ${r.sched}`, r);
  }
  return { iata: ap, since: (await storage.get(`hist:since:${ap}:${nat}`)) || null, flights: [...byDay.values()].sort((a, b) => (a.day + a.sched < b.day + b.sched ? -1 : 1)) };
}

/** Parte eseguita dentro il Durable Object. */
export async function histDo(storage, url) {
  if (url.pathname === '/snap/roll') return histRoll(storage);
  tables(storage.sql);
  const numbers = url.searchParams.get('numbers').split(','), dep = url.searchParams.get('dep'), arr = url.searchParams.get('arr'), now = Date.now();
  return {
    days: SHOW_DAYS,
    dep: OFFICIAL_AIRPORTS[dep] ? await side(storage, numbers, dep, 'D', arr, now) : null,
    arr: OFFICIAL_AIRPORTS[arr] ? await side(storage, numbers, arr, 'A', dep, now) : null,
  };
}

/** GET /history dal Worker. */
export async function handleHistory(url, env, json) {
  if (!env.WATCHER) return json({ error: 'storico non configurato nel Worker (manca il Durable Object WATCHER)' }, 501);
  const numbers = [...new Set((url.searchParams.get('numbers') || '').toUpperCase().split(',').filter(n => /^[A-Z0-9]{2,3}\d{1,5}[A-Z]?$/.test(n)))].slice(0, 12);
  const dep = (url.searchParams.get('dep') || '').toUpperCase(), arr = (url.searchParams.get('arr') || '').toUpperCase();
  if (!numbers.length || ![dep, arr].some(a => /^[A-Z]{3}$/.test(a))) return json({ error: 'parametri non validi (numbers, dep, arr)' }, 400);
  const r = await env.WATCHER.get(env.WATCHER.idFromName('snapshots')).fetch(`https://do/snap/history?numbers=${numbers.join(',')}&dep=${encodeURIComponent(dep)}&arr=${encodeURIComponent(arr)}`);
  return json(await r.json(), r.status, { 'Cache-Control': 'max-age=600' });
}
