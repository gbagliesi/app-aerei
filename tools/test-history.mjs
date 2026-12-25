// Test dello storico di puntualità: esiti ricavati dalle righe dei tabelloni e statistiche. Uso: node tools/test-history.mjs
import assert from 'node:assert/strict';
import { outcome } from '../worker/history.js';
import { joinSides, punctuality } from '../js/punct.js';

const S = '2026-12-20T10:00', o = (x, n = 'A') => outcome({ schedDate: S, ...x }, n);
assert.deepEqual(o({ actual: '10:12', status: 'Atterrato' }), { delay: 12, approx: 0, state: null });
assert.equal(o({ actual: '09:40', status: 'Atterrato' }).delay, -20);
assert.equal(outcome({ schedDate: '2026-12-20T23:50', actual: '00:30', status: 'Atterrato' }, 'A').delay, 40);
assert.equal(outcome({ schedDate: '2026-12-20T00:10', actual: '23:55', status: 'Atterrato' }, 'A').delay, -15);
assert.equal(outcome({ schedDate: '2026-12-20T23:00', actualAt: '2026-12-21T13:00', status: 'Atterrato' }, 'A').delay, 840);
assert.equal(o({ status: 'Cancellato', est: '10:00' }).state, 'canceled');
assert.equal(o({}), null);                                                        // nessuna notizia: non è "puntuale"
assert.equal(o({ est: '10:00', seenAt: '2026-12-20T07:00' }), null);              // stima letta troppo presto
assert.deepEqual(o({ est: '10:25', seenAt: '2026-12-20T10:05' }), { delay: 25, approx: 1, state: null });
assert.equal(o({ est: '10:25', seenAt: '2026-12-20T10:05' }, 'D'), null);         // la partenza può ancora slittare
assert.equal(o({ est: '10:25', status: 'Decollato' }, 'D').delay, 25);
assert.equal(o({ actual: '10:40', seenAt: '2026-12-20T09:00' }), null);           // "effettivo" nel futuro = stima
assert.equal(o({ actual: '10:00', status: 'Atterrato' }).approx, 1);              // atterrato, ma senza un orario pubblicato

const side = (iata, l) => ({ iata, flights: l.map(([day, sched, delay, state = null]) => ({ day, sched, delay, approx: 0, state })) });
let rows = joinSides({ dep: side('HKG', [['2026-12-20', '23:30', 5]]), arr: side('FCO', [['2026-12-21', '06:00', 9]]) });
assert.equal(rows.length, 1); assert.equal(rows[0].arr.delay, 9);
// due voli con la stessa sigla nello stesso giorno (a cavallo della mezzanotte)
rows = joinSides({ dep: side('TRN', [['2026-12-22', '22:50', 97], ['2026-12-23', '07:55', 0]]), arr: side('BRI', [['2026-12-23', '00:30', 97], ['2026-12-23', '09:40', -7]]) });
assert.deepEqual(rows.map(r => [r.day, r.dep.delay, r.arr.delay]), [['2026-12-23', 0, -7], ['2026-12-22', 97, 97]]);
rows = joinSides({ dep: null, arr: side('BRI', [['2026-12-14', '10:00', 0], ['2026-12-15', '10:00', 15], ['2026-12-16', '10:00', 16], ['2026-12-17', '10:00', 200], ['2026-12-18', '10:00', -4], ['2026-12-19', '10:00', null, 'canceled']]) });
const p = punctuality(rows);
assert.deepEqual([p.side, p.n, p.enough, p.onTime, p.median, p.over60, p.canceled], ['arr', 5, true, 60, 15, 1, 1]);
console.log('ok');
