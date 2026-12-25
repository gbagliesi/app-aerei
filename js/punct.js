// Storico di puntualità di un volo: calcoli sui dati raccolti dal Worker (worker/history.js). Nessuna richiesta di rete.

export const MIN_FLIGHTS = 5; // sotto questa soglia niente percentuali: direbbero poco
const ON_TIME = 15;           // minuti: soglia usata di solito per la puntualità

const prevDay = d => new Date(Date.parse(`${d}T12:00:00Z`) - 86400e3).toISOString().slice(0, 10);
const mins = s => +s.slice(0, 2) * 60 + +s.slice(3, 5);

/** Unisce i due lati in una riga per volo, dal più recente: [{ day (di partenza), dep, arr }]. */
export function joinSides(h) {
  const rows = new Map((h?.dep?.flights || []).map(x => [x.day, { day: x.day, dep: x, arr: null }]));
  // volo notturno: atterra il giorno dopo la partenza, quindi a un'ora "precedente"
  const depTime = h?.dep?.flights?.length ? mins(h.dep.flights[h.dep.flights.length - 1].sched) : null;
  for (const a of h?.arr?.flights || []) {
    const day = depTime != null && mins(a.sched) < depTime - 180 ? prevDay(a.day) : a.day;
    const r = rows.get(day);
    if (r) r.arr = a; else rows.set(day, { day, dep: null, arr: a });
  }
  return [...rows.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
}

/** Statistiche su un solo lato: l'arrivo se ha abbastanza voli, altrimenti quello che ne ha di più. */
export function punctuality(rows) {
  const known = s => rows.filter(r => r[s]?.delay != null);
  const A = known('arr'), D = known('dep');
  const side = A.length >= MIN_FLIGHTS || A.length >= D.length ? 'arr' : 'dep';
  const delays = (side === 'arr' ? A : D).map(r => r[side].delay).sort((a, b) => a - b), n = delays.length, m = n >> 1;
  const state = s => rows.filter(r => r.arr?.state === s || r.dep?.state === s).length;
  return {
    side, n, enough: n >= MIN_FLIGHTS,
    onTime: n ? Math.round(delays.filter(d => d <= ON_TIME).length / n * 100) : null,
    median: n ? (n % 2 ? delays[m] : Math.round((delays[m - 1] + delays[m]) / 2)) : null,
    max: n ? delays[n - 1] : null,
    over60: delays.filter(d => d >= 60).length,
    canceled: state('canceled'), diverted: state('diverted'),
    approx: (side === 'arr' ? A : D).filter(r => r[side].approx).length,
  };
}
