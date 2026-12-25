// Test del calcolo "possibile rimborso" (js/compensation.js). Uso: node tools/test-compensation.mjs
import assert from 'node:assert/strict';
import { assess } from '../js/compensation.js';
import { airportByIata } from '../js/airports.js';

const T0 = Date.parse('2026-12-20T10:00:00Z');
const t = (min, base = T0) => { const s = new Date(base + min * 60e3).toISOString(); return { utc: s, local: `${s.slice(0, 10)} ${s.slice(11, 16)}+00:00` }; };
/** Volo di 2 ore; dep/arr = ritardi in minuti, landed = arrivo effettivo. */
const run = (from, to, number, { dep, eta, landed, base = T0, ...o } = {}) => {
  const f = {
    number, airline: { iata: number.slice(0, 2) }, status: landed != null ? 'Arrived' : 'Expected',
    dep: { iata: from, sched: t(0, base), revised: dep != null ? t(dep, base) : null },
    arr: { iata: to, sched: t(120, base), revised: eta != null ? t(120 + eta, base) : null, actual: landed != null ? t(120 + landed, base) : null }, ...o,
  };
  const r = assess(f, airportByIata(from), airportByIata(to));
  return r && { ...r, eur: r.amount && `${r.amount.value}${r.amount.currency}` };
};
const is = (r, want) => { if (want === null) return assert.equal(r, null); for (const k in want) assert.deepEqual(r?.[k], want[k], `${k}: ${JSON.stringify(r)}`); };

// soglia delle 3 ore, e caso al limite solo a volo arrivato
is(run('PSA', 'BRI', 'FR1', { landed: 180 }), { kind: 'delay', eur: '250€', sure: true, basis: 'actual' });
is(run('PSA', 'BRI', 'FR1', { landed: 170 }), { kind: 'near' });
is(run('PSA', 'BRI', 'FR1', { landed: 160 }), null);
is(run('PSA', 'BRI', 'FR1', { eta: 170 }), null);
is(run('PSA', 'BRI', 'FR1', { landed: -10 }), null);
// importi per distanza; dentro l'UE mai oltre 400 €, sotto le 4 ore si dimezza solo il massimo
is(run('FCO', 'TFS', 'FR1', { landed: 200 }), { eur: '400€' });
is(run('HEL', 'TFS', 'AY1', { landed: 200 }), { eur: '400€' });
is(run('FCO', 'JFK', 'DL1', { landed: 200 }), { eur: '300€', sure: true });
is(run('FCO', 'JFK', 'DL1', { landed: 240 }), { eur: '600€' });
// ambito: da fuori verso l'UE solo compagnie UE
is(run('JFK', 'FCO', 'AZ1', { landed: 300 }), { eur: '600€', law: 'eu', sure: true });
is(run('JFK', 'FCO', 'BA1', { landed: 300 }), null);
is(run('JFK', 'FCO', 'DL1', { landed: 300 }), null);
is(run('JFK', 'LHR', 'AA1', { landed: 300 }), null);
is(run('JFK', 'FCO', 'ZZ1', { landed: 300 }), { sure: false });
is(run('CAI', 'MXP', 'U21', { landed: 300, callSign: 'EJU12' }), { sure: true });
is(run('CAI', 'MXP', 'U21', { landed: 300, callSign: 'EZY12' }), null);
is(run('JFK', 'DXB', 'EK1', { landed: 300 }), null);
// Regno Unito
is(run('LHR', 'FCO', 'BA1', { landed: 200 }), { law: 'uk', eur: '220£' });
is(run('LHR', 'JFK', 'AA1', { landed: 200 }), { eur: '260£' });
is(run('FCO', 'LHR', 'BA1', { landed: 200 }), { law: 'eu', eur: '250€' });
is(run('JFK', 'LHR', 'BA1', { landed: 250 }), { law: 'uk', eur: '520£' });
is(run('ZRH', 'FCO', 'LX1', { landed: 200 }), { law: 'eu', swiss: true });
// si conosce solo la partenza, o la stima di arrivo è rimasta all'orario programmato
is(run('PSA', 'BRI', 'FR1', { dep: 200 }), { kind: 'delay', basis: 'dep', refund: false });
is(run('PSA', 'BRI', 'FR1', { dep: 320, eta: 0 }), { basis: 'dep', refund: true });
is(run('PSA', 'BRI', 'FR1', { dep: 200, eta: 170 }), null);
is(run('PSA', 'BRI', 'FR1', { dep: 320, eta: 300, status: 'EnRoute' }), { basis: 'eta', refund: false });
// cancellati, dirottati, orari di un altro giorno, cargo, coordinate mancanti
is(run('PSA', 'BRI', 'FR1', { status: 'Canceled' }), { kind: 'cancel', eur: '250€', refund: true });
is(run('PSA', 'BRI', 'FR1', { status: 'Diverted' }), { kind: 'divert' });
is(run('PSA', 'BRI', 'FR1', { status: 'CanceledUncertain' }), null);
is(run('PSA', 'BRI', 'FR1', { landed: 72 * 60 }), null);
is(run('PSA', 'BRI', 'FR1', { landed: 300, isCargo: true }), null);
is(assess({ number: 'FR1', status: 'Canceled', dep: { icao: 'LIRP' }, arr: {} }), { kind: 'cancel', km: null, amount: null });
// regolamento (UE) 2026/2202: dal 23/10/2027 il ritardo deve superare le 3 ore
const R = Date.parse('2027-10-23T10:00:00Z');
is(run('PSA', 'BRI', 'FR1', { landed: 180, base: R }), { kind: 'near', reform: true });
is(run('PSA', 'BRI', 'FR1', { landed: 181, base: R }), { kind: 'delay' });
is(run('PSA', 'BRI', 'FR1', { landed: 180, base: R - 86400e3 }), { kind: 'delay', reform: false });
console.log('ok');
