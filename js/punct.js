// Storico di puntualità di un volo: calcoli sui dati raccolti dal Worker (worker/history.js). Nessuna richiesta di rete.

export const MIN_FLIGHTS = 5; // sotto questa soglia niente percentuali: direbbero poco
const ON_TIME = 15;           // minuti: soglia usata di solito per la puntualità

const at = x => Date.parse(`${x.day}T${x.sched}:00Z`) / 60e3; // orari locali letti come UTC: bastano per abbinare

/** Unisce i due lati in una riga per volo, dal più recente: [{ day (di partenza), dep, arr }]. */
export function joinSides(h) {
  const rows = (h?.dep?.flights || []).map(x => ({ day: x.day, t: at(x), dep: x, arr: null }));
  for (const a of h?.arr?.flights || []) {
    // l'ultima partenza prima dell'arrivo, entro 18 ore; 3 ore di margine per i fusi orari verso ovest
    const t = at(a), r = rows.filter(r => r.dep && !r.arr && r.t <= t + 180 && t - r.t <= 1080).sort((x, y) => y.t - x.t)[0];
    if (r) r.arr = a; else rows.push({ day: a.day, t, dep: null, arr: a });
  }
  return rows.sort((a, b) => b.t - a.t).map(({ t, ...r }) => r);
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
