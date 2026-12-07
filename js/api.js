// Livello dati: provider "demo" (dati simulati) o "aerodatabox" (dati reali via RapidAPI),
// più il tracking live della posizione dell'aereo (AeroDataBox / adsb.lol / OpenSky).
import { getSettings } from './store.js';
import { airportByIata, AIRPORTS, iataByCityName } from './airports.js';
import * as demo from './demo.js';
import { initPCache, pget, pgetA, pput } from './pcache.js';
import { simulateRotation, arrTime, depTime, LOWCOST_CODES } from './rotation.js';

const ADB_HOST = 'aerodatabox.p.rapidapi.com';
const cache = new Map();

const inflight = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  // una sola richiesta alla volta per la stessa chiave
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => { try { const v = await fn(); cache.set(key, { t: Date.now(), v }); return v; } finally { inflight.delete(key); } })();
  inflight.set(key, p);
  return p;
}

// ---------- risparmio unità AeroDataBox ----------
// Le risposte di AeroDataBox restano salvate nel browser (IndexedDB, anche dopo un ricaricamento) per qualche minuto,
// così aprire più volte lo stesso tabellone o volo non consuma unità del piano.
const BKEY = 'aerei.adbBlocked';
// La cache sta in IndexedDB (js/pcache.js), non più nel localStorage condiviso con le altre app di github.io.
// Aspetto che sia pronta (al massimo 1,5 s: altrimenti si parte senza cache persistente).
await Promise.race([initPCache().catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
/** Se la quota è finita non chiamo più AeroDataBox per qualche ora (ogni chiamata fallita è inutile). */
export function adbBlocked() {
  try { const b = JSON.parse(localStorage.getItem(BKEY)); return b && Date.now() < b.until ? b : null; } catch { return null; }
}
export const clearAdbBlock = () => localStorage.removeItem(BKEY);
const QUOTA_MSG = 'Hai esaurito le unità mensili del tuo piano AeroDataBox su RapidAPI: si azzerano alla data di rinnovo mensile dell’abbonamento. Per Fiumicino, Ciampino, Pisa, Firenze, Bari, Brindisi, Foggia, Taranto, Milano, Bologna, Catania, Palermo, Ginevra, Zurigo, Francoforte, Monaco, Torino, Cagliari, Madrid, Barcellona, Lisbona, Londra (Gatwick, Stansted, Luton, City), Lione, Parigi Beauvais, Amsterdam, Genova, Venezia e Hong Kong il tabellone arriva comunque dai siti ufficiali.';

// ---------- età dei dati ("aggiornato X min fa") ----------
// adbAt: path AeroDataBox → quando è stato letto (anche se poi riusato dalla cache del browser).
// listAge: lista di righe di un tabellone ufficiale → { at, stale, snap } (at = ora in cui il Worker ha letto il sito).
// boardAge: "IATA:D|A" → ultima età nota del tabellone ufficiale.
const adbAt = new Map();
const listAge = new WeakMap();
export const boardAge = {};
export const adbAge = path => adbAt.get(path) || null;

/** Chiamata AeroDataBox con cache persistente.
 *  ttl: millisecondi, oppure funzione (dato in cache) → millisecondi, per decidere in base al contenuto
 *  (es. volo già atterrato = non cambia più). opts.bg = aggiornamento automatico (meno priorità nel tetto giornaliero). */
async function adbCached(path, ttl, opts = {}) {
  // opts.fg = pagina aperta da te: mai "sfondo", anche se nel frattempo gira un aggiornamento automatico (v4.30:
  // prima bgDepth, globale, faceva contare come sfondo anche le pagine aperte mentre girava un timer → tetto al 50%)
  const bg = !opts.fg && (opts.bg || bgDepth > 0);
  const ttlOf = v => typeof ttl === 'function' ? ttl(v) : ttl;
  // copia salvata fino a 3 giorni: se è ancora "fresca" per il suo contenuto la uso senza chiamare nessuno
  const old = await pgetA(path, 3 * 86400e3);
  if (old !== undefined && Date.now() - old.t < ttlOf(old.v)) { adbAt.set(path, old.t); return old.v; }
  const meta = {};
  let v;
  try {
    v = await adb(path, undefined, false, Math.max(60, ttlOf(old?.v) / 1000), meta, bg);
  } catch (e) {
    // tetto giornaliero raggiunto o AeroDataBox in errore: meglio la copia vecchia (l'età resta scritta accanto alla fonte)
    if (old !== undefined && (e.budget || /esaurito|quota/i.test(e.message || ''))) { adbAt.set(path, old.t); return old.v; }
    throw e;
  }
  // meta.at: quando AeroDataBox è stato letto davvero (anche da un altro dispositivo, tramite la cache del Worker)
  const at = meta.at || Date.now();
  pput(path, v, at);
  adbAt.set(path, at);
  return v;
}

// Aggiornamenti automatici (timer, catena, stime in sottofondo): le chiamate fatte dentro bgRun hanno priorità bassa
// nel tetto giornaliero (al massimo metà), il resto resta per le pagine che apri tu.
let bgDepth = 0;
export async function bgRun(fn) { bgDepth++; try { return await fn(); } finally { bgDepth--; } }

// Quanto tenere un volo letto da AeroDataBox (dato grezzo): concluso = non cambia più; lontano = cambia poco.
const ADB_DONE = ['Arrived', 'Canceled', 'CanceledUncertain', 'Diverted'];
function flightTtl(data) {
  if (data == null) return 2 * 3600e3;
  const legs = Array.isArray(data) ? data : [];
  if (legs.length && legs.every(l => ADB_DONE.includes(l.status))) return 12 * 3600e3;
  const t = Math.min(...legs.map(l => Date.parse((l.departure?.revisedTime || l.departure?.scheduledTime)?.utc?.replace(' ', 'T') || '')).filter(x => !isNaN(x)));
  if (!isFinite(t)) return 30 * 60e3;
  const until = t - Date.now();
  return until > 6 * 3600e3 ? 3 * 3600e3 : until > 2 * 3600e3 ? 45 * 60e3 : 20 * 60e3;
}

// ---------- tetto giornaliero (v4.28) ----------
// Il tetto vero lo tiene il Worker (vale per tutti i dispositivi e per le notifiche, vedi worker/adbcache.js).
// Se si chiama AeroDataBox direttamente (Worker assente o non raggiungibile) vale questo tetto locale, per dispositivo.
const LKEY = 'aerei.adbLocal.v1', LOCAL_DAY = 20, BG_SHARE = 0.5;
const adbUnits = path => /^\/flights\//.test(path) ? 2 : 1;
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });
function localUse() {
  try { const u = JSON.parse(localStorage.getItem(LKEY)); if (u?.day === today()) return u; } catch { /* niente */ }
  return { day: today(), units: 0, calls: 0, refused: 0 };
}
function localSpend(path, bg) {
  const u = localUse(), n = adbUnits(path);
  const cap = bg ? Math.floor(LOCAL_DAY * BG_SHARE) : LOCAL_DAY;
  const ok = u.units + n <= cap;
  if (ok) { u.units += n; u.calls++; } else u.refused++;
  try { localStorage.setItem(LKEY, JSON.stringify(u)); } catch { /* spazio pieno */ }
  return ok;
}
const budgetErr = msg => Object.assign(new Error(msg || 'Tetto giornaliero AeroDataBox raggiunto: uso le altre fonti per non esaurire il piano mensile.'), { budget: true });

/** Consumo AeroDataBox: { worker: dati del Worker (oggi, mese, tetto, quota RapidAPI) | null, local: chiamate dirette di questo dispositivo }. */
export async function getAdbUsage() {
  const base = (getSettings().workerUrl || '').trim().replace(/\/+$/, '');
  let worker = null;
  if (base) { try { const r = await fetch(`${base}/adb/usage`, { cache: 'no-store' }); if (r.ok) worker = await r.json(); } catch { /* Worker non raggiungibile */ } }
  return { worker, local: { ...localUse(), cap: LOCAL_DAY } };
}

// Con il Worker impostato, le richieste ad AeroDataBox passano dalla sua cache condivisa (worker/adbcache.js):
// telefono, computer e notifiche consumano le unità del piano una volta sola per la stessa richiesta.
// Se il Worker non risponde (o non ha ancora /adb) chiamo AeroDataBox direttamente (con il tetto locale).
async function adbFetch(path, apiKey, ttlS, meta, bg) {
  const base = (getSettings().workerUrl || '').trim().replace(/\/+$/, '');
  if (base && ttlS) {
    try {
      const r = await fetch(`${base}/adb?ttl=${Math.round(ttlS)}${bg ? '&prio=bg' : ''}&path=${encodeURIComponent(path)}`, { headers: { 'X-ADB-Key': apiKey } });
      // tetto del Worker raggiunto (e nessuna copia in cache): non scavalco il Worker chiamando AeroDataBox direttamente
      if (r.status === 429 && r.headers.get('X-ADB-Budget')) { let m = ''; try { m = (await r.json()).message; } catch { /* */ } throw budgetErr(m); }
      // solo le risposte arrivate davvero da AeroDataBox hanno X-Fetched-At; le altre (Worker vecchio, errore del Worker) no
      const at = +r.headers.get('X-Fetched-At');
      if (at) { if (meta) meta.at = at; return r; }
    } catch (e) { if (e.budget) throw e; /* Worker non raggiungibile: vado diretto */ }
  }
  if (!localSpend(path, bg)) throw budgetErr();
  return fetch(`https://${ADB_HOST}${path}`, { headers: { 'X-RapidAPI-Key': apiKey, 'X-RapidAPI-Host': ADB_HOST } });
}

async function adb(path, key = getSettings().apiKey, force = false, ttlS = 0, meta = null, bg = false) {
  const apiKey = (key || '').trim();
  if (!apiKey) throw new Error('Manca la chiave API AeroDataBox: aggiungila in Impostazioni.');
  const blk = !force && adbBlocked();
  if (blk) throw new Error(blk.msg);
  let res;
  try {
    res = await adbFetch(path, apiKey, ttlS, meta, bg);
  } catch (e) { if (e.budget) throw e; throw new Error('Impossibile contattare AeroDataBox: controlla la connessione.'); }
  if (res.status === 204) return null;
  if (res.ok) return res.json();
  let msg = '';
  try { const b = await res.json(); msg = b.message || b.error || ''; } catch { /* corpo non JSON */ }
  const m = msg.toLowerCase();
  let hint;
  if (m.includes('not subscribed')) hint = 'La chiave è giusta ma non sei iscritto ad AeroDataBox: su RapidAPI apri AeroDataBox → Pricing e premi Subscribe sul piano Basic.';
  else if (m.includes('invalid api key') || res.status === 401) hint = 'Chiave non riconosciuta: ricopiala dalla riga X-RapidAPI-Key, senza spazi o caratteri in più.';
  else if (m.includes('monthly') || (m.includes('quota') && !m.includes('second'))) {
    localStorage.setItem(BKEY, JSON.stringify({ until: Date.now() + 6 * 3600e3, msg: QUOTA_MSG }));
    throw new Error(QUOTA_MSG);
  }
  else if (res.status === 429 || m.includes('rate limit')) hint = 'Troppe richieste in poco tempo: riprova tra qualche secondo.';
  else if (m.includes('tier') || m.includes('plan')) hint = 'Questa funzione non è inclusa nel tuo piano AeroDataBox.';
  else hint = `Errore API (${res.status}).`;
  throw new Error(`${hint}${msg ? ` [RapidAPI: "${msg}"]` : ''}`);
}

/** Verifica una chiave con una chiamata leggera. */
export async function testKey(key) {
  await adb('/airports/iata/FCO', key, true);
  clearAdbBlock();
  const fids = await adb('/flights/airports/iata/FCO?offsetMinutes=0&durationMinutes=60&withLeg=false&direction=Departure', key, true);
  return (fids?.departures || []).length;
}

const isDemo = () => getSettings().provider !== 'aerodatabox';

// ---------- normalizzazione AeroDataBox ----------
const fixTime = t => t && { utc: t.utc?.replace(' ', 'T'), local: t.local };

function normMovement(m, fallbackAirport) {
  if (!m) return {};
  const ap = m.airport || fallbackAirport || {};
  return {
    iata: ap.iata, icao: ap.icao, name: ap.shortName || ap.municipalityName || ap.name,
    lat: ap.location?.lat, lon: ap.location?.lon,
    sched: fixTime(m.scheduledTime), revised: fixTime(m.revisedTime || m.predictedTime),
    actual: fixTime(m.runwayTime),
    terminal: m.terminal, gate: m.gate, checkIn: m.checkInDesk, belt: m.baggageBelt,
  };
}

function normLocation(l) {
  if (!l || l.lat == null) return null;
  return {
    lat: l.lat, lon: l.lon, alt: l.altitude?.feet ?? l.pressureAltitude?.feet,
    gs: l.groundSpeed?.kt, track: l.trueTrack?.deg, at: l.reportedAtUtc?.replace(' ', 'T'), source: 'AeroDataBox',
  };
}

function normFlight(f, dir, own) {
  let dep, arr;
  if (f.departure || f.arrival) {
    dep = normMovement(f.departure, dir === 'dep' ? own : undefined);
    arr = normMovement(f.arrival, dir === 'arr' ? own : undefined);
  } else if (f.movement) {
    const ownSide = { ...normMovement(f.movement, own), ...ownInfo(own) };
    const other = { iata: f.movement.airport?.iata, icao: f.movement.airport?.icao, name: f.movement.airport?.name };
    if (dir === 'dep') { dep = ownSide; arr = other; } else { arr = ownSide; dep = other; }
  }
  return {
    number: (f.number || '').replace(/\s+/g, ''),
    callSign: f.callSign,
    airline: { name: f.airline?.name, iata: f.airline?.iata },
    status: f.status || 'Unknown',
    isCargo: f.isCargo,
    codeshareStatus: f.codeshareStatus,
    aircraft: { reg: f.aircraft?.reg, hex: f.aircraft?.modeS?.toLowerCase(), model: f.aircraft?.model, ...(f.aircraft?.reg ? { regSrc: 'AeroDataBox' } : {}) },
    dep, arr,
    location: normLocation(f.location),
    _adb: true,
  };
}
const ownInfo = own => own ? { iata: own.iata, icao: own.icao, name: own.name } : {};


// ---------- tabelloni ufficiali via Cloudflare Worker ----------
// (Fiumicino, Ciampino, Pisa, Firenze, Puglia, Milano, Bologna, Catania, Palermo, Ginevra, Zurigo, Francoforte, Monaco)
export const OFFICIAL_AIRPORTS = {
  PSA: 'Europe/Rome', FLR: 'Europe/Rome', FCO: 'Europe/Rome', CIA: 'Europe/Rome', BRI: 'Europe/Rome', BDS: 'Europe/Rome', FOG: 'Europe/Rome', TAR: 'Europe/Rome',
  MXP: 'Europe/Rome', LIN: 'Europe/Rome', BLQ: 'Europe/Rome', CTA: 'Europe/Rome', PMO: 'Europe/Rome',
  GVA: 'Europe/Zurich', ZRH: 'Europe/Zurich', FRA: 'Europe/Berlin', MUC: 'Europe/Berlin',
  MAD: 'Europe/Madrid', BCN: 'Europe/Madrid', LIS: 'Europe/Lisbon', TRN: 'Europe/Rome', CAG: 'Europe/Rome',
  STN: 'Europe/London', LGW: 'Europe/London', LTN: 'Europe/London', LCY: 'Europe/London', LYS: 'Europe/Paris', BVA: 'Europe/Paris', AMS: 'Europe/Amsterdam', GOA: 'Europe/Rome', VCE: 'Europe/Rome', HKG: 'Asia/Hong_Kong',
  TFS: 'Atlantic/Canary', TFN: 'Atlantic/Canary', LPA: 'Atlantic/Canary', ACE: 'Atlantic/Canary', FUE: 'Atlantic/Canary', VLC: 'Europe/Madrid',
  MAN: 'Europe/London', EDI: 'Europe/London', DUB: 'Europe/Dublin', HAM: 'Europe/Berlin', BER: 'Europe/Berlin', CGN: 'Europe/Berlin',
  ARN: 'Europe/Stockholm', VIE: 'Europe/Vienna', PRG: 'Europe/Prague', BUD: 'Europe/Budapest', WAW: 'Europe/Warsaw', KRK: 'Europe/Warsaw',
  SKG: 'Europe/Athens', CHQ: 'Europe/Athens', LCA: 'Asia/Nicosia', PFO: 'Asia/Nicosia', MLA: 'Europe/Malta', ZAG: 'Europe/Zagreb', DBV: 'Europe/Zagreb', SXB: 'Europe/Paris', BSL: 'Europe/Paris', STR: 'Europe/Berlin',
  CIY: 'Europe/Rome', TPS: 'Europe/Rome', AOI: 'Europe/Rome', TRS: 'Europe/Rome', VRN: 'Europe/Rome', TSF: 'Europe/Rome', SUF: 'Europe/Rome', REG: 'Europe/Rome', CRV: 'Europe/Rome', RMI: 'Europe/Rome',
};
// Da dove arriva il tabellone ufficiale di ogni aeroporto (mostrato nella pagina come fonte)
export const OFFICIAL_SOURCES = {
  PSA: 'pisa-airport.com (Toscana Aeroporti)', FLR: 'firenze-airport.it (Toscana Aeroporti)',
  FCO: 'adr.it (Aeroporti di Roma)', CIA: 'adr.it (Aeroporti di Roma)',
  BRI: 'app Aeroporti di Puglia', BDS: 'app Aeroporti di Puglia', FOG: 'app Aeroporti di Puglia', TAR: 'app Aeroporti di Puglia',
  MXP: 'milanomalpensa-airport.com (SEA)', LIN: 'milanolinate-airport.com (SEA)', BLQ: 'bologna-airport.it',
  CTA: 'aeroporto.catania.it', PMO: 'aeroportodipalermo.it', GVA: 'app Genève Aéroport', ZRH: 'flughafen-zuerich.ch',
  FRA: 'frankfurt-airport.com', MUC: 'munich-airport.de',
  MAD: 'aena.es', BCN: 'aena.es', LIS: 'aeroportolisboa.pt (ANA)', TRN: 'aeroportoditorino.it', CAG: 'sogaer.it',
  STN: 'stanstedairport.com', LGW: 'gatwickairport.com', LTN: 'london-luton.co.uk', LCY: 'londoncityairport.com',
  LYS: 'lyonaeroports.com', BVA: 'aeroportparisbeauvais.com', AMS: 'Schiphol Public Flight API', GOA: 'airport.genova.it', VCE: 'veneziaairport.it', HKG: 'hongkongairport.com (open data)',
  TFS: 'aena.es', TFN: 'aena.es', LPA: 'aena.es', ACE: 'aena.es', FUE: 'aena.es', VLC: 'aena.es', MAN: 'manchesterairport.co.uk',
  HAM: 'hamburg-airport.de', BER: 'ber.berlin-airport.de', ARN: 'swedavia.com', VIE: 'viennaairport.com', PRG: 'prg.aero', DUB: 'dublinairport.com',
  EDI: 'edinburghairport.com', CGN: 'koeln-bonn-airport.de', BUD: 'bud.hu', SKG: 'skg-airport.gr (Fraport Greece)', CHQ: 'chq-airport.gr (Fraport Greece)',
  WAW: 'lotnisko-chopina.pl', KRK: 'krakowairport.pl', LCA: 'hermesairports.com', PFO: 'hermesairports.com', MLA: 'maltairport.com',
  ZAG: 'zagreb-airport.hr', DBV: 'dbv.hr', SXB: 'strasbourg.aeroport.fr', BSL: 'euroairport.com', STR: 'stuttgart-airport.com',
  CIY: 'aeroportodicomiso.eu (SAC, come Catania)', TPS: 'airgest.it', AOI: 'ancona-airport.com', TRS: 'triesteairport.it',
  VRN: 'aeroportoverona.it (SAVE)', TSF: 'trevisoairport.it (SAVE)',
  SUF: 'sacal.it', REG: 'sacal.it', CRV: 'sacal.it', RMI: 'riminiairport.com',
};

export async function getOfficial(iata, nature, workerUrl = getSettings().workerUrl) {
  const base = (workerUrl || '').trim().replace(/\/+$/, '');
  if (!base || !OFFICIAL_AIRPORTS[iata]) return null;
  return cached(`off:${base}:${iata}:${nature}`, 90e3, async () => {
    const r = await fetch(`${base}/board?airport=${iata}&nature=${nature}`);
    if (!r.ok) throw new Error(`Worker: errore ${r.status}`);
    const j = await r.json();
    const list = j.flights || [];
    // fetchedAt resta quello della lettura vera anche quando il Worker risponde dalla sua cache (o dalla copia di riserva di 3 ore)
    const age = { at: Date.parse(j.fetchedAt) || Date.now(), stale: !!j.stale };
    listAge.set(list, age);
    boardAge[`${iata}:${nature}`] = age;
    return list;
  });
}

const tzOffset = (tz, dateStr) => {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date(`${dateStr}T12:00:00Z`));
    const v = p.find(x => x.type === 'timeZoneName')?.value || 'GMT+01:00';
    return v === 'GMT' ? '+00:00' : v.replace('GMT', '');
  } catch { return '+01:00'; }
};

/** Data e ora locali complete "YYYY-MM-DDTHH:MM" → oggetto tempo. */
function localToTime(v, tz) {
  if (!v || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) return null;
  const d = v.slice(0, 10), hm = v.slice(11, 16), o = tzOffset(tz, d);
  return { local: `${d} ${hm}${o}`, utc: new Date(`${d}T${hm}:00${o}`).toISOString() };
}

/** Orario ufficiale "HH:MM" → oggetto tempo, nello stesso giorno dell'orario programmato (o il giorno dopo). */
function clockToTime(hhmm, ref, tz) {
  if (!hhmm || !ref?.local) return null;
  const date = ref.local.slice(0, 10), refHM = ref.local.slice(11, 16);
  let d = date;
  const mins = s => +s.slice(0, 2) * 60 + +s.slice(3, 5);
  if (mins(hhmm) - mins(refHM) < -12 * 60) d = isoDate(new Date(new Date(`${date}T12:00:00`).getTime() + 86400e3));
  else if (mins(hhmm) - mins(refHM) > 12 * 60) d = isoDate(new Date(new Date(`${date}T12:00:00`).getTime() - 86400e3));
  const o = tzOffset(tz, d);
  return { local: `${d} ${hhmm}${o}`, utc: new Date(`${d}T${hhmm}:00${o}`).toISOString() };
}

function mapStatus(t) {
  t = (t || '').toLowerCase();
  if (!t) return null;
  if (/cancel|annul|soppress/.test(t)) return 'Canceled';
  if (/dirott|divert|dérout/.test(t)) return 'Diverted';
  if (/atterr|landed|arrived|arrivato|atterri/.test(t)) return 'Arrived';
  if (/in arrivo|avvicin|approach/.test(t)) return 'Approaching';
  if (/in volo|en ?route|airborne|flying|en vol/.test(t)) return 'EnRoute';
  if (/decoll|partito|departed|parti|airborne|take ?off/.test(t)) return 'Departed';
  if (/chius|closed|fermé|ferme/.test(t)) return 'GateClosed';
  if (/imbarco|boarding|embarq|ultima chiamata|gate aperto|last call/.test(t)) return 'Boarding';
  if (/ritard|delay|retard/.test(t)) return 'Delayed';
  if (/check/.test(t)) return 'CheckIn';
  return null;
}

/** Arricchisce i voli AeroDataBox con i dati ufficiali dell'aeroporto (gate, orari stimati, stato, marche). */
function mergeOfficial(flights, official, sideKey, iata, used = null) {
  if (!official?.length) return flights;
  const tz = OFFICIAL_AIRPORTS[iata];
  // stessa sigla in giorni diversi (alcuni tabelloni coprono più giorni): scelgo la riga con l'orario
  // programmato più vicino, entro 12 ore, altrimenti non abbino
  const byNum = new Map();
  for (const o of official) for (const n of [o.number, ...(o.codeshare || [])]) { if (!byNum.has(n)) byNum.set(n, []); byNum.get(n).push(o); }
  const offMs = o => o.schedDate ? Date.parse(`${o.schedDate.slice(0, 10)}T${o.schedDate.slice(11, 16)}:00${tzOffset(tz, o.schedDate.slice(0, 10))}`) : NaN;
  const pick = (rows, ref) => {
    if (!rows?.length) return null;
    const t = Date.parse(ref?.utc || '');
    if (isNaN(t)) return rows.length === 1 ? rows[0] : null;
    let best = null, bd = 12 * 3600e3;
    for (const o of rows) { const d = Math.abs(offMs(o) - t); if (isNaN(d) ? rows.length === 1 && !best : d <= bd) { best = o; if (!isNaN(d)) bd = d; } }
    return best;
  };
  for (const f of flights) {
    const side = f[sideKey];
    if (!side || side.iata !== iata) continue;
    const o = pick(byNum.get(f.number), side.sched) || (f.codeshares || []).map(n => pick(byNum.get(n), side.sched)).find(Boolean);
    if (!o) continue;
    used?.add(o);
    // orario programmato mancante (volo preso dal tabellone dell'altro aeroporto, che indica solo il suo lato)
    if (!side.sched && o.schedDate) side.sched = localToTime(o.schedDate, tz);
    if (o.gate) side.gate = o.gate;
    if (o.checkin) side.checkIn = o.checkin;
    if (o.belt) side.belt = o.belt;
    if (o.terminal && !side.terminal) side.terminal = o.terminal;
    const est = localToTime(o.estAt, tz) || clockToTime(o.est, side.sched, tz);
    if (est) side.revised = est;
    let act = localToTime(o.actualAt, tz) || clockToTime(o.actual, side.sched, tz);
    // un orario "effettivo" nel futuro è in realtà una stima (es. adr.it mette l'ETA dei voli in volo nel campo effettivo)
    const future = act && Date.parse(act.utc) > Date.now() + 2 * 60e3;
    if (future) { side.revised = act; act = null; }
    if (act) side.actual = act;
    const st = mapStatus(o.status);
    if (st && !(st === 'Delayed' && ['Departed', 'EnRoute', 'Approaching', 'Arrived'].includes(f.status))) f.status = st;
    if (sideKey === 'arr' && act && f.status !== 'Canceled') f.status = 'Arrived';
    if (o.reg && o.reg.replace(/-/g, '') !== (f.aircraft?.reg || '').replace(/-/g, '')) f.aircraft = { ...f.aircraft, reg: o.reg, regSrc: `tabellone ufficiale di ${iata}`, hex: f.aircraft?.reg ? undefined : f.aircraft?.hex, model: f.aircraft?.model || o.type };
    else if (o.type && !f.aircraft?.model) f.aircraft = { ...f.aircraft, model: o.type };
    side.officialStatus = o.status || null;
    side._off = iata;
    const age = listAge.get(official);
    if (age) { side._offAt = age.at; side._offStale = age.stale || age.snap || false; }
    f._official = true;
  }
  return flights;
}

// Esito dell'ultima lettura del tabellone ufficiale, per mostrarlo sotto il tabellone
export const officialInfo = {};
async function withOfficial(flights, iata, nature, window = true) {
  const k = `${iata}:${nature}`;
  try {
    if (!(getSettings().workerUrl || '').trim()) { officialInfo[k] = { error: 'indirizzo del Worker non impostato in Impostazioni' }; return flights; }
    const off = await getOfficial(iata, nature);
    const used = new Set(), sideKey = nature === 'D' ? 'dep' : 'arr';
    mergeOfficial(flights, off, sideKey, iata, used);
    const matched = flights.filter(f => f._official).length;
    // voli del tabellone ufficiale che AeroDataBox non ha: li aggiungo (salvo doppioni con un'altra sigla)
    let added = 0;
    if (window && off?.length) {
      const otherKey = sideKey === 'dep' ? 'arr' : 'dep';
      // unisco prima i dati ufficiali (orario stimato) e poi filtro: un volo molto in ritardo resta nella finestra
      const cand = officialFlights(off.filter(o => !used.has(o)), iata, nature);
      mergeOfficial(cand, off, sideKey, iata);
      const extra = cand.filter(f => inWindow(f)).filter(x => !flights.some(f => {
        if (f[sideKey]?.sched?.utc !== x[sideKey].sched.utc) return false;
        const a = f[otherKey] || {}, b = x[otherKey] || {};
        if (a.iata && b.iata) return a.iata === b.iata;
        const n = v => (v || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 4);
        return !b.name || !a.name || n(a.name) === n(b.name);
      }));
      flights.push(...extra);
      added = extra.length;
      flights.sort((a, b) => Date.parse(a[sideKey]?.sched?.utc || 0) - Date.parse(b[sideKey]?.sched?.utc || 0));
    }
    officialInfo[k] = { count: off?.length || 0, matched, added };
    return flights;
  } catch (e) {
    officialInfo[k] = { error: String(e.message || e) };
    return flights;
  }
}

async function enrichLegs(legs) {
  for (const iata of new Set(legs.flatMap(l => [l.dep?.iata, l.arr?.iata]).filter(c => OFFICIAL_AIRPORTS[c]))) {
    await withOfficial(legs, iata, 'D', false);
    await withOfficial(legs, iata, 'A', false);
  }
  return legs;
}

/** Aggiorna stato e orari di una tratta dai tabelloni ufficiali dei suoi due aeroporti (lettura dal Worker,
 *  in cache 90 s: nessuna unità AeroDataBox). Serve al riquadro del volo precedente, preso spesso dal solo
 *  tabellone arrivi (senza orario di partenza né stato finché non atterra): il tabellone partenze dell'altro
 *  aeroporto dice quando è decollato. */
export async function refreshLegOfficial(leg) {
  if (!leg || isDemo() || !(getSettings().workerUrl || '').trim()) return leg;
  await enrichLegs([leg]).catch(() => null);
  const ended = ['Arrived', 'Canceled', 'Diverted'].includes(leg.status);
  if (!ended && leg.arr?.actual && Date.parse(leg.arr.actual.utc) <= Date.now()) leg.status = 'Arrived';
  else if (!ended && leg.dep?.actual && Date.parse(leg.dep.actual.utc) <= Date.now() && !AIRBORNE.includes(leg.status)) leg.status = 'Departed';
  return leg;
}

/** Verifica il Worker con il tabellone partenze di Pisa. */
export async function testWorker(url) {
  const r = await getOfficial('PSA', 'D', url);
  return r?.length || 0;
}

// ---------- API pubblica ----------

/** Tabellone: { departures: [...], arrivals: [...] } da 2h fa a 10h avanti.
 *  AeroDataBox si aggiorna al massimo ogni 30 minuti (3 ore dove c'è il tabellone ufficiale); gate, orari e stato ufficiali ogni 90 secondi.
 *  Se AeroDataBox non risponde (es. quota finita) e l'aeroporto ha il tabellone ufficiale, uso solo quello. */
export async function getBoard(iata, opts = {}) {
  iata = iata.toUpperCase();
  if (isDemo()) { const b = await demo.board(iata); return { departures: mergeCodeshares(b.departures, 'dep'), arrivals: mergeCodeshares(b.arrivals, 'arr') }; }
  let base, degraded = null;
  const q = 'offsetMinutes=-120&durationMinutes=720&withLeg=true&direction=Both&withCancelled=true&withCodeshared=false&withCargo=false&withPrivate=false';
  const adbPath = `/flights/airports/iata/${iata}?${q}`;
  try {
    base = await cached(`board:${iata}`, 60e3, async () => {
      // con il tabellone ufficiale (orari, gate e stato ogni 90 s) AeroDataBox serve solo a completare (marche, aereo,
      // codeshare): basta ogni 3 ore (v4.28, prima 30 min); senza tabellone ufficiale ogni 30 minuti (prima 15)
      const data = await adbCached(adbPath, (OFFICIAL_AIRPORTS[iata] ? 180 : 30) * 60e3, { fg: opts.fg });
      const own = { iata, ...(airportByIata(iata) || {}) };
      return { departures: (data?.departures || []).map(f => normFlight(f, 'dep', own)), arrivals: (data?.arrivals || []).map(f => normFlight(f, 'arr', own)) };
    });
  } catch (e) {
    if (!OFFICIAL_AIRPORTS[iata] || !(getSettings().workerUrl || '').trim()) throw e;
    degraded = e.message || String(e);
    base = { departures: [], arrivals: [] };
  }
  const departures = structuredClone(base.departures), arrivals = structuredClone(base.arrivals);
  if (OFFICIAL_AIRPORTS[iata]) {
    if (degraded) {
      let [d, a] = await Promise.all([officialOnly(iata, 'D'), officialOnly(iata, 'A')]);
      if (!d.length && !a.length) {
        // il sito ufficiale a volte risponde vuoto o va in errore per qualche secondo: riprovo una volta
        const base = (getSettings().workerUrl || '').trim().replace(/\/+$/, '');
        for (const n of ['D', 'A']) cache.delete(`off:${base}:${iata}:${n}`);
        await new Promise(r => setTimeout(r, 1500));
        [d, a] = await Promise.all([officialOnly(iata, 'D'), officialOnly(iata, 'A')]);
      }
      if (!d.length && !a.length) {
        // ultima copia salvata dal Worker (istantanee del tabellone ufficiale di oggi)
        const day = localDay(Date.now(), OFFICIAL_AIRPORTS[iata]);
        const snap = async n => { const off = await getSnap(iata, n, day); if (listAge.get(off)) boardAge[`${iata}:${n}`] = listAge.get(off); let fl = officialFlights(off, iata, n); mergeOfficial(fl, off, n === 'D' ? 'dep' : 'arr', iata); fl = fl.filter(f => inWindow(f)); return fl.sort((x, y) => Date.parse((x.dep.sched || x.arr.sched).utc) - Date.parse((y.dep.sched || y.arr.sched).utc)); };
        [d, a] = await Promise.all([snap('D'), snap('A')]);
        if (d.length || a.length) degraded += ' · il sito ufficiale non risponde ora: mostro l’ultima copia salvata dal Worker';
      }
      // il sito ha risposto con dei voli, ma nessuno nella finestra (es. di notte): tabellone vuoto, non un errore
      const answered = ['D', 'A'].some(n => officialInfo[`${iata}:${n}`]?.count > 0);
      if (!d.length && !a.length && !answered) {
        const why = officialInfo[`${iata}:D`]?.error || officialInfo[`${iata}:A`]?.error || 'nessun volo ricevuto';
        throw new Error(`${degraded} · Il sito ufficiale di questo aeroporto non ha risposto (${why}): riprova fra un minuto.`);
      }
      keepLate(iata, 'dep', d); keepLate(iata, 'arr', a);
      return { departures: mergeCodeshares(d, 'dep'), arrivals: mergeCodeshares(a, 'arr'), degraded };
    }
    await Promise.all([withOfficial(departures, iata, 'D'), withOfficial(arrivals, iata, 'A')]);
  }
  keepLate(iata, 'dep', departures); keepLate(iata, 'arr', arrivals);
  return { departures: mergeCodeshares(departures, 'dep'), arrivals: mergeCodeshares(arrivals, 'arr'), adbAt: adbAge(adbPath) };
}

/** Accorpa i voli in code sharing: stesso orario programmato e stessa destinazione/provenienza diventano
 *  una riga sola, col numero del vettore che opera il volo e le altre sigle in `codeshares`. */
const withMkt = f => (f._mkt?.length && !f.codeshares ? { ...f, codeshares: f._mkt.filter(n => n !== f.number) } : f);
export function mergeCodeshares(list, dir) {
  const groups = new Map(), out = [];
  for (const f of list) {
    const own = dir === 'dep' ? f.dep : f.arr, other = dir === 'dep' ? f.arr : f.dep;
    const where = other?.iata || (other?.name || '').toLowerCase();
    const t = own?.sched?.utc;
    if (!t || !where) { out.push(withMkt(f)); continue; }
    const k = `${t}|${where}`;
    let g = groups.get(k);
    if (!g) { g = []; groups.set(k, g); out.push(g); }
    g.push(f);
  }
  const clash = (a, b) => (a && b && a !== b);
  return out.flatMap(g => {
    if (!Array.isArray(g)) return [g];
    if (g.length === 1) return [withMkt(g[0])];
    // sottogruppi: due voli con gate o marche diverse sono voli distinti, non codeshare
    const subs = [];
    for (const f of g) {
      const side = dir === 'dep' ? f.dep : f.arr;
      const s = subs.find(s => s.every(x => { const xs = dir === 'dep' ? x.dep : x.arr; return !clash(xs?.gate, side?.gate) && !clash(x.aircraft?.reg, f.aircraft?.reg); }));
      if (s) s.push(f); else subs.push([f]);
    }
    return subs.map(s => {
      if (s.length === 1) return withMkt(s[0]);
      const score = f => (s.some(x => x._opBy === f.number) ? 4 : 0) + (f.codeshareStatus === 'IsOperator' ? 4 : 0)
        + ((f._mkt || []).some(n => s.some(x => x.number === n)) ? 4 : 0) + (f._opBy && f._opBy !== f.number ? -2 : 0)
        + (f.aircraft?.reg ? 1 : 0) + (f._official ? 1 : 0);
      const main = s.reduce((a, b) => (score(b) > score(a) ? b : a));
      const others = [...new Set([...s.filter(f => f !== main).map(f => f.number), ...(main._mkt || []), ...(main.codeshares || [])])].filter(n => n !== main.number);
      return { ...main, codeshares: others };
    });
  });
}

const CITY_ALIASES = { ROME: 'Roma', MILAN: 'Milano', NAPLES: 'Napoli', FLORENCE: 'Firenze', VENICE: 'Venezia', TURIN: 'Torino', GENOA: 'Genova', LISBON: 'Lisbona', LISBOA: 'Lisbona', COPENHAGEN: 'Copenaghen', MUNICH: 'Monaco di Baviera', ATHENS: 'Atene', BRUSSELS: 'Bruxelles', GENEVA: 'Ginevra', GENEVE: 'Ginevra', ZURICH: 'Zurigo', VIENNA: 'Vienna', WARSAW: 'Varsavia', PRAGUE: 'Praga', SEVILLE: 'Siviglia', CORK: 'Cork' };
function cityToIata(city) {
  if (!city) return null;
  const c = String(city).trim().toUpperCase();
  return iataByCityName(CITY_ALIASES[c] || city) || iataByCityName(city);
}

/** Voli (formato dell'app) costruiti dalle righe del tabellone ufficiale. */
function officialFlights(off, iata, nature) {
  const tz = OFFICIAL_AIRPORTS[iata], own = { iata, ...(airportByIata(iata) || {}) };
  return (off || []).filter(o => o.schedDate && o.number).map(o => {
    const d = o.schedDate.slice(0, 10), hm = o.schedDate.slice(11, 16), z = tzOffset(tz, d);
    const sched = { local: `${d} ${hm}${z}`, utc: new Date(`${d}T${hm}:00${z}`).toISOString() };
    const mine = { iata, icao: own.icao, name: own.name, sched };
    // alcuni tabelloni (es. Ginevra) danno solo il nome della città: provo a ricavare il codice dal database locale (solo se univoco)
    const cityCode = o.cityCode || cityToIata(o.city);
    const ap = cityCode ? airportByIata(cityCode) : null;
    const other = { iata: cityCode || null, name: ap?.name || (o.city ? o.city.toLowerCase().replace(/(^|[\s-])\S/g, c => c.toUpperCase()) : null) };
    return {
      number: o.number, airline: { name: o.airline || null, iata: o.number.slice(0, 2) }, status: 'Expected', aircraft: { reg: o.reg || null, model: o.type || null, ...(o.reg ? { regSrc: `tabellone ufficiale di ${iata}` } : {}) },
      dep: nature === 'D' ? mine : other, arr: nature === 'D' ? other : mine, _officialOnly: true,
      // Aeroporti di Roma: una riga per sigla, "Operato da" indica il vettore; gli altri: la riga del vettore elenca le altre sigle
      ...(['FCO', 'CIA'].includes(iata) ? { _opBy: o.codeshare?.[0] } : { _mkt: o.codeshare || [] }),
    };
  });
}
// finestra del tabellone (da 2 ore fa a 10 ore avanti): conta anche l'orario stimato o effettivo, così un volo
// molto in ritardo non esce dal tabellone finché non è partito/arrivato da più di 2 ore
const effMs = s => Date.parse(s?.actual?.utc || s?.revised?.utc || s?.sched?.utc || '');
const inWindow = (f, sideKey) => {
  const s = sideKey ? f[sideKey] : f.dep?.sched ? f.dep : f.arr, t = Date.parse(s?.sched?.utc || ''), e = effMs(s) || t, now = Date.now();
  return Math.max(t, e) > now - 2 * 3600e3 && Math.min(t, e) < now + 10 * 3600e3;
};

/** Voli molto in ritardo: AeroDataBox chiede i voli per orario programmato (da 2 ore fa), quindi un volo
 *  in forte ritardo sparisce dalla risposta prima di partire. Li ricordo in questo browser e li rimetto nel
 *  tabellone, con l'ultimo dato ricevuto, finché l'orario stimato o effettivo resta nella finestra. */
const LATE_KEEP_MIN = 30;
function keepLate(iata, sideKey, list) {
  const k = `late:${iata}:${sideKey}`, now = Date.now();
  const id = f => `${f.number}|${f[sideKey]?.sched?.utc}`;
  const have = new Set(list.map(id));
  const back = (pget(k, 24 * 3600e3) || []).filter(f => !have.has(id(f)) && inWindow(f, sideKey));
  if (back.length) {
    list.push(...back);
    list.sort((a, b) => Date.parse(a[sideKey]?.sched?.utc || 0) - Date.parse(b[sideKey]?.sched?.utc || 0));
  }
  const late = list.filter(f => {
    const s = f[sideKey], t = Date.parse(s?.sched?.utc || '');
    return f.status !== 'Canceled' && (effMs(s) - t) / 60e3 >= LATE_KEEP_MIN;
  }).map(f => (f._seenAt ? f : { ...f, _seenAt: now }));
  pput(k, late);
}

/** Tabellone costruito solo dai dati ufficiali dell'aeroporto (senza AeroDataBox). */
async function officialOnly(iata, nature, window = true) {
  const k = `${iata}:${nature}`;
  let off;
  try { off = await getOfficial(iata, nature); } catch (e) { officialInfo[k] = { error: String(e.message || e) }; return []; }
  let flights = officialFlights(off, iata, nature);
  mergeOfficial(flights, off, nature === 'D' ? 'dep' : 'arr', iata);
  if (window) flights = flights.filter(f => inWindow(f));
  if (window) officialInfo[k] = { count: off.length, matched: 0, added: flights.length, only: true };
  return flights.sort((a, b) => Date.parse((a.dep.sched || a.arr.sched).utc) - Date.parse((b.dep.sched || b.arr.sched).utc));
}

/** Tabellone vuoto nella finestra (da 2 ore fa a 10 ore avanti): dal tabellone ufficiale completo (già in cache)
 *  gli ultimi voli prima della finestra, il primo dopo, e fin dove arriva il tabellone ufficiale. */
export async function boardContext(iata, nature) {
  iata = iata.toUpperCase();
  const tz = OFFICIAL_AIRPORTS[iata];
  if (isDemo() || !tz || !(getSettings().workerUrl || '').trim()) return null;
  const all = await officialOnly(iata, nature, false);
  const k = nature === 'D' ? 'dep' : 'arr', now = Date.now();
  const t = f => effMs(f[k]) || Date.parse(f[k].sched.utc);
  const sorted = all.filter(f => t(f)).sort((a, b) => t(a) - t(b));
  return {
    earlier: sorted.filter(f => t(f) <= now - 2 * 3600e3),
    later: sorted.filter(f => t(f) >= now + 10 * 3600e3),
    lastDay: all.map(f => f[k].sched.local.slice(0, 10)).sort().pop() || null,
    today: localDay(now, tz),
  };
}

// ---------- FlightAware AeroAPI via Worker (riserva quando AeroDataBox non risponde) ----------
// La chiave FlightAware è un segreto del Worker. Il Worker tiene le risposte in cache 10 minuti e ha un limite
// mensile di richieste; qui tengo le risposte per 10 minuti anche nel browser.
async function faGet(params) {
  const base = (getSettings().workerUrl || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  const q = new URLSearchParams(params).toString();
  // _faAt: quando il browser ha avuto la risposta (il Worker può averla in cache da qualche minuto in più)
  const stampFa = (j, t) => { for (const f of [...(j?.flights || []), ...(j?.inbound ? [j.inbound] : [])]) f._faAt = t; return j; };
  const hit = await pgetA(`fa:${q}`, 10 * 60e3);
  if (hit !== undefined) return stampFa(hit.v, hit.t);
  const r = await fetch(`${base}/fa?${q}`).catch(() => null);
  if (!r?.ok) return null; // 501 = FlightAware non configurato, 429 = limite mensile
  const j = await r.json().catch(() => null);
  if (j) { pput(`fa:${q}`, j); if (!params.days) learnRegs([...(j.flights || []), ...(j.inbound ? [j.inbound] : [])]); }
  return stampFa(j, Date.now());
}
const withCoords = legs => {
  for (const l of legs) for (const s of [l.dep, l.arr]) {
    const ap = s?.iata && airportByIata(s.iata);
    if (ap) Object.assign(s, { name: s.name || ap.name, lat: ap.lat, lon: ap.lon });
  }
  return legs;
};
export async function faFlight(number, date, inbound = false) {
  const j = await faGet({ ident: number, date, ...(inbound ? { inbound: 1 } : {}) });
  return j && { flights: withCoords(j.flights || []), inbound: j.inbound ? withCoords([j.inbound])[0] : null };
}
async function faByReg(reg, date) {
  const j = await faGet({ reg, date });
  return j ? withCoords(j.flights || []) : null;
}

/**
 * Storia di un aereo: i voli degli ultimi `days` giorni (e quelli già programmati per domani), dal più recente.
 * Una sola richiesta a FlightAware tramite il Worker, tenuta in cache un'ora. Restituisce { flights, source } o null.
 */
export async function getRegHistory(reg, days = 7) {
  if (isDemo()) {
    const out = [];
    for (let d = 0; d < Math.min(days, 3); d++) out.push(...await demo.byReg(reg, isoDate(new Date(Date.now() - d * 86400e3))));
    return { flights: out.reverse(), source: 'demo' };
  }
  const hit = (await pgetA(`hist:${reg}:${days}`, 60 * 60e3))?.v;
  if (hit !== undefined) return hit;
  const j = await faGet({ reg, days });
  if (!j?.flights) return null;
  const out = { flights: withCoords(j.flights), source: j.source || 'FlightAware' };
  pput(`hist:${reg}:${days}`, out);
  return out;
}

/** Tutte le tratte di un volo in una data (YYYY-MM-DD). */
export async function getFlight(number, date, depHint, opts = {}) {
  number = number.toUpperCase().replace(/\s+/g, '');
  if (isDemo()) return demo.flight(number, date);
  try {
    const path = `/flights/number/${encodeURIComponent(number)}/${date}?withAircraftImage=false&withLocation=true`;
    const legs = await cached(`flight:${number}:${date}`, 60e3, async () => {
      const data = await adbCached(path, flightTtl, { fg: opts.fg });
      return enrichLegs((data || []).map(f => normFlight(f)));
    });
    legs.forEach(l => { l._adbAt = adbAge(path); });
    return legs;
  } catch (e) {
    // AeroDataBox non disponibile: provo FlightAware (non per gli aggiornamenti automatici fermati dal tetto
    // giornaliero, per non spostare il consumo sul credito FlightAware), poi i tabelloni ufficiali
    const fa = e.budget && !opts.fg && bgDepth > 0 ? null : await faFlight(number, date).catch(() => null);
    if (fa?.flights.length) {
      const legs = await enrichLegs(fa.flights).catch(() => fa.flights);
      legs.forEach(l => { l._degraded = e.message || String(e); });
      return legs;
    }
    // (una copia vecchia fino a 3 giorni, se c'era, l'ha già data adbCached)
    const legs = await officialFlight(number, date, depHint).catch(() => []);
    if (!legs.length) throw e;
    legs.forEach(l => { l._degraded = e.message || String(e); });
    return legs;
  }
}

// Sigle equivalenti di un numero di volo: ICAO → IATA per le compagnie più comuni, e il gruppo easyJet
// (U2 / DS easyJet Switzerland / EC easyJet Europe usano gli stessi numeri: U21570 = DS1570 = EZS1570).
const ICAO_IATA = { EZY: 'U2', EZS: 'DS', EJU: 'EC', RYR: 'FR', RUK: 'RK', WZZ: 'W6', WMT: 'W4', DLH: 'LH', ITY: 'AZ', BAW: 'BA', AFR: 'AF', KLM: 'KL', SWR: 'LX', VLG: 'VY', EWG: 'EW', TRA: 'HV', NAX: 'DY', NOZ: 'DY', AUA: 'OS', BEL: 'SN', IBE: 'IB', TAP: 'TP', SAS: 'SK', THY: 'TK', PGT: 'PC', AEE: 'A3', VOE: 'V7', ENT: 'E4' };
const SAME_NUMBERS = [['U2', 'DS', 'EC']];
export function numberAliases(n) {
  n = String(n || '').toUpperCase().replace(/\s+/g, '');
  const m = /^([A-Z]{3}|[A-Z0-9]{2})(\d+[A-Z]?)$/.exec(n);
  if (!m) return [n];
  const code = m[1].length === 3 ? ICAO_IATA[m[1]] || m[1] : m[1], digits = m[2].replace(/^0+(?=\d)/, '');
  const group = SAME_NUMBERS.find(g => g.includes(code)) || [code];
  return [...new Set([n, ...group.map(c => c + digits)])];
}

/** Ricostruisce un volo dai tabelloni ufficiali (partenza e, se c'è, arrivo). */
async function officialFlight(number, date, depHint) {
  if (!(getSettings().workerUrl || '').trim()) return [];
  const codes = Object.keys(OFFICIAL_AIRPORTS);
  const depCodes = depHint && OFFICIAL_AIRPORTS[depHint] ? [depHint] : codes;
  const sameDay = f => (f.dep.sched || f.arr.sched)?.local?.slice(0, 10) === date;
  // v4.30: il tabellone può avere il volo con un'altra sigla (codeshare, ICAO invece di IATA, easyJet U2/DS/EC)
  const nums = numberAliases(number);
  const isIt = f => [f.number, ...(f._mkt || []), ...(f.codeshares || []), f._opBy].some(n => n && numberAliases(n).some(x => nums.includes(x)));
  let leg = null;
  for (const c of depCodes) {
    leg = (await officialOnly(c, 'D', false)).find(f => isIt(f) && sameDay(f));
    if (leg) break;
  }
  // arrivo: completo con il tabellone arrivi ufficiale della destinazione, se disponibile
  const arrCodes = leg ? (OFFICIAL_AIRPORTS[leg.arr.iata] ? [leg.arr.iata] : []) : codes;
  for (const c of arrCodes) {
    const a = (await officialOnly(c, 'A', false)).find(f => isIt(f) && (!leg || !f.dep.iata || f.dep.iata === leg.dep.iata));
    if (!a) continue;
    if (leg) leg.arr = { ...leg.arr, ...a.arr };
    else if (sameDay(a)) leg = a;
    break;
  }
  if (!leg) return [];
  for (const side of [leg.dep, leg.arr]) {
    const ap = airportByIata(side.iata);
    if (ap) Object.assign(side, { name: side.name || ap.name, lat: ap.lat, lon: ap.lon });
  }
  return [leg];
}


/** Voli effettuati da un aeromobile (marche) in una data. */
export async function getFlightsByReg(reg, date, opts = {}) {
  if (isDemo()) return demo.byReg(reg, date);
  return cached(`reg:${reg}:${date}`, 60e3, async () => {
    try {
      const path = `/flights/reg/${encodeURIComponent(reg)}/${date}?withAircraftImage=false&withLocation=true`;
      const data = await adbCached(path, () => date < isoDate(new Date()) ? 24 * 3600e3 : 60 * 60e3, { fg: opts.fg });
      const at = adbAge(path);
      return (data || []).map(f => ({ ...normFlight(f), _adbAt: at }));
    } catch (e) {
      // AeroDataBox non disponibile: voli dell'aereo da FlightAware
      const legs = await faByReg(reg, date).catch(() => null);
      if (legs?.length) return legs;
      throw e;
    }
  });
}

/**
 * Tratte di un aereo lette dai tabelloni ufficiali che riportano le marche.
 * Parte dagli aeroporti già noti (seed) e segue l'aereo di scalo in scalo: dal tabellone partenze
 * scopre la destinazione, dal tabellone arrivi la provenienza, e così via (al massimo `maxBoards` aeroporti).
 * Restituisce { legs, boards } con le tratte (formato dell'app, _officialOnly) e gli aeroporti consultati.
 */
export async function officialByReg(reg, date, seed = [], maxBoards = 8) {
  const out = { legs: [], boards: [] };
  if (isDemo() || !(getSettings().workerUrl || '').trim()) return out;
  const norm = r => String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const want = norm(reg);
  const day0 = Date.parse(`${date}T00:00:00`) - 3 * 3600e3, day1 = day0 + 30 * 3600e3;
  const inDay = f => { const t = Date.parse((f.dep.sched || f.arr.sched)?.utc || ''); return t >= day0 && t < day1; };
  const seen = new Set();
  let queue = [...new Set(seed)].filter(c => OFFICIAL_AIRPORTS[c]);
  while (queue.length && out.boards.length < maxBoards) {
    const batch = queue.slice(0, maxBoards - out.boards.length);
    batch.forEach(c => seen.add(c));
    const found = await Promise.all(batch.map(async c => {
      const [d, a] = await Promise.all([officialOnly(c, 'D', false).catch(() => []), officialOnly(c, 'A', false).catch(() => [])]);
      return [...d, ...a].filter(f => norm(f.aircraft?.reg) === want && inDay(f));
    }));
    out.boards.push(...batch);
    const next = new Set();
    for (const f of found.flat()) {
      // la stessa tratta letta sia alla partenza sia all'arrivo: unisco i due lati
      const g = out.legs.find(x => x.number === f.number && x.dep.iata === f.dep.iata && x.arr.iata === f.arr.iata);
      if (g) { for (const k of ['dep', 'arr']) if (f[k]._off) g[k] = { ...g[k], ...f[k] }; if ((f.status === 'Arrived') || g.status === 'Expected') g.status = f.status; }
      else out.legs.push(f);
      for (const c of [f.dep.iata, f.arr.iata]) if (c && OFFICIAL_AIRPORTS[c] && !seen.has(c)) next.add(c);
    }
    queue = [...queue.slice(batch.length), ...next].filter(c => !seen.has(c));
  }
  for (const l of out.legs) for (const side of [l.dep, l.arr]) {
    const ap = airportByIata(side.iata);
    if (ap && side.lat == null) Object.assign(side, { name: side.name || ap.name, lat: ap.lat, lon: ap.lon });
  }
  return out;
}

/** Codice ICAO24 (hex) di un aereo dalle marche: rete ADS-B se è in volo, altrimenti il database pubblico hexdb.io. */
export async function hexOfReg(reg) {
  if (isDemo() || !reg) return null;
  return cached(`hex:${reg}`, 7 * 86400e3, async () => {
    const live = await liveByReg(reg);
    if (live?.hex) return live.hex;
    try {
      const r = await fetch(`https://hexdb.io/reg-hex?reg=${encodeURIComponent(reg)}`);
      const t = r.ok ? (await r.text()).trim().toLowerCase() : '';
      return /^[0-9a-f]{6}$/.test(t) ? t : null;
    } catch { return null; }
  });
}

let traceVia = null; // 'direct' o 'worker': la strada che ha funzionato, per non riprovare quella che fallisce
/**
 * Percorso realmente volato da un aereo (ICAO24) secondo la rete ADS-B adsb.lol (ultime ~24 ore).
 * Prova il file pubblico direttamente dal browser, altrimenti passa dal Worker (/trace).
 * Restituisce { points: [{ t, lat, lon, alt, gs, track, ground, newLeg }], source } o null.
 */
export async function getTrace(hex) {
  if (isDemo() || !hex) return null;
  hex = hex.toLowerCase();
  return cached(`trace:${hex}`, 60e3, async () => {
    const worker = (getSettings().workerUrl || '').trim().replace(/\/+$/, '');
    if (traceVia !== 'worker') {
      try {
        const r = await fetch(`https://globe.adsb.lol/data/traces/${hex.slice(-2)}/trace_full_${hex}.json`);
        if (r.ok) {
          const t = await r.json();
          traceVia = 'direct';
          return { source: 'adsb.lol', points: (t.trace || []).filter(p => p[1] != null).map(p => ({ t: (t.timestamp + p[0]) * 1000, lat: p[1], lon: p[2], alt: p[3] === 'ground' ? 0 : p[3], ground: p[3] === 'ground', gs: p[4], track: p[5], newLeg: !!(p[6] & 2) })) };
        }
        if (r.status === 404) return { source: 'adsb.lol', points: [] };
      } catch { /* probabilmente CORS: provo dal Worker */ }
      if (worker) traceVia = 'worker';
    }
    if (!worker) return null;
    try {
      const r = await fetch(`${worker}/trace?hex=${hex}`);
      if (!r.ok) return null;
      const t = await r.json();
      return { source: 'adsb.lol (via Worker)', points: (t.points || []).map(p => ({ t: p[0] * 1000, lat: p[1], lon: p[2], alt: p[3] ?? 0, ground: p[3] == null, gs: p[4], track: p[5], newLeg: !!p[6] })) };
    } catch { return null; }
  });
}

/** Coordinate di un aeroporto (db locale, altrimenti API). */
export async function getAirportInfo(iata) {
  const local = airportByIata(iata);
  if (local || isDemo()) return local || null;
  return cached(`ap:${iata}`, 24 * 3600e3, async () => {
    const a = await adbCached(`/airports/iata/${iata}`, 30 * 86400e3);
    return a && { iata, icao: a.icao, name: a.shortName || a.fullName, city: a.municipalityName, lat: a.location?.lat, lon: a.location?.lon };
  }).catch(() => null);
}

/**
 * Trova la tratta precedente dello stesso aeromobile (l'aereo "in arrivo" che farà il volo).
 * Restituisce { inbound, method, reason }:
 *  - method 'reg'   = certo, stesso aeromobile (marche)
 *  - method 'guess' = stima: la compagnia non ha indicato l'aereo, si usa il volo della stessa
 *                     compagnia che arriva dalla destinazione poco prima (tipico delle low cost,
 *                     che fanno andata e ritorno con lo stesso aereo)
 */
export async function getInbound(flight, depth = 0, opts = {}) {
  const depSide = flight.dep || {};
  const depUtc = (depSide.revised || depSide.sched)?.utc && new Date((depSide.revised || depSide.sched).utc);
  if (!depUtc) return { inbound: null, reason: 'Orario di partenza non disponibile.' };

  // 1) marche dell'aereo: dal volo, oppure dal tabellone dell'aeroporto (a volte è più aggiornato)
  let reg = flight.aircraft?.reg;
  let board = null;
  const loadBoard = async () => {
    if (board || !depSide.iata) return board;
    const near = Math.abs(depUtc - Date.now()) < 10 * 3600e3; // il tabellone copre da -2h a +10h
    if (near) board = await getBoard(depSide.iata).catch(() => null);
    return board;
  };
  if (!reg && await loadBoard()) {
    const same = board.departures.find(d => d.number === flight.number);
    if (same?.aircraft?.reg) { reg = same.aircraft.reg; flight.aircraft = { ...flight.aircraft, ...same.aircraft }; }
  }

  const byRegPath = async () => {
    const d0 = isoDate(depUtc), d1 = isoDate(new Date(depUtc - 86400e3));
    const lists = await Promise.all([getFlightsByReg(reg, d0).catch(() => []), d1 !== d0 ? getFlightsByReg(reg, d1).catch(() => []) : []]);
    const byReg = lists.flat()
      .filter(f => !(f.number === flight.number && f.dep?.iata === depSide.iata))
      .filter(f => f.arr?.sched?.utc && new Date(f.arr.sched.utc) <= depUtc)
      .filter(f => !depSide.iata || !f.arr?.iata || f.arr.iata === depSide.iata)
      .sort((a, b) => new Date(b.arr.sched.utc) - new Date(a.arr.sched.utc));
    if (byReg[0]) return { inbound: byReg[0], method: 'reg' };
    // anche il tabellone arrivi può riportare le marche
    if (await loadBoard()) {
      const arr = board.arrivals.filter(a => a.aircraft?.reg === reg && a.arr?.sched?.utc && new Date(a.arr.sched.utc) <= depUtc)
        .sort((a, b) => new Date(b.arr.sched.utc) - new Date(a.arr.sched.utc))[0];
      if (arr) return { inbound: arr, method: 'reg' };
    }
    return null;
  };
  if (reg) { const r = await byRegPath(); if (r) return r; }

  // 1b) FlightAware indica l'aereo assegnato e la tratta precedente (anche per le low cost): due richieste,
  //     solo se le marche non hanno già dato la risposta
  // (opts.noFa: catena dei voli precedenti, FlightAware solo sul primo anello per risparmiare richieste)
  const fa = opts.noFa ? null : await faFlight(flight.number, (depSide.sched?.local || '').slice(0, 10) || isoDate(depUtc), true).catch(() => null);
  if (fa?.inbound?.number && fa.flights.some(l => !depSide.iata || l.dep?.iata === depSide.iata)) {
    const me = fa.flights.find(l => l.dep?.iata === depSide.iata);
    if (me?.aircraft?.reg && !flight.aircraft?.reg) flight.aircraft = { ...flight.aircraft, reg: me.aircraft.reg, regSrc: 'FlightAware', model: flight.aircraft?.model || me.aircraft.model };
    return { inbound: fa.inbound, method: 'reg', source: 'FlightAware' };
  }
  // FlightAware conosce l'aereo del volo (di solito da quando è decollato) ma non la tratta precedente:
  // le marche sono comunque sicure, e con quelle cerco la tratta precedente
  const faMe = fa?.flights?.find(l => l.dep?.iata === depSide.iata && l.aircraft?.reg);
  if (!reg && faMe) {
    reg = faMe.aircraft.reg;
    flight.aircraft = { ...flight.aircraft, reg, regSrc: 'FlightAware', model: flight.aircraft?.model || faMe.aircraft.model };
    const r = await byRegPath(); if (r) return r;
  }

  // 2) stima dal tabellone arrivi (anche solo dai dati ufficiali, se il volo è lontano nel tempo)
  if ((await loadBoard()) || (OFFICIAL_AIRPORTS[depSide.iata] && (getSettings().workerUrl || '').trim())) {
    board = board || { arrivals: [], departures: [] };
    const airline = flight.airline?.iata || flight.number.replace(/\d.*$/, '');
    const cands = board.arrivals.filter(a => {
      const t = (a.arr?.revised || a.arr?.sched)?.utc;
      if (!t) return false;
      const gap = (depUtc - new Date(t)) / 60e3;
      const al = a.airline?.iata || a.number.replace(/\d.*$/, '');
      return al === airline && gap >= 15 && gap <= 240 && a.status !== 'Canceled';
    });
    // 2a) verifica incrociata: per gli aerei della stessa compagnia arrivati poco prima, guardo la loro
    //     giornata (marche note dal tabellone o dalla rete ADS-B): se contiene questo volo, è l'aereo giusto
    if (!reg) {
      const d0 = isoDate(depUtc);
      const near = [...cands].sort((a, b) => new Date(b.arr.sched.utc) - new Date(a.arr.sched.utc));
      let lookups = 0;
      for (const a of near) {
        if (lookups >= 6) break;
        let r = a.aircraft?.reg;
        if (!r && AIRBORNE.includes(a.status) && a.callSign) {
          const x = await adsbByCallsign(a.callSign);
          if (x?.reg) { r = x.reg; a.aircraft = { ...a.aircraft, reg: x.reg, hex: x.hex, model: a.aircraft?.model || x.model }; }
        }
        if (!r) continue;
        lookups++;
        const day = await getFlightsByReg(r, d0).catch(() => []);
        const mine = day.find(f => f.number === flight.number && (!f.dep?.iata || f.dep.iata === depSide.iata));
        if (mine) {
          flight.aircraft = { ...flight.aircraft, reg: r, regSrc: `giornata dell'aereo ${r}`, hex: mine.aircraft?.hex || a.aircraft?.hex, model: flight.aircraft?.model || mine.aircraft?.model };
          return { inbound: a, method: 'reg' };
        }
      }
    }
    // 2b) ricostruzione della giornata della compagnia in questo aeroporto (stile Flightradar24): giri
    //     veloci, aerei fermi da ore o rimasti a terra la notte; la rete ADS-B scarta gli aerei già ripartiti
    const day = await dayMovements(depSide.iata, depUtc, board, flight);
    // marche trovate incrociando ADS-B e gli altri tabelloni: se ora le conosco, la tratta precedente è certa
    const meDay = day.departures.find(d => d.number === flight.number && Math.abs(depTime(d) - depUtc) < 6 * 3600e3);
    if (!flight.aircraft?.reg && meDay?.aircraft?.reg) {
      flight.aircraft = { ...flight.aircraft, reg: meDay.aircraft.reg, regSrc: meDay.aircraft.regSrc, hex: meDay.aircraft.hex || flight.aircraft?.hex };
      const prev = day.arrivals.filter(a => a.aircraft?.reg === meDay.aircraft.reg && arrTime(a) < depUtc && arrTime(a) > depUtc - 30 * 3600e3).sort((a, b) => arrTime(b) - arrTime(a))[0];
      if (prev) return { inbound: prev, method: 'reg' };
    }
    for (const a of day.arrivals) {
      if (!a.aircraft?.reg && a.callSign && AIRBORNE.includes(a.status) && al(a) === airline && Math.abs(depUtc - arrTime(a)) < 3 * 3600e3) {
        const x = await adsbByCallsign(a.callSign);
        if (x?.reg) a.aircraft = { ...a.aircraft, reg: x.reg, hex: x.hex, model: a.aircraft?.model || x.model };
      }
    }
    // aerei della compagnia fermi da ore con marche note: la rete ADS-B dice se sono ripartiti (esclusi)
    // o se sono ancora qui (allora non possono aver fatto le partenze già decollate)
    const exclude = new Set(), stayed = new Set();
    const parked = day.arrivals.filter(a => al(a) === airline && a.aircraft?.reg && arrTime(a) < depUtc - 90 * 60e3 && arrTime(a) > depUtc - 30 * 3600e3)
      .sort((a, b) => arrTime(b) - arrTime(a)).slice(0, 6);
    await Promise.all(parked.map(async a => {
      const left = await leftSince(a.aircraft.reg, arrTime(a), depSide.iata).catch(() => null);
      if (left === true) exclude.add(a.aircraft.reg); else if (left === false) stayed.add(a.aircraft.reg);
    }));
    const sim = simulateRotation({ flight, arrivals: day.arrivals, departures: day.departures, exclude, stayed, now: Date.now(), coverageFrom: day.from });
    if (sim?.pick) {
      const p = sim.pick;
      if (!p.aircraft?.reg && AIRBORNE.includes(p.status) && p.callSign) {
        const a = await adsbByCallsign(p.callSign);
        if (a?.reg) p.aircraft = { ...p.aircraft, reg: a.reg, hex: a.hex, model: p.aircraft?.model || a.model };
      }
      // volo in arrivo senza marche sul tabellone: FlightAware di solito le conosce da quando è decollato, spesso
      // anche prima (es. AZ1677 Roma→Firenze in volo con EI-IMX → AZ1682 per Roma) (una richiesta)
      let pf = null;
      if (!opts.noFa && !p.aircraft?.reg && p.number && Math.abs(arrTime(p) - Date.now()) < 8 * 3600e3) {
        pf = await faFlight(p.number, (p.arr?.sched?.local || '').slice(0, 10) || isoDate(new Date(arrTime(p)))).catch(() => null);
        const leg = pf?.flights?.find(l => l.arr?.iata === depSide.iata && l.aircraft?.reg) || pf?.flights?.find(l => l.aircraft?.reg);
        if (leg) p.aircraft = { ...p.aircraft, reg: leg.aircraft.reg, model: p.aircraft?.model || leg.aircraft.model, regSrc: 'FlightAware' };
      }
      // marche ancora ignote: le ipotizzo anche per il volo precedente (catena di giri della compagnia, un livello),
      // prima con quanto già scoperto su questo dispositivo, poi ricostruendo la giornata all'aeroporto di partenza
      // (opts.noChain: la pagina del volo usa la catena dei voli precedenti, una sola stima per tutto)
      if (!opts.noChain && !p.aircraft?.reg && p.number) {
        const k = knownRegs(depSide.iata).find(x => x.dir === 'A' && x.number === normNum(p.number) && (!x.sched || Math.abs(Date.parse(x.sched) - arrTime(p)) < 3 * 3600e3));
        let chain = k?.reg ? { reg: k.reg, sure: true } : k?.guess?.reg ? { reg: k.guess.reg, via: k.guess.via || k.guess.sameAs, p: k.guess.p ?? 0.3 } : null;
        if (!chain && depth === 0 && p.dep?.iata) {
          // orario di partenza del volo precedente: dal tabellone o, se manca, da FlightAware (già chiesto sopra)
          const fl = pf?.flights?.find(l => l.arr?.iata === depSide.iata) || pf?.flights?.[0];
          const q = p.dep?.sched?.utc ? p : fl?.dep?.sched?.utc ? { ...p, dep: { ...p.dep, ...fl.dep, iata: p.dep.iata } } : null;
          const r2 = q ? await getInbound(q, 1).catch(() => null) : null;
          if (q && q !== p && q.aircraft?.reg) p.aircraft = { ...p.aircraft, reg: q.aircraft.reg };
          if (p.aircraft?.reg) chain = { reg: p.aircraft.reg, sure: true };
          else if (r2?.inbound?.aircraft?.reg) chain = { reg: r2.inbound.aircraft.reg, via: r2.inbound.number, p: r2.p ?? 0.3 };
        }
        if (chain && !chain.sure) p.aircraft = { ...p.aircraft, reg: chain.reg, regSrc: chain.via ? `un'altra ipotesi (l'aereo di ${chain.via}, il volo prima ancora)` : 'un’ipotesi già fatta aprendo quel volo', _chain: true, p: chain.p ?? 0.3 };
        else if (chain?.sure) p.aircraft = { ...p.aircraft, reg: chain.reg };
      }
      const pr = +(basisP(sim.basis, airline) * (p.aircraft?.reg ? regP(p) : 1)).toFixed(3);
      return { inbound: p, method: 'guess', basis: sim.basis, chain: !!p.aircraft?._chain, p: pr, waitMin: sim.waitMin };
    }
    if (sim?.basis === 'ground') {
      const name = flight.airline?.name ? ` ${flight.airline.name}` : '', ap = airportByIata(depSide.iata)?.city || depSide.iata;
      const late = day.arrivals.filter(a => al(a) === airline && a.status !== 'Canceled' && arrTime(a) > depUtc - 40 * 60e3 && arrTime(a) < +depUtc + 90 * 60e3)
        .sort((a, b) => arrTime(a) - arrTime(b))[0];
      return {
        inbound: null, method: 'guess', basis: 'ground',
        reason: `Probabilmente parte con un aereo${name} già fermo a ${ap}${sim.partialData ? '' : ', rimasto lì dalla notte o di riserva nella base'}: ricostruendo la giornata della compagnia, gli aerei arrivati prima della partenza sono già ripartiti con altri voli.`
          + (late ? ` L'aereo in arrivo con ${late.number} da ${late.dep?.iata || '?'} (alle ${hhmm(late.arr?.actual || late.arr?.revised || late.arr?.sched)}) arriva troppo tardi per fare questo volo.` : '')
          + ' La compagnia di solito indica l\'aereo poche ore prima della partenza.',
      };
    }
  }

  return {
    inbound: null,
    reason: reg ? 'Nessuna tratta precedente trovata per questo aeromobile.'
      : "La compagnia non ha ancora indicato quale aereo farà il volo e non c'è un volo di ritorno compatibile in arrivo. L'aereo di solito viene assegnato poche ore prima della partenza.",
  };
}


/** Cerca un aereo in volo sulla rete ADS-B per nominativo radio (es. RYR5HT): restituisce marche, ICAO24 e posizione. */
async function adsbByCallsign(cs) {
  cs = (cs || '').replace(/\s+/g, '').toUpperCase();
  if (!cs) return null;
  return cached(`cs:${cs}`, 10e3, async () => {
    try {
      const r = await fetch(`https://api.adsb.lol/v2/callsign/${cs}`);
      if (!r.ok) return null;
      const a = (await r.json()).ac?.[0];
      if (!a) return null;
      return {
        reg: a.r, hex: a.hex?.toLowerCase(), model: a.t,
        pos: a.lat != null ? { lat: a.lat, lon: a.lon, alt: a.alt_baro === 'ground' ? 0 : a.alt_baro, onGround: a.alt_baro === 'ground', gs: a.gs, track: a.track, at: new Date(Date.now() - (a.seen_pos || 0) * 1000).toISOString(), source: 'adsb.lol' } : null,
      };
    } catch { return null; }
  });
}
const AIRBORNE = ['Departed', 'EnRoute', 'Approaching'];
const al = x => x.airline?.iata || (x.number || '').replace(/\d.*$/, '');
const hhmm = t => (t?.local || '').slice(11, 16) || (t?.utc ? new Date(t.utc).toTimeString().slice(0, 5) : '?');
const kmBetween = (a, b) => {
  const r = Math.PI / 180, x = Math.sin((b.lat - a.lat) * r / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
};

/** Data locale "YYYY-MM-DD" di un istante nel fuso dell'aeroporto. */
const localDay = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

/**
 * Movimenti di un aeroporto per ricostruire la giornata delle compagnie: tabellone (finestra attorno a
 * adesso) + tabellone ufficiale completo + la copia del tabellone ufficiale di ieri salvata in questo
 * dispositivo + (se servono e ci sono unità) gli arrivi/partenze della sera prima da AeroDataBox.
 * Restituisce { arrivals, departures, from } (from = inizio dei dati, in ms).
 */
async function dayMovements(iata, depUtc, board, flight) {
  const arrivals = [...(board?.arrivals || [])], departures = [...(board?.departures || [])];
  const add = (list, extra, side) => {
    for (const x of extra) {
      const t = Date.parse(x[side]?.sched?.utc || '');
      if (!list.some(f => f.number === x.number && Math.abs(Date.parse(f[side]?.sched?.utc || '') - t) < 12 * 3600e3)) list.push(x);
    }
  };
  const tz = OFFICIAL_AIRPORTS[iata];
  let dayFrom = Infinity; // i tabelloni ufficiali coprono la giornata intera
  if (tz && (getSettings().workerUrl || '').trim()) {
    const today = localDay(Date.now(), tz), yesterday = localDay(Date.now() - 86400e3, tz);
    for (const [nature, list, side] of [['A', arrivals, 'arr'], ['D', departures, 'dep']]) {
      const off = await getOfficial(iata, nature).catch(() => null);
      if (off?.length) {
        pput(`day:${iata}:${nature}:${today}`, off); // copia per domani (molti tabelloni non mostrano il giorno prima)
        add(list, mergeOfficial(officialFlights(off, iata, nature), off, side, iata), side);
      }
      // copia del Worker (tabellone salvato durante la giornata, anche di ieri), poi quella di questo dispositivo
      for (const d of [today, yesterday]) {
        const snap = await getSnap(iata, nature, d);
        if (snap.length) { add(list, mergeOfficial(officialFlights(snap, iata, nature), snap, side, iata), side); dayFrom = Math.min(dayFrom, Date.parse(`${d}T00:00:00${tzOffset(tz, d)}`)); }
      }
      const prev = (await pgetA(`day:${iata}:${nature}:${yesterday}`, 3 * 86400e3))?.v;
      if (prev?.length) { add(list, mergeOfficial(officialFlights(prev, iata, nature), prev, side, iata), side); dayFrom = Math.min(dayFrom, Date.parse(`${yesterday}T00:00:00${tzOffset(tz, yesterday)}`)); }
      else if (off?.length) dayFrom = Math.min(dayFrom, Date.parse(`${today}T00:00:00${tzOffset(tz, today)}`));
    }
  }
  const times = [...arrivals.map(a => Date.parse(a.arr?.sched?.utc || '')), ...departures.map(d => Date.parse(d.dep?.sched?.utc || ''))].filter(t => !isNaN(t));
  let from = Math.min(dayFrom, times.length ? Math.min(...times) : Infinity);
  if (from === Infinity) from = NaN;
  // dati che non coprono la sera prima: provo AeroDataBox (una richiesta, tenuta in cache un giorno)
  const offset = ((flight?.dep?.sched?.local || '').match(/([+-]\d\d:\d\d)$/) || [])[1];
  if (!(from <= depUtc - 14 * 3600e3) && offset && (getSettings().apiKey || '').trim() && !adbBlocked() && !isDemo()) {
    const loc = ms => new Date(ms + (offset[0] === '-' ? -1 : 1) * (parseInt(offset.slice(1, 3)) * 60 + parseInt(offset.slice(4))) * 60e3).toISOString().slice(0, 16);
    const a = depUtc - 18 * 3600e3, b = Math.min(a + 12 * 3600e3, isNaN(from) ? Infinity : from + 3600e3);
    if (b > a + 3600e3) {
      try {
        const q = 'withLeg=true&direction=Both&withCancelled=true&withCodeshared=false&withCargo=false&withPrivate=false';
        const data = await adbCached(`/flights/airports/iata/${iata}/${loc(a)}/${loc(b)}?${q}`, 24 * 3600e3);
        const own = { iata, ...(airportByIata(iata) || {}) };
        add(arrivals, (data?.arrivals || []).map(f => normFlight(f, 'arr', own)), 'arr');
        add(departures, (data?.departures || []).map(f => normFlight(f, 'dep', own)), 'dep');
        from = Math.min(isNaN(from) ? Infinity : from, a);
      } catch { /* unità finite o errore: si va avanti coi dati che ci sono */ }
    }
  }
  await fillRegs(iata, arrivals, departures).catch(() => 0);
  return { arrivals, departures, from };
}

// ---------- marche incrociate da altre fonti (per gli aeroporti che non le pubblicano) ----------
// Aeroporti il cui tabellone ufficiale pubblica le marche (copiati ogni ora dal Worker: worker/adsbwatch.js)
export const REG_BOARDS = ['MXP', 'LIN', 'GVA', 'ZRH', 'FRA', 'BER', 'ARN', 'AMS', 'LCY', 'DBV'];
// prefissi del nominativo radio (callsign) per compagnia: servono a non scambiare un Ryanair con un Wizz Air
const CS_PREFIX = {
  FR: ['RYR', 'RUK', 'MAY', 'RYS', 'LDM'], RK: ['RUK'], U2: ['EZY', 'EJU', 'EZS'], EC: ['EJU'], DS: ['EZS'], W6: ['WZZ', 'WMT', 'WUK', 'WAZ'], W4: ['WMT', 'WZZ'], W9: ['WUK'],
  VY: ['VLG'], V7: ['VOE'], AZ: ['ITY'], LH: ['DLH'], LX: ['SWR'], AF: ['AFR'], KL: ['KLM'], BA: ['BAW'], IB: ['IBE'], TP: ['TAP'], SN: ['BEL'], OS: ['AUA'], EW: ['EWG'],
  DY: ['NOZ', 'NSZ'], D8: ['IBK', 'NSZ'], HV: ['TRA'], TO: ['TVF'], PC: ['PGT'], LS: ['EXS'], EN: ['DLA'], A3: ['AEE'], TK: ['THY'], EI: ['EIN'], BT: ['BTI'], OU: ['CTN'],
};
const csOk = (al, cs) => { const p = CS_PREFIX[al]; return !cs || !p || p.some(x => cs.toUpperCase().startsWith(x)); };

async function getSeen(iata, day) {
  const base = (getSettings().workerUrl || '').trim().replace(/\/+$/, '');
  if (!base) return [];
  return cached(`seen:${iata}:${day}`, 120e3, async () => {
    try { const r = await fetch(`${base}/seen?airport=${iata}&day=${day}`); return r.ok ? ((await r.json()).events || []) : []; } catch { return []; }
  });
}

/**
 * Completa le marche mancanti dei voli di un aeroporto incrociando:
 *  1) gli avvistamenti ADS-B attorno all'aeroporto (Worker /seen): un aereo atterrato/decollato quasi all'ora
 *     effettiva del tabellone, con nominativo della stessa compagnia, è quello del volo;
 *  2) il tabellone ufficiale dell'altro aeroporto, se pubblica le marche (es. un volo da Berlino o Malpensa).
 * Modifica i voli (aircraft.reg + regSrc) e restituisce quanti ne ha completati.
 */
export async function fillRegs(iata, arrivals, departures) {
  if (isDemo() || !(getSettings().workerUrl || '').trim()) return 0;
  let n = 0;
  const set = (f, reg, src, hex) => { f.aircraft = { ...f.aircraft, reg, regSrc: src, ...(hex ? { hex } : {}) }; n++; };
  // 1) ADS-B, solo per i voli già atterrati/decollati (orario effettivo)
  if (!REG_BOARDS.includes(iata)) {
    const want = [...arrivals.map(f => [f, 'arr']), ...departures.map(f => [f, 'dep'])]
      .filter(([f, side]) => !f.aircraft?.reg && f[side]?.actual?.utc && Date.now() - Date.parse(f[side].actual.utc) < 3 * 86400e3);
    if (want.length) {
      const days = [...new Set(want.map(([f, side]) => f[side].actual.utc.slice(0, 10)))];
      const evs = (await Promise.all(days.map(d => getSeen(iata, d)))).flat().filter(e => e.reg);
      // il tabellone segna l'atterraggio (o l'arrivo al parcheggio) e il decollo (o l'uscita dal parcheggio):
      // finestra attorno all'orario effettivo, poi assegnazione per differenza crescente (un aereo, un volo).
      // Prima gli arrivi; poi le partenze, dove due decolli vicini si distinguono con l'andata e ritorno:
      // l'aereo arrivato da X poco prima fa di solito il volo per X.
      const assign = side => {
        const arrivedFrom = new Map(); // marche → [{ from, t }] degli arrivi di oggi con marche note
        if (side === 'dep') for (const a of arrivals) {
          const r = a.aircraft?.reg, t = Date.parse(a.arr?.actual?.utc || a.arr?.sched?.utc || '');
          if (r && !isNaN(t)) (arrivedFrom.get(r) || arrivedFrom.set(r, []).get(r)).push({ from: a.dep?.iata, t });
        }
        const pairs = [];
        for (const [f, sd] of want) {
          if (sd !== side || f.aircraft?.reg) continue;
          const t = Date.parse(f[side].actual.utc), al = f.airline?.iata || (f.number || '').slice(0, 2);
          for (const e of evs) {
            if (e.ev !== side || !csOk(al, e.cs)) continue;
            const d = (e.t - t) / 60e3;
            if (side === 'arr' ? d < -15 || d > 10 : d < -8 || d > 35) continue;
            let cost = Math.abs(side === 'arr' ? d + 3 : d - 8) - (CS_PREFIX[al] && e.cs ? 3 : 0);
            if (side === 'dep') {
              const prev = (arrivedFrom.get(e.reg) || []).filter(x => x.t < t + 10 * 60e3).sort((x, y) => y.t - x.t)[0];
              if (prev?.from && prev.from === f.arr?.iata) cost -= 12; // torna da dove è venuto
              else if (prev?.from) cost += 4;
            }
            pairs.push({ f, e, side, cost });
          }
        }
        // assegnazione migliore (un aereo, un volo) per gruppi di voli che si contendono gli stessi avvistamenti;
        // un volo resta senza marche se un'altra assegnazione quasi altrettanto buona gli darebbe un aereo diverso
        const key = q => `${q.e.hex}|${q.e.t}`, MISS = 20;
        const flights = [...new Set(pairs.map(q => q.f))];
        const seenF = new Set();
        for (const f0 of flights) {
          if (seenF.has(f0)) continue;
          const groupF = new Set([f0]), groupE = new Set();
          for (let grew = true; grew;) {
            grew = false;
            for (const q of pairs) if (groupF.has(q.f) && !groupE.has(key(q))) { groupE.add(key(q)); grew = true; }
            for (const q of pairs) if (groupE.has(key(q)) && !groupF.has(q.f)) { groupF.add(q.f); grew = true; }
          }
          groupF.forEach(f => seenF.add(f));
          const fs = [...groupF].slice(0, 7), opts = fs.map(f => pairs.filter(q => q.f === f).sort((a, b) => a.cost - b.cost).slice(0, 4));
          const sols = [];
          const walk = (i, used, cost, pick) => {
            if (i === fs.length) { sols.push({ cost, pick: [...pick] }); return; }
            walk(i + 1, used, cost + MISS, [...pick, null]);
            for (const q of opts[i]) if (!used.has(key(q))) { used.add(key(q)); walk(i + 1, used, cost + q.cost, [...pick, q]); used.delete(key(q)); }
          };
          walk(0, new Set(), 0, []);
          sols.sort((a, b) => a.cost - b.cost);
          const best = sols[0];
          if (!best) continue;
          const near = sols.filter(x => x.cost - best.cost < 4);
          best.pick.forEach((p, i) => {
            if (!p || near.some(x => !x.pick[i] || key(x.pick[i]) !== key(p))) return;
            set(p.f, p.e.reg, `rete ADS-B (adsb.lol): ${p.side === 'arr' ? 'atterrato' : 'decollato'} a ${iata} verso le ${new Date(p.e.t).toTimeString().slice(0, 5)}${p.e.cs ? `, nominativo ${p.e.cs}` : ''}`, p.e.hex);
          });
        }
      };
      assign('arr');
      assign('dep');
    }
  }
  // 2) tabellone ufficiale dell'altro aeroporto con le marche
  const remote = [...arrivals.map(f => [f, 'arr', f.dep?.iata]), ...departures.map(f => [f, 'dep', f.arr?.iata])]
    .filter(([f, , other]) => !f.aircraft?.reg && REG_BOARDS.includes(other) && f.number);
  const byBoard = new Map();
  for (const [f, side, other] of remote) {
    const tz = OFFICIAL_AIRPORTS[other], t = Date.parse(f[side]?.sched?.utc || '');
    if (!tz || isNaN(t)) continue;
    const nature = side === 'arr' ? 'D' : 'A';
    for (const day of new Set([localDay(t, tz), localDay(t - 86400e3, tz), localDay(t + 86400e3, tz)])) {
      const k = `${other}|${nature}|${day}`;
      if (!byBoard.has(k)) byBoard.set(k, getSnap(other, nature, day));
      const row = (await byBoard.get(k)).find(r => r.reg && normNum(r.number) === normNum(f.number) && (!r.cityCode || r.cityCode === iata));
      if (row) { set(f, row.reg, `tabellone ufficiale di ${other} (${nature === 'D' ? 'partenza' : 'arrivo'} di ${row.schedDate?.slice(11, 16) || row.sched || ''})`); break; }
    }
  }
  return n;
}
const normNum = x => (x || '').toUpperCase().replace(/\s+/g, '').replace(/^([A-Z0-9]{2})0+(\d)/, '$1$2');

/** Copia del tabellone ufficiale salvata dal Worker per un giorno (locale) "YYYY-MM-DD"; [] se non c'è. */
async function getSnap(iata, nature, day) {
  const base = (getSettings().workerUrl || '').trim().replace(/\/+$/, '');
  if (!base) return [];
  const k = `snap2:${iata}:${nature}:${day}`;
  // copia salvata dal Worker: la sua età è quella dell'ultima istantanea (updatedAt), non della lettura
  const out = x => { const v = x?.f || []; if (x?.at) listAge.set(v, { at: x.at, snap: true }); return v; };
  const hit = (await pgetA(k, day < localDay(Date.now(), OFFICIAL_AIRPORTS[iata]) ? 6 * 3600e3 : 10 * 60e3))?.v;
  if (hit !== undefined) return out(hit);
  return cached(k, 60e3, async () => {
    try {
      const r = await fetch(`${base}/snap?airport=${iata}&nature=${nature}&day=${day}`);
      const j = r.ok ? await r.json() : {};
      const x = { f: j.flights || [], at: Date.parse(j.updatedAt) || null };
      pput(k, x);
      return out(x);
    } catch { return []; }
  });
}

/**
 * Marche "ipotizzate" per le partenze del tabellone senza aereo indicato: ricostruisce la giornata di ogni
 * compagnia (js/rotation.js) e, quando l'aereo abbinato ha marche note, le mette in aircraft.regGuess
 * ({ reg, via, from, basis }). Non usa AeroDataBox. Restituisce il numero di voli con un'ipotesi.
 */
// Marche già scoperte su questo dispositivo aprendo i singoli voli (FlightAware): il tabellone le riusa senza
// nuove richieste (Giuseppe, 2026-11-12: niente FlightAware per i tabelloni). Tenute 2 giorni.
const KREG = 'knownRegs';
function learnRegs(list) {
  const m = pget(KREG, 2 * 86400e3) || {}, now = Date.now();
  let ch = false;
  for (const f of list) {
    const reg = f?.aircraft?.reg;
    if (!reg || !f.number) continue;
    for (const [dir, side] of [['D', f.dep], ['A', f.arr]]) {
      if (!side?.iata || !side.sched?.utc) continue;
      m[`${side.iata}|${dir}|${normNum(f.number)}|${side.sched.utc.slice(0, 10)}`] = { reg, sched: side.sched.utc, t: now };
      ch = true;
    }
  }
  if (!ch) return;
  for (const k of Object.keys(m)) if (now - m[k].t > 2 * 86400e3) delete m[k];
  pput(KREG, m);
}
/** La pagina di un volo ha trovato (o ipotizzato) l'aereo: lo ricordo perché il tabellone mostri la stessa cosa. */
export function rememberFlightReg(f, inbound, r) {
  try {
    if (inbound?.aircraft?.reg && !inbound.aircraft.regGuess && !inbound.aircraft._chain) learnRegs([inbound]);
    if (f.aircraft?.reg) return learnRegs([f]);
    if (r?.method !== 'guess' || !inbound?.aircraft?.reg || !f.dep?.iata || !f.dep.sched?.utc) return;
    const m = pget(KREG, 2 * 86400e3) || {};
    const g = { reg: inbound.aircraft.reg, via: inbound.number, from: inbound.dep?.iata || null, basis: r.basis, p: r.p ?? basisP(r.basis, (f.number || '').slice(0, 2)) };
    m[`${f.dep.iata}|D|${normNum(f.number)}|${f.dep.sched.utc.slice(0, 10)}`] = { guess: g, sched: f.dep.sched.utc, t: Date.now() };
    // anche all'arrivo: così il tabellone della destinazione e il volo successivo da lì ereditano l'ipotesi
    if (f.arr?.iata && f.arr.sched?.utc) m[`${f.arr.iata}|A|${normNum(f.number)}|${f.arr.sched.utc.slice(0, 10)}`] = { guess: { reg: g.reg, sameAs: g.via, basis: r.basis, p: g.p }, sched: f.arr.sched.utc, t: Date.now() };
    pput(KREG, m);
  } catch {}
}
function knownRegs(iata) {
  const m = pget(KREG, 2 * 86400e3) || {};
  return Object.entries(m).filter(([k]) => k.startsWith(`${iata}|`)).map(([k, v]) => ({ dir: k.split('|')[1], number: k.split('|')[2], reg: v.reg, guess: v.guess, sched: v.sched }));
}
// ---------- probabilità delle ipotesi sulle marche ----------
// Dal test sugli aeroporti che pubblicano le marche (tools/backtest.mjs, 2026-11-12): andata e ritorno ~85%,
// giri veloci low cost ~40% (altre compagnie ~15%), aerei fermi da ore o dalla notte ~30%. Un'ipotesi costruita
// su un'altra ipotesi moltiplica le probabilità: più la catena è lunga, più la marca è incerta.
export const REG_P = { sure: 1, adsb: 0.97, return: 0.85, rotation: 0.4, rotationOther: 0.15, idle: 0.3, overnight: 0.3 };
export function basisP(basis, airline) {
  if (basis === 'rotation') return LOWCOST_CODES.includes(airline) ? REG_P.rotation : REG_P.rotationOther;
  return REG_P[basis] ?? 0.2;
}
/** Probabilità che le marche di un volo siano quelle indicate: 1 se certe, altrimenti quella dell'ipotesi. */
export function regP(f) {
  if (f?.aircraft?.reg) return /ADS-B/.test(f.aircraft.regSrc || '') ? REG_P.adsb : f.aircraft._chain ? (f.aircraft.p ?? 0.3) : 1;
  return f?.aircraft?.regGuess?.reg ? (f.aircraft.regGuess.p ?? 0.3) : 0;
}

function applyFaRegs(data, fa) {
  let n = 0;
  for (const [list, dir, side] of [[data.arrivals, 'A', 'arr'], [data.departures, 'D', 'dep']]) {
    for (const f of list) {
      if (f.aircraft?.reg) continue;
      const t = Date.parse(f[side]?.sched?.utc || '');
      const nums = [f.number, ...(f.codeshares || [])].map(normNum);
      const m = fa.find(x => x.dir === dir && (x.reg || x.guess) && (nums.includes(normNum(x.number)) || (x.codeshares || []).map(normNum).some(c => nums.includes(c)))
        && (!x.sched || isNaN(t) || Math.abs(Date.parse(x.sched) - t) < 3 * 3600e3));
      if (!m) continue;
      if (!m.reg) { f.aircraft = { ...f.aircraft, regGuess: { ...m.guess, p: m.guess.p ?? 0.3, saved: true } }; continue; }
      f.aircraft = { ...f.aircraft, reg: m.reg, regSrc: 'FlightAware (letta aprendo il volo)' };
      n++;
    }
  }
  return n;
}

/**
 * Ipotesi sulle marche per i voli del tabellone senza aereo indicato, con la loro probabilità.
 * Ricalcolate a ogni aggiornamento, partendo dai dati certi (tabellone, ADS-B, FlightAware già letto) e propagate
 * lungo la giornata: partenza per X → ritorno da X (andata e ritorno) → partenza successiva (giro della compagnia)…
 * Un'ipotesi ricordata dalla pagina di un volo resta solo se nessun dato nuovo la contraddice.
 */
export async function guessBoardRegs(iata, data) {
  if (isDemo() || !data?.departures?.length) return 0;
  const all = () => [...data.departures, ...data.arrivals];
  const sig = () => all().map(f => `${f.aircraft?.reg || ''}/${f.aircraft?.regGuess?.reg || ''}/${f.aircraft?.regGuess?.via || f.aircraft?.regGuess?.next || ''}`).join('|');
  const s0 = sig();
  applyFaRegs(data, knownRegs(iata));
  const day = await dayMovements(iata, Date.now(), data, null);
  const now = Date.now();
  const same = (a, b) => a === b || (normNum(a?.number) === normNum(b?.number) && ((a?.arr?.sched?.utc && a.arr.sched.utc === b?.arr?.sched?.utc) || (a?.dep?.sched?.utc && a.dep.sched.utc === b?.dep?.sched?.utc)));
  const onBoard = x => data.arrivals.find(a => same(a, x)) || data.departures.find(d => same(d, x)) || x;
  // ipotesi ricordate contraddette dai dati: il volo da cui veniva l'aereo ora ha marche certe diverse → la scarto
  for (const f of all()) {
    const g = f.aircraft?.regGuess;
    if (!g?.saved || f.aircraft?.reg) continue;
    const src = [...day.arrivals, ...day.departures].find(x => normNum(x.number) === normNum(g.via || g.sameAs) && x.aircraft?.reg);
    if (src && src.aircraft.reg !== g.reg && !/ipotesi/.test(src.aircraft.regSrc || '')) f.aircraft = { ...f.aircraft, regGuess: null };
  }
  // un'ipotesi nuova sostituisce la vecchia se è più probabile, o se la vecchia era stata calcolata qui (non ricordata)
  const put = (f, g) => {
    if (f.aircraft?.reg) return false;
    const old = f.aircraft?.regGuess, link = x => x?.via || x?.sameAs || x?.next;
    if (old?.saved && (old.p ?? 0) >= g.p) return false;
    if (old && old.reg === g.reg && link(old) === link(g) && Math.abs((old.p ?? 0) - g.p) < 0.01) return false;
    f.aircraft = { ...f.aircraft, regGuess: g };
    return true;
  };
  // tre passaggi: ogni passaggio porta le marche un anello più avanti nella catena
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    // 1) andata e ritorno: arrivo da X della stessa compagnia dopo una partenza per X con marche (certe o ipotizzate)
    for (const a of data.arrivals) {
      if (a.aircraft?.reg || !a.dep?.iata) continue;
      const ta = arrTime(a);
      const out = data.departures.filter(d => al(d) === al(a) && d.arr?.iata === a.dep.iata && regP(d) > 0 && depTime(d) < ta - 50 * 60e3 && depTime(d) > ta - 9 * 3600e3)
        .sort((x, y) => (Math.abs(+normNum(x.number).replace(/\D/g, '') - +normNum(a.number).replace(/\D/g, '')) <= 1 ? -1 : 0) - (Math.abs(+normNum(y.number).replace(/\D/g, '') - +normNum(a.number).replace(/\D/g, '')) <= 1 ? -1 : 0) || depTime(y) - depTime(x))[0];
      if (!out) continue;
      const reg = out.aircraft?.reg || out.aircraft?.regGuess?.reg;
      changed = put(a, { reg, sameAs: out.number, to: out.arr.iata, basis: 'return', p: +(REG_P.return * regP(out)).toFixed(3) }) || changed;
    }
    // 2) giri della compagnia all'aeroporto: ogni partenza prende l'aereo arrivato prima (con la sua probabilità)
    const airlines = [...new Set(data.departures.filter(d => !d.aircraft?.reg).map(al))];
    for (const code of airlines) {
      const mine = data.departures.filter(d => al(d) === code && d.status !== 'Canceled' && !isNaN(depTime(d))).sort((x, y) => depTime(x) - depTime(y));
      const last = mine[mine.length - 1];
      if (!last) continue;
      const sim = simulateRotation({ flight: last, arrivals: day.arrivals, departures: day.departures, now, coverageFrom: day.from });
      const chainList = sim?.chain || [];
      const returnPicks = new Set(chainList.filter(c => c.basis === 'return').map(c => c.pick));
      for (const c of chainList) {
        if (!c.pick?.number || !['return', 'rotation', 'idle', 'overnight'].includes(c.basis)) continue;
        const pk = onBoard(c.pick), dep = onBoard(c.dep);
        // altri aerei della compagnia arrivati quasi alla stessa ora e liberi per questa partenza: la scelta fra loro
        // è a caso, quindi la probabilità si divide (es. FR8868 da Marrakech e FR8232 da Praga a 5 minuti per Bari)
        const td = depTime(c.dep), tp = arrTime(c.pick);
        const alts = c.basis === 'return' ? [] : day.arrivals.filter(a => a !== c.pick && al(a) === code && a.status !== 'Canceled' && !returnPicks.has(a)
          && Math.abs(arrTime(a) - tp) <= 25 * 60e3 && arrTime(a) + 25 * 60e3 <= td
          && !chainList.some(o => o.pick === a && depTime(o.dep) < td));
        // l'arrivo eredita solo da monte (ipotesi "stesso aereo di…"), mai dalla partenza che lui stesso alimenta
        const upstream = pk.aircraft?.reg ? 1 : pk.aircraft?.regGuess?.sameAs || pk.aircraft?.regGuess?.saved ? regP(pk) : 0;
        const reg = pk.aircraft?.reg || (upstream ? pk.aircraft.regGuess.reg : null);
        const bp = basisP(c.basis, code);
        const pd = (c.pick.dep?.sched?.local || c.pick.arr?.sched?.local || '').slice(0, 10) || null;
        const altInfo = alts.map(a => { const b = onBoard(a); return { via: a.number, from: a.dep?.iata || null, reg: b.aircraft?.reg || ((b.aircraft?.regGuess?.sameAs || b.aircraft?.regGuess?.saved) ? b.aircraft.regGuess.reg : null) || null }; });
        if (!dep.aircraft?.reg) changed = put(dep, { reg: reg || null, via: c.pick.number, from: c.pick.dep?.iata || null, basis: c.basis, viaDate: pd, alts: altInfo, p: +(bp / (1 + alts.length) * (reg ? upstream : 1)).toFixed(3) }) || changed;
        // arrivo senza ipotesi da monte: mostro almeno con che volo riparte (non entra nei calcoli)
        if (!pk.aircraft?.reg && !pk.aircraft?.regGuess?.sameAs && !pk.aircraft?.regGuess?.saved && data.arrivals.includes(pk)) {
          const dreg = dep.aircraft?.reg || dep.aircraft?.regGuess?.reg || null;
          changed = put(pk, { reg: dreg, next: c.dep.number, to: c.dep.arr?.iata || null, basis: c.basis, nextDate: (c.dep.dep?.sched?.local || '').slice(0, 10) || null, p: +(bp * (dreg ? regP(dep) || 1 : 1)).toFixed(3) }) || changed;
        }
      }
    }
    if (!changed) break;
  }
  return sig() === s0 ? 0 : 1;
}

/** Rete ADS-B: true se l'aereo (marche) ha volato lontano dall'aeroporto dopo l'istante indicato, false se risulta
 *  ancora fermo lì, null se non si sa. */
async function leftSince(reg, sinceMs, iata) {
  const ap = airportByIata(iata);
  if (!ap?.lat) return null;
  const live = await liveByReg(reg).catch(() => null);
  if (live?.pos?.lat != null && kmBetween(live.pos, ap) > 30) return true;
  const hex = live?.hex || await hexOfReg(reg).catch(() => null);
  const tr = hex && await getTrace(hex).catch(() => null);
  if (!tr?.points) return null; // traccia non disponibile: non si sa
  if (tr.points.some(p => p.t > sinceMs + 20 * 60e3 && !p.ground && p.lat != null && kmBetween(p, ap) > 30)) return true;
  // l'ultima posizione nota è vicino all'aeroporto (atterrato e fermo): è ancora qui
  const last = tr.points[tr.points.length - 1];
  return last && last.t > sinceMs - 3600e3 && kmBetween(last, ap) < 15 ? false : null;
}


/** Aereo cercato per marche sulla rete ADS-B (indipendente dai dati della compagnia). */
export async function liveByReg(reg) {
  if (isDemo() || !reg) return null;
  return cached(`livereg:${reg}`, 10e3, async () => {
    try {
      const r = await fetch(`https://api.adsb.lol/v2/reg/${encodeURIComponent(reg)}`);
      if (!r.ok) return null;
      const a = (await r.json()).ac?.[0];
      if (!a) return null;
      const out = {
        reg: a.r || reg, hex: a.hex?.toLowerCase(), callsign: (a.flight || '').trim(), model: a.t,
        onGround: a.alt_baro === 'ground',
        pos: a.lat != null ? { lat: a.lat, lon: a.lon, alt: a.alt_baro === 'ground' ? 0 : a.alt_baro, onGround: a.alt_baro === 'ground', gs: a.gs, track: a.track, at: new Date(Date.now() - (a.seen_pos || 0) * 1000).toISOString(), source: 'adsb.lol' } : null,
      };
      if (out.callsign && out.pos && !out.onGround) out.route = await routeOf(out.callsign, out.pos);
      return out;
    } catch { return null; }
  });
}

/** Rotta di un nominativo radio (database rotte di adsb.lol): { from, to } in codici IATA. */
async function routeOf(callsign, pos) {
  return cached(`route:${callsign}`, 30 * 60e3, async () => {
    try {
      const r = await fetch('https://api.adsb.lol/api/0/routeset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planes: [{ callsign, lat: pos.lat, lng: pos.lon }] }),
      });
      if (!r.ok) return null;
      const x = (await r.json())?.[0];
      const codes = (x?._airport_codes_iata || '').split('-').filter(c => /^[A-Z]{3}$/.test(c));
      return codes.length >= 2 && x.plausible !== 0 ? { from: codes[0], to: codes[codes.length - 1] } : null;
    } catch { return null; }
  });
}

/** Posizione live dell'aereo: prima AeroDataBox (se già nel volo), poi adsb.lol, poi OpenSky. */
export async function getLivePosition(flight) {
  if (isDemo()) return demo.livePosition(flight);
  if (flight.location) return flight.location;
  const hex = flight.aircraft?.hex;
  if (!hex) {
    if (flight.aircraft?.reg) {
      const a = await liveByReg(flight.aircraft.reg);
      if (a?.hex) flight.aircraft = { ...flight.aircraft, hex: a.hex };
      if (a?.pos) return { ...a.pos, onGround: a.onGround };
    }
    if (!AIRBORNE.includes(flight.status) || !flight.callSign) return null;
    const a = await adsbByCallsign(flight.callSign);
    if (a?.reg && !flight.aircraft?.reg) flight.aircraft = { ...flight.aircraft, reg: a.reg, hex: a.hex, regSrc: 'rete ADS-B (adsb.lol)' };
    return a?.pos || null;
  }
  return cached(`live:${hex}`, 10e3, async () => {
    try {
      const r = await fetch(`https://api.adsb.lol/v2/hex/${hex}`);
      if (r.ok) {
        const a = (await r.json()).ac?.[0];
        if (a?.lat != null) return { lat: a.lat, lon: a.lon, alt: a.alt_baro === 'ground' ? 0 : a.alt_baro, onGround: a.alt_baro === 'ground', gs: a.gs, track: a.track, at: new Date(Date.now() - (a.seen_pos || 0) * 1000).toISOString(), source: 'adsb.lol' };
      }
    } catch { /* passa al prossimo */ }
    try {
      const r = await fetch(`https://opensky-network.org/api/states/all?icao24=${hex}`);
      if (r.ok) {
        const s = (await r.json()).states?.[0];
        if (s && s[6] != null) return { lat: s[6], lon: s[5], alt: s[7] != null ? Math.round(s[7] * 3.281) : null, gs: s[9] != null ? Math.round(s[9] * 1.944) : null, track: s[10], onGround: !!s[8], at: new Date(s[4] * 1000).toISOString(), source: 'OpenSky' };
      }
    } catch { /* nessuna fonte disponibile */ }
    return null;
  });
}

export const isoDate = d => {
  const z = new Date(d);
  return `${z.getFullYear()}-${String(z.getMonth() + 1).padStart(2, '0')}-${String(z.getDate()).padStart(2, '0')}`;
};
