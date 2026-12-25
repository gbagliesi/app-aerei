// "Possibile rimborso": calcola da solo, con gli orari già presenti nell'app, se un volo in ritardo, cancellato o
// dirottato può dare diritto alla compensazione prevista dal regolamento (CE) 261/2004 o dalla norma britannica UK261.
// È un'indicazione: la causa del ritardo (circostanze eccezionali), le coincidenze e il preavviso non si conoscono.
//
// Regole verificate il 25/12/2026:
// - ritardo all'arrivo di almeno 3 ore; fino a 1500 km 250 €, oltre 1500 km dentro l'UE o fino a 3500 km 400 €, oltre 600 €;
//   sui 600 € la compagnia può dimezzare se il ritardo è sotto le 4 ore. UK261: 220 / 350 / 520 £ (260 sotto le 4 ore).
// - il regolamento (UE) 2026/2202 modifica il 261/2004 ma si applica dal 23/10/2027: importi uguali, il ritardo deve
//   SUPERARE le 3 ore e la richiesta va presentata entro 9 mesi dalla partenza.
import { distanceKm } from './demo.js';

export const REFORM_FROM = '2027-10-23';
const H3 = 180, H4 = 240, H5 = 300;
// l'arrivo legale è l'apertura del primo portellone, qualche minuto dopo l'atterraggio: poco sotto le 3 ore è "al limite"
const NEAR = 165;
// oltre due giorni di differenza è quasi sempre un orario abbinato al giorno sbagliato
const MAX_DELAY = 48 * 60;

// Paesi dai prefissi ICAO degli aeroporti: UE, più Islanda, Norvegia e Svizzera, a cui il regolamento si applica
const EU_PREFIX = new Set(['EB', 'ED', 'ET', 'EE', 'EF', 'EH', 'EI', 'EK', 'EL', 'EN', 'EP', 'ES', 'EV', 'EY', 'BI', 'GC', 'GE',
  'LB', 'LC', 'LD', 'LE', 'LF', 'LG', 'LH', 'LI', 'LJ', 'LK', 'LM', 'LO', 'LP', 'LR', 'LS', 'LZ']);
// regioni ultraperiferiche francesi: Guadalupa, Martinica, Saint-Martin, Guyana, Riunione, Mayotte
const EU_EXTRA = new Set(['TFFR', 'TFFF', 'TFFG', 'SOCA', 'FMEE', 'FMEP', 'FMCZ']);
// Fær Øer, Svalbard, Cipro Nord: fuori dal regolamento
const EU_NOT = new Set(['EKVG', 'ENSB', 'LCEN']);

export function zoneOf(icao) {
  const c = (icao || '').toUpperCase();
  if (c.length !== 4) return null;
  if (EU_NOT.has(c)) return 'other';
  if (EU_EXTRA.has(c) || EU_PREFIX.has(c.slice(0, 2))) return 'eu';
  // Jersey, Guernsey, Alderney e Isola di Man non fanno parte del Regno Unito
  if (c.startsWith('EG')) return c.startsWith('EGJ') || c === 'EGNS' ? 'other' : 'uk';
  return 'other';
}

// Compagnie con licenza UE/SEE/svizzera e britannica (sigle IATA): contano solo per i voli che partono da fuori
const EU_AIRLINES = new Set(['2L', '4Y', '6B', 'A3', 'A5', 'AF', 'AY', 'AZ', 'BF', 'BT', 'CL', 'D8', 'DE', 'DK', 'DS', 'DX', 'DY', 'E4', 'EC',
  'EI', 'EN', 'EW', 'FB', 'FI', 'FR', 'GQ', 'H4', 'HV', 'I2', 'IB', 'KL', 'KM', 'LG', 'LH', 'LO', 'LX', 'N0', 'NO', 'NT', 'OA', 'OR', 'OS', 'OU',
  'QS', 'RO', 'S4', 'SK', 'SN', 'SS', 'TB', 'TO', 'TP', 'UX', 'V7', 'VL', 'VY', 'W4', 'W6', 'WF', 'WK', 'X3', 'XK', 'XR', 'YW']);
const UK_AIRLINES = new Set(['BA', 'BY', 'LM', 'LS', 'RK', 'VS', 'W9', 'Z0']);
// extraeuropee più comuni: verso l'UE o il Regno Unito il regolamento non vale, inutile lasciare il dubbio
const OTHER_AIRLINES = new Set(['3O', '5F', '5W', '6E', '6H', 'AA', 'AC', 'AI', 'AR', 'AT', 'AV', 'B6', 'BJ', 'BR', 'CA', 'CI', 'CX', 'CZ', 'DL', 'EK', 'ET', 'EY',
  'F3', 'G9', 'GF', 'HU', 'IZ', 'J2', 'JL', 'JU', 'KC', 'KE', 'KQ', 'KU', 'LA', 'LY', 'ME', 'MF', 'MH', 'MS', 'MU', 'NH', 'OZ', 'PC', 'QF', 'QR',
  'RJ', 'SQ', 'SV', 'TG', 'TK', 'TS', 'TU', 'UA', 'UL', 'VF', 'VN', 'WS', 'WY', 'XQ', 'XY', 'YM', 'ZF']);
// easyJet vende tutto con la sigla U2 e Wizz anche i voli della società britannica: decide il nominativo radio
const BY_CALLSIGN = { EZY: 'uk', EJU: 'eu', EZS: 'eu', WUK: 'uk', RUK: 'uk', WZZ: 'eu', WMT: 'eu' };

/** 'eu' | 'uk' | 'other' | null (in nessun elenco) del vettore che opera il volo, se si conosce. */
export function carrierZone(f) {
  const cs = BY_CALLSIGN[(f.callSign || '').slice(0, 3).toUpperCase()];
  if (cs) return cs;
  const code = (f._opBy || f.airline?.iata || f.number || '').toUpperCase().slice(0, 2);
  return EU_AIRLINES.has(code) ? 'eu' : UK_AIRLINES.has(code) ? 'uk' : OTHER_AIRLINES.has(code) ? 'other' : null;
}

/** Norma applicabile: { law: 'eu'|'uk', sure } oppure null. sure = false: dipende dalla licenza della compagnia. */
export function lawFor(f, depZone, arrZone) {
  if (depZone === 'eu' || depZone === 'uk') return { law: depZone, sure: true };
  if (depZone !== 'other' || (arrZone !== 'eu' && arrZone !== 'uk')) return null;
  const c = carrierZone(f);
  // verso l'UE solo vettori UE; verso il Regno Unito vettori britannici o UE
  if (c === 'other' || (c === 'uk' && arrZone === 'eu')) return null;
  return { law: arrZone, sure: !!c };
}

const ms = t => (t?.utc ? Date.parse(t.utc) : NaN);
const diff = (sched, best) => { const d = Math.round((ms(best) - ms(sched)) / 60e3); return Number.isFinite(d) && Math.abs(d) <= MAX_DELAY ? d : null; };

/** Ritardo all'arrivo in minuti: { min, basis } con basis 'actual' (arrivato), 'eta' (stima di arrivo) o 'dep'
 *  (si conosce solo il ritardo in partenza). */
export function arrivalDelay(f) {
  const landed = diff(f.arr?.sched, f.arr?.actual);
  if (landed != null) return { min: landed, basis: 'actual' };
  const eta = diff(f.arr?.sched, f.arr?.revised);
  const dep = diff(f.dep?.sched, f.dep?.actual || f.dep?.revised);
  // stima di arrivo rimasta indietro rispetto a un forte ritardo in partenza: in volo si recupera al massimo un'ora circa
  if (eta != null && (dep == null || eta >= dep - 60)) return { min: eta, basis: f.status === 'Arrived' ? 'actual' : 'eta' };
  return dep != null ? { min: dep, basis: 'dep' } : null;
}

/** Importo per passeggero, o null se la distanza non è nota. `min` = ritardo in minuti (null = cancellazione). */
export function amountFor(law, km, intra, min = null) {
  if (km == null) return null;
  const [a, b, c] = law === 'uk' ? [220, 350, 520] : [250, 400, 600];
  const full = km <= 1500 ? a : intra || km <= 3500 ? b : c;
  const halved = full === c && min != null && min < H4;
  return { value: halved ? c / 2 : full, halved, currency: law === 'uk' ? '£' : '€' };
}

/**
 * Valuta un volo. depAp/arrAp: dati dell'aeroporto (icao, lat, lon) se noti.
 * Restituisce null se non c'è nulla da segnalare, altrimenti
 * { kind: 'delay'|'near'|'cancel'|'divert', law, sure, min, basis, km, amount, refund, reform, swiss }.
 */
export function assess(f, depAp, arrAp) {
  if (!f || f.isCargo) return null;
  const A = { ...depAp, icao: depAp?.icao || f.dep?.icao }, B = { ...arrAp, icao: arrAp?.icao || f.arr?.icao };
  const dz = zoneOf(A.icao), az = zoneOf(B.icao), law = lawFor(f, dz, az);
  if (!law) return null;
  // distanceKm dà un valore convenzionale quando mancano le coordinate: qui serve quella vera o niente
  const known = [A, B].every(p => p.lat != null && p.lon != null);
  const km = known ? Math.round(distanceKm(A, B)) : null;
  const intra = law.law === 'eu' && dz === 'eu' && az === 'eu';
  const reform = law.law === 'eu' && (f.dep?.sched?.local || f.arr?.sched?.local || '').slice(0, 10) >= REFORM_FROM;
  const out = { ...law, km, reform, swiss: [A, B].some(p => /^LS/i.test(p.icao || '')), min: null, basis: null, refund: false };
  if (f.status === 'Canceled') return { ...out, kind: 'cancel', refund: true, amount: amountFor(law.law, km, intra) };
  if (f.status === 'Diverted') return { ...out, kind: 'divert', amount: amountFor(law.law, km, intra) };
  const d = arrivalDelay(f);
  if (!d) return null;
  const over = reform ? d.min > H3 : d.min >= H3;
  // al limite solo a volo arrivato: una stima sotto le 3 ore non è ancora una notizia
  if (!over && !(d.basis === 'actual' && d.min >= NEAR)) return null;
  const gone = ['Departed', 'EnRoute', 'Approaching', 'Arrived'].includes(f.status) || !!f.arr?.actual;
  const depMin = diff(f.dep?.sched, f.dep?.revised);
  return { ...out, kind: over ? 'delay' : 'near', ...d, refund: !gone && depMin >= H5, amount: amountFor(law.law, km, intra, d.min) };
}
