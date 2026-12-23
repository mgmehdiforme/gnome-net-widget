import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bandsFromMask } from '../src/lib.js';
import { analyse, compare, current, fitsLock, parseRadio, parseSamples, RULES } from '../src/radio.js';

// Reply fields in the format of a ZLT X21 (carrier aggregation 3+3+1).
const REAL = { network_type_str: '4G+', RSRP: '-76', RSRQ: '-17', SINR: '-9', PCI: '123+123+123', FREQ: '1450+1300+300', bandwidth: '15+20+20', currentband: '3+3+1' };
const B31 = REAL;
const B7 = { ...REAL, PCI: '101', FREQ: '3100', bandwidth: '20', currentband: '7', SINR: '14' };
const B13S = { ...REAL, PCI: '123+123', FREQ: '1450+300', currentband: '3+1' };
const T0 = new Date(2026, 0, 5, 0, 0, 0).getTime() / 1000;

let seed = 1;
const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

/** hours of samples; pick(hour) → { r, mbps }. One sample per 30 s, a speed test every 40 min. */
function make(hours, pick, from = 0) {
    const out = [];
    for (let i = 0; i < hours * 120; i++) {
        const t = T0 + from * 3600 + i * 30, h = from + i / 120, p = pick(Math.floor(h), h % 24);
        const rec = { t, m: 'a', r: p.r, lat: { ms: p.ms ?? 60, jit: 5, loss: 0 }, vpn: p.vpn };
        if (i % 80 === 40) rec.dl = { mbps: p.mbps * (0.85 + 0.3 * noise()), used: 8e6, r: p.load ?? p.r, ...p.dl };
        out.push(rec);
    }
    return out;
}

test('parseRadio reads carrier aggregation, primary cell and 5G', () => {
    const r = parseRadio(REAL);
    assert.deepEqual(r.bands4, ['1', '3']);
    assert.equal(r.set, '4G B1+B3');
    assert.equal(r.primary, 'B3');
    assert.deepEqual([r.cell.pci, r.cell.freq, r.mhz], ['123', '1450', 55]);
    assert.equal(parseRadio({ ...REAL, currentband_5g: 'n78', SINR_5G: '11' }).set, '4G B1+B3 & 5G n78');
    assert.equal(parseRadio({ currentband: '' }), null);
});

test('bandsFromMask and broken sample lines', () => {
    assert.deepEqual(bandsFromMask('8000000085'), ['1', '3', '8', '40']);
    assert.deepEqual(bandsFromMask('nope'), []);
    assert.equal(parseSamples('{"t":1,"r":{}}\n{"t":2,"r"\n\n').length, 1);
});

test('no advice before two days, however clear the data looks', () => {
    const { ready, verdict } = analyse(make(40, h => h % 2 ? { r: B7, mbps: 60 } : { r: B31, mbps: 5 }));
    assert.equal(ready, false);
    assert.equal(verdict.kind, 'collecting');
});

test('two days with the computer mostly off are not enough either', () => {
    const recs = make(50, () => ({ r: B31, mbps: 10 })).filter(r => ((r.t - T0) / 3600) % 24 < 4);
    assert.equal(analyse(recs).verdict.kind, 'collecting');
});

test('a clearly faster band becomes a candidate lock, not a proven one', () => {
    const rep = analyse(make(50, h => h % 3 === 0 ? { r: B7, mbps: 40 } : { r: B31, mbps: 12 }));
    assert.equal(rep.verdict.kind, 'candidate');
    assert.deepEqual(rep.verdict.lock, { kind: 'bands4', bands: ['7'] });
    assert.match(rep.verdict.steps.join(' '), /Band7/);
    assert.match(rep.verdict.steps.join(' '), /undo/i);
});

test('time of day is not mistaken for a better band', () => {
    // B7 is only used at night, when everything is fast. Same speed at equal hours.
    const rep = analyse(make(50, (h, hod) => {
        const fast = hod < 6;
        return { r: fast && h % 2 ? B7 : B31, mbps: fast ? 50 : 8 };
    }));
    assert.notEqual(rep.verdict.kind, 'candidate');
});

test('equal bands: stay on automatic', () => {
    const rep = analyse(make(50, h => ({ r: h % 2 ? B7 : B31, mbps: 20 })));
    assert.equal(rep.verdict.kind, 'keep-auto');
    assert.equal(rep.final, true);
});

test('one configuration only: propose trials instead of guessing', () => {
    const rep = analyse(make(50, () => ({ r: B31, mbps: 10 })), { supported4: ['1', '3', '7'] });
    assert.equal(rep.verdict.kind, 'one-config');
    assert.deepEqual(rep.ideas.map(i => i.lock.bands.join()), ['1', '7']);
    assert.ok(rep.notes.some(n => n.kind === 'noise'), 'strong but noisy signal is explained');
});

test('extra carriers cannot be forced by a lock', () => {
    const rep = analyse(make(50, h => h % 3 === 0 ? { r: B13S, mbps: 40 } : { r: { ...REAL, PCI: '123', FREQ: '1450', currentband: '3' }, mbps: 10 }));
    assert.equal(rep.verdict.kind, 'not-lockable');
});

test('a faster cell on the same bands gives a cell lock', () => {
    const other = { ...REAL, PCI: '77+77+77' };
    const rep = analyse(make(50, h => h % 3 === 0 ? { r: other, mbps: 40 } : { r: B31, mbps: 10 }));
    assert.deepEqual(rep.verdict.lock, { kind: 'cell4', pci: '77', freq: '1450' });
});

test('speed is credited to the bands used under load', () => {
    const idle = { ...REAL, PCI: '123', FREQ: '1450', currentband: '3' };
    const rep = analyse(make(50, () => ({ r: idle, load: B31, mbps: 30 })));
    assert.equal(rep.sets.find(s => s.key === '4G B1+B3').tests > 60, true);
    assert.equal(rep.sets.find(s => s.key === '4G B3').tests, 0);
});

test('tests that changed cell, or ran without the usual VPN, are not used', () => {
    assert.equal(analyse(make(50, () => ({ r: B31, mbps: 30, dl: { moved: 1 } }))).verdict.kind, 'no-speed');
    const rep = analyse(make(50, h => h % 5 === 0 ? { r: B7, mbps: 90 } : { r: B31, mbps: 10, vpn: 1 }));
    assert.ok(rep.mixedVpn);
    assert.notEqual(rep.verdict.kind, 'candidate');
});

test('busy evenings are reported as a network problem', () => {
    const rep = analyse(make(50, (h, hod) => ({ r: B31, mbps: hod >= 18 ? 4 : 25 })));
    assert.ok(rep.notes.some(n => n.kind === 'busy'));
});

const LOCK = { kind: 'bands4', bands: ['7'] };
const hour = h => T0 + h * 3600;
test('a lock trial: one good period is promising, two are confirmed', () => {
    const recs = [...make(50, () => ({ r: B31, mbps: 10 })), ...make(24, () => ({ r: B7, mbps: 25 }), 50),
        ...make(24, () => ({ r: B31, mbps: 10 }), 74), ...make(24, () => ({ r: B7, mbps: 25 }), 98)];
    const one = analyse(recs.filter(r => r.t < hour(74)), { trials: { active: { lock: LOCK, from: hour(50) }, done: [] } });
    assert.equal(one.verdict.kind, 'promising');
    const two = analyse(recs, { trials: { done: [{ lock: LOCK, from: hour(50), to: hour(74) }, { lock: LOCK, from: hour(98), to: hour(122) }] } });
    assert.equal(two.verdict.kind, 'confirmed');
    assert.ok(two.trials[0].gain > 1 && two.trials[0].gain < 2.2, String(two.trials[0].gain));
});

test('a lock that made things worse is never suggested again', () => {
    const recs = [...make(50, h => h % 3 === 0 ? { r: B7, mbps: 40 } : { r: B31, mbps: 12 }), ...make(24, () => ({ r: B7, mbps: 3 }), 50)];
    const rep = analyse(recs, { trials: { done: [{ lock: LOCK, from: hour(50), to: hour(74) }] } });
    assert.equal(rep.trials[0].result, 'worse');
    assert.notEqual(rep.verdict.lock?.bands?.join(), '7');
});

test('a lock that is not really active is detected', () => {
    const recs = [...make(50, () => ({ r: B31, mbps: 10 })), ...make(5, () => ({ r: B31, mbps: 10 }), 50)];
    const rep = analyse(recs, { trials: { active: { lock: LOCK, from: hour(50) } } });
    assert.equal(rep.trials[0].result, 'not-active');
    assert.equal(fitsLock(parseRadio(B7), LOCK), true);
});

test('random data almost never produces a lock recommendation', () => {
    let wrong = 0;
    for (let k = 0; k < 60; k++) {
        const rep = analyse(make(50, h => ({ r: (h * 7 + k) % 3 ? B31 : B7, mbps: 6 + 40 * noise() ** 2 })));
        if (rep.verdict.kind === 'candidate') wrong++;
    }
    assert.ok(wrong <= 6, `${wrong} of 60 false recommendations`);
});

test('compare needs enough hours, days and shared times of day', () => {
    const few = [{ day: 'a', part: 1, y: 3 }];
    assert.equal(compare(few, few).enough, false);
    assert.ok(RULES.minGain >= 0.2);
});

test('while a suggested lock is being tested the advice does not flip', () => {
    const before = make(50, h => h % 3 === 0 ? { r: B7, mbps: 40 } : { r: B31, mbps: 12 });
    const active = { lock: LOCK, from: hour(50) };
    assert.equal(analyse(before, { trials: { active } }).verdict.kind, 'testing');
    const rep = analyse([...before, ...make(5, () => ({ r: B7, mbps: 40 }), 50)], { trials: { active } });
    assert.equal(rep.verdict.kind, 'testing');
    assert.equal(rep.final, false);
    const stopped = analyse([...before, ...make(5, () => ({ r: B7, mbps: 40 }), 50)], { trials: { done: [{ ...active, to: hour(55) }] } });
    assert.equal(stopped.verdict.kind, 'candidate', 'a test stopped early does not count as tried');
});

test('a lock that did not help while still on: turn it off', () => {
    const recs = [...make(50, () => ({ r: B31, mbps: 20 })), ...make(24, () => ({ r: B7, mbps: 4 }), 50)];
    assert.equal(analyse(recs, { trials: { active: { lock: LOCK, from: hour(50) } } }).verdict.kind, 'drop');
});

test('too little data on a rival is "inconclusive", never "automatic is best"', () => {
    const pick = h => h % 12 === 0 ? { r: B7, mbps: 30 } : { r: B31, mbps: 12 };
    const rep = analyse(make(50, pick));
    assert.equal(rep.verdict.kind, 'inconclusive');
    assert.equal(rep.final, false, 'speed tests must go on');
    assert.ok(['candidate', 'keep-auto'].includes(analyse(make(122, pick)).verdict.kind), 'bounded: an answer after five days');
});

test('a result outlives the raw samples', () => {
    const live = analyse(make(50, () => ({ r: B31, mbps: 10 })));
    const saved = { at: 1000, report: JSON.parse(JSON.stringify(live)) };
    const later = analyse([]);
    assert.equal(later.verdict.kind, 'collecting');
    assert.equal(current(later, saved, {}).verdict.kind, 'one-config');
    assert.equal(current(later, saved, { active: { from: 2000 } }).verdict.kind, 'collecting');
});

test('a second period counts only when it wins by itself', () => {
    const recs = [...make(50, () => ({ r: B31, mbps: 10 })), ...make(24, () => ({ r: B7, mbps: 25 }), 50), ...make(24, () => ({ r: B31, mbps: 10 }), 74)];
    const done = [{ lock: LOCK, from: hour(50), to: hour(74) }];
    const minutes = [...recs, ...make(1, () => ({ r: B7, mbps: 25 }), 98)];
    const on = analyse(minutes, { trials: { done, active: { lock: LOCK, from: hour(98) } } });
    assert.equal(on.verdict.kind, 'testing');
    assert.equal(on.trials[0].cycles, 1);
    const stopped = analyse(minutes, { trials: { done: [...done, { lock: LOCK, from: hour(98), to: hour(99) }] } });
    assert.equal(stopped.verdict.kind, 'promising', 'still only one real win');
});

// What the monitor leaves of a day after two weeks: its speed tests.
const old = recs => recs.filter(r => r.dl);
test('the advice survives when old samples are thinned out', () => {
    const first = make(50, h => h % 3 === 0 ? { r: B7, mbps: 40 } : { r: B31, mbps: 12 });
    const quiet = make(24 * 14, () => ({ r: B31, mbps: 12 }), 50).map(({ dl, ...r }) => r);      // tests have stopped
    const rep = analyse([...old(first), ...quiet]);
    assert.equal(rep.verdict.kind, 'candidate');
    assert.deepEqual(rep.verdict.lock.bands, ['7']);
});

test('a lock tested weeks later still has its comparison', () => {
    const quiet = make(24 * 14, () => ({ r: B31, mbps: 12 }), 50).map(({ dl, ...r }) => r);
    const at = 50 + 24 * 14;
    const recs = [...old(make(50, () => ({ r: B31, mbps: 12 }))), ...quiet, ...make(24, () => ({ r: B7, mbps: 40 }), at)];
    assert.equal(analyse(recs, { trials: { active: { lock: LOCK, from: hour(at) } } }).verdict.kind, 'promising');
});

test('a saved answer is dropped once a lock was tested after it', () => {
    const live = analyse(make(50, () => ({ r: B31, mbps: 10 })));
    const none = analyse([]);
    assert.equal(current(none, { at: 1000, report: live }, { done: [{ from: 1500, to: 2000 }] }).verdict.kind, 'collecting');
    assert.equal(current(none, { at: 3000, report: live }, { done: [{ from: 1500, to: 2000 }] }).verdict.kind, 'one-config');
});

test('lock test results stay after the clean-up', () => {
    // The clean-up keeps speed tests, plus everything in the first 4 days of a lock test.
    const clean = (recs, ps) => recs.filter(r => r.dl || ps.some(p => r.t >= p.from && r.t < Math.min(p.to ?? Infinity, p.from + 4 * 86400)));
    const recs = mbps => [...make(50, () => ({ r: B31, mbps: 12 })), ...make(24, () => ({ r: B7, mbps }), 50),
        ...make(24, () => ({ r: B31, mbps: 12 }), 74), ...make(24 * 8, () => ({ r: B7, mbps }), 98)];
    const one = { lock: LOCK, from: hour(50), to: hour(74) };
    for (const [mbps, done, active, kind, result] of [
        [30, [one], { lock: LOCK, from: hour(98) }, 'confirmed', 'confirmed'],
        [30, [one], null, 'promising', 'promising'],
        [3, [one], null, null, 'worse'],
    ]) {
        const trials = { done, active }, ps = [...done, active].filter(Boolean);
        const data = active ? recs(mbps) : recs(mbps).filter(r => r.t < hour(98));
        for (const rep of [analyse(data, { trials }), analyse(clean(data, ps), { trials })]) {
            assert.equal(rep.trials[0].result, result);
            if (kind) assert.equal(rep.verdict.kind, kind);
        }
    }
});
