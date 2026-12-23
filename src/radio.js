// Connection Advisor analysis: turns the monitor's samples into advice about
// band locks, cell locks and network mode. Pure functions, no GNOME imports, so
// the same code runs in the Advisor window, in report.js and in Node tests.
//
// Two levels of evidence, on purpose:
//  * candidate: the modem itself used different bands/cells and one did better.
//    That is a reason to TRY a lock, not proof (the modem also changes cells
//    because conditions change).
//  * confirmed / rejected: samples recorded while the lock was really active,
//    compared with automatic mode at the same times of day.

export const RULES = {
    sampleS: 30,
    spanHours: 48,          // two days from the first sample…
    extendHours: 120,       // keep measuring this long when two days are not conclusive
    needHours: 18,          // …with at least this many hours of real data
    minBlocks: 8,           // clock hours with a speed test, per option
    maxChance: 0.03,        // accepted risk that a "winner" is only luck
    minDays: 2,
    minShared: 2,           // times of day both options were seen in
    minGain: 0.20,          // smaller differences are not worth a lock
    trialHours: 20,         // covered hours of a lock before judging it
    weakRsrp: -110,
    okRsrp: -100,
    badSinr: 3,
    weakWifi: -70,
    dominant: 0.95,
};

const DAYPARTS = ['night (0–6)', 'morning (6–12)', 'afternoon (12–18)', 'evening (18–24)'];

// ------------------------------------------------------------------- helpers
const num = v => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};
const list = v => String(v ?? '').split('+').map(x => x.trim()).filter(Boolean);
const uniq = a => [...new Set(a)];
const digits = v => (String(v).match(/\d+/) || [''])[0];
export function median(a) {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const round = (v, d = 1) => v === null || v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d;
const byNumber = (a, b) => Number(a) - Number(b);
const plain = (v, unit) => v === null || v === undefined ? '–' : `${v} ${unit}`;

/** Small seeded generator: the same data always gives the same advice. */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ------------------------------------------------------------- one radio reading
/** Modem status fields → what the modem is attached to, and how well. */
export function parseRadio(r) {
    if (!r) return null;
    const bands4 = list(r.currentband).map(digits).filter(Boolean);
    const bands5 = list(r.currentband_5g).map(digits).filter(Boolean);
    if (!bands4.length && !bands5.length) return null;
    const pci = list(r.PCI), freq = list(r.FREQ), bw = list(r.bandwidth).map(num).filter(v => v !== null);
    const b4 = uniq(bands4).sort(byNumber), b5 = uniq(bands5).sort(byNumber);
    const label = [
        b4.length ? `4G ${b4.map(b => `B${b}`).join('+')}` : '',
        b5.length ? `5G ${b5.map(b => `n${b}`).join('+')}` : '',
    ].filter(Boolean).join(' & ');
    return {
        bands4: b4,
        bands5: b5,
        carriers: bands4.length + bands5.length,
        set: label,
        primary: bands4.length ? `B${bands4[0]}` : `n${bands5[0]}`,
        cell: bands4.length && pci[0] && freq[0]
            ? { kind: '4g', pci: pci[0], freq: freq[0], band: bands4[0], id: `B${bands4[0]} · cell ${pci[0]} · freq ${freq[0]}` }
            : null,
        rsrp: num(r.RSRP), rsrq: num(r.RSRQ), sinr: num(r.SINR),
        rsrp5: num(r.RSRP_5G), sinr5: num(r.SINR_5G),
        mhz: bw.length ? bw.reduce((x, y) => x + y, 0) : null,
        type: String(r.network_type_str || ''),
    };
}

/** JSONL text → records. Broken lines (power loss) are skipped. */
export function parseSamples(text) {
    const out = [];
    for (const line of String(text).split('\n')) {
        if (!line) continue;
        try {
            const j = JSON.parse(line);
            if (j && Number.isFinite(j.t) && j.r) out.push(j);
        } catch (e) { /* skip */ }
    }
    return out;
}

const dayKey = d => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Records of the most used modem → flat rows with local time info. */
export function toRows(records) {
    const count = {};
    for (const r of records) count[r.m] = (count[r.m] || 0) + 1;
    const modem = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
    const rows = [];
    for (const rec of records) {
        if (String(rec.m) !== String(modem)) continue;
        const radio = parseRadio(rec.r);
        if (!radio) continue;
        const d = new Date(rec.t * 1000);
        const row = {
            t: rec.t, hour: Math.floor(rec.t / 3600), day: dayKey(d), part: Math.floor(d.getHours() / 6),
            radio, ms: num(rec.lat?.ms), loss: num(rec.lat?.loss), wifi: num(rec.wifi), vpn: !!rec.vpn,
        };
        const dl = rec.dl;
        if (dl && num(dl.mbps) !== null && !dl.moved) {
            row.mbps = num(dl.mbps);
            row.loadRadio = parseRadio(dl.r) || radio;
        }
        rows.push(row);
    }
    return rows.sort((a, b) => a.t - b.t);
}

// ------------------------------------------------------------------ comparing
/** Speed tests → one value per clock hour, so a burst of tests counts once. */
function speedBlocks(rows, inGroup) {
    const m = new Map();
    for (const r of rows) {
        if (r.mbps === undefined || !inGroup(r.loadRadio, r)) continue;
        if (!m.has(r.hour)) m.set(r.hour, { day: r.day, part: r.part, v: [] });
        m.get(r.hour).v.push(r.mbps);
    }
    return [...m.values()].map(b => ({ day: b.day, part: b.part, y: Math.log(Math.max(0.05, median(b.v))) }));
}

function stratified(a, b) {
    let sum = 0, w = 0, shared = 0;
    for (let p = 0; p < 4; p++) {
        const x = a.filter(o => o.part === p).map(o => o.y), y = b.filter(o => o.part === p).map(o => o.y);
        if (!x.length || !y.length) continue;
        const k = (x.length * y.length) / (x.length + y.length);
        sum += k * (mean(x) - mean(y)); w += k; shared++;
    }
    return w ? { diff: sum / w, shared } : null;
}

/**
 * Speed of A relative to B, only between the same times of day.
 * `tests` = how many comparisons are made in total (keeps lucky winners out).
 */
export function compare(a, b, tests = 1, rules = RULES) {
    const days = x => new Set(x.map(o => o.day)).size;
    const base = stratified(a, b);
    const res = { gain: base ? Math.exp(base.diff) - 1 : null, enough: false, clear: false, low: null, high: null };
    if (!base || a.length < rules.minBlocks || b.length < rules.minBlocks ||
        days(a) < rules.minDays || days(b) < rules.minDays || base.shared < rules.minShared) return res;
    res.enough = true;
    const rand = rng(a.length * 7919 + b.length * 104729);
    const draw = x => {     // resample inside each time of day
        const out = [];
        for (let p = 0; p < 4; p++) {
            const g = x.filter(o => o.part === p);
            for (let i = 0; i < g.length; i++) out.push(g[Math.floor(rand() * g.length)]);
        }
        return out;
    };
    const sims = [];
    for (let i = 0; i < 1000; i++) sims.push(stratified(draw(a), draw(b)).diff);
    sims.sort((x, y) => x - y);
    res.low = Math.exp(sims[Math.floor(0.05 * (sims.length - 1))]) - 1;
    res.high = Math.exp(sims[Math.ceil(0.95 * (sims.length - 1))]) - 1;
    // Permutation test: shuffle the A/B labels inside each time of day and count
    // how often luck alone does as well. Reliable with few data points, where
    // the resampled range above is too optimistic.
    const pools = [0, 1, 2, 3].map(p => ({ p, n: a.filter(o => o.part === p).length, v: [...a, ...b].filter(o => o.part === p) }));
    const RUNS = 2000;
    let lucky = 0;
    for (let i = 0; i < RUNS; i++) {
        const x = [], y = [];
        for (const g of pools) {
            const v = [...g.v];
            for (let j = v.length - 1; j > 0; j--) { const k = Math.floor(rand() * (j + 1)); [v[j], v[k]] = [v[k], v[j]]; }
            x.push(...v.slice(0, g.n)); y.push(...v.slice(g.n));
        }
        if (stratified(x, y).diff >= base.diff - 1e-12) lucky++;
    }
    res.chance = (lucky + 1) / (RUNS + 1);
    res.clear = res.gain >= rules.minGain && res.chance <= rules.maxChance / Math.max(1, tests);
    return res;
}

function describe(rows, all, name) {
    const speeds = [];
    for (const r of all) if (r.mbps !== undefined && name(r.loadRadio, r)) speeds.push(r.mbps);
    const g = rows.filter(r => name(r.radio, r));
    const pick = f => median(g.map(f).filter(v => v !== null && v !== undefined));
    return {
        share: rows.length ? g.length / rows.length : 0,
        hours: round(g.length * RULES.sampleS / 3600),
        speed: round(median(speeds)), tests: speeds.length,
        ms: round(pick(r => r.ms), 0), loss: round(g.length ? mean(g.map(r => r.loss ?? 0)) * 100 : null, 1),
        rsrp: round(pick(r => r.radio.rsrp ?? r.radio.rsrp5), 0),
        sinr: round(pick(r => r.radio.sinr ?? r.radio.sinr5), 0),
    };
}

/** Table of options for one way of grouping (band set, primary band, cell). */
function options(rows, keyOf) {
    const keys = uniq([...rows.map(r => keyOf(r.radio)), ...rows.filter(r => r.loadRadio).map(r => keyOf(r.loadRadio))].filter(Boolean));
    return keys.map(k => ({
        key: k, ...describe(rows, rows, radio => keyOf(radio) === k),
        sample: (rows.find(r => r.loadRadio && keyOf(r.loadRadio) === k)?.loadRadio) || rows.find(r => keyOf(r.radio) === k)?.radio,
        blocks: speedBlocks(rows, radio => keyOf(radio) === k),
    })).sort((a, b) => b.share - a.share);
}

/** Rivals of the usual option that could still be usefully faster, for all we know. */
function unresolved(opts, rules) {
    const usual = opts[0];
    if (!usual) return [];
    const rivals = opts.slice(1).filter(o => o.share >= 0.03 || o.tests >= 4);
    return rivals.filter(o => {
        const c = compare(o.blocks, usual.blocks, rivals.length, rules);
        return !c.enough || (!c.clear && c.high >= rules.minGain);
    });
}

/** The option that clearly beats the one the modem uses most, if any. */
function winner(opts, rules) {
    const usual = opts[0];
    if (!usual || opts.length < 2) return null;
    const rivals = opts.slice(1);
    const good = rivals.map(o => ({ o, c: compare(o.blocks, usual.blocks, rivals.length, rules) }))
        .filter(x => x.c.clear).sort((a, b) => b.c.gain - a.c.gain);
    return good.length ? { best: good[0].o, usual, cmp: good[0].c } : null;
}

// --------------------------------------------------------------------- trials
/** Does a radio reading fit the lock the user says is active? */
export function fitsLock(radio, lock) {
    if (!lock) return true;
    if (lock.kind === 'bands4')
        return radio.bands4.length > 0 && radio.bands4.every(b => lock.bands.includes(b));
    if (lock.kind === 'cell4')
        return radio.cell?.pci === lock.pci && radio.cell?.freq === lock.freq;
    if (lock.kind === '4gonly') return radio.bands5.length === 0;
    return false;
}

export function lockLabel(lock) {
    if (lock.kind === 'bands4') return `4G band lock ${lock.bands.map(b => `B${b}`).join('+')}`;
    if (lock.kind === 'cell4') return `cell lock (freq ${lock.freq}, cell ${lock.pci})`;
    return '4G-only mode';
}

const inside = (t, p) => t >= p.from && t < (p.to ?? Infinity);

/** Compare each lock that was tried with automatic mode, same times of day. */
export function judgeTrials(rows, trials, rules = RULES) {
    const periods = [...(trials?.done || []), ...(trials?.active ? [trials.active] : [])].filter(p => p?.lock && Number.isFinite(p.from));
    const auto = rows.filter(r => !periods.some(p => inside(r.t, p)));
    const groups = new Map();
    for (const p of periods) {
        const k = JSON.stringify(p.lock);
        if (!groups.has(k)) groups.set(k, { lock: p.lock, periods: [] });
        groups.get(k).periods.push(p);
    }
    const autoBlocks = speedBlocks(auto, () => true);
    const out = [...groups.values()].map(g => {
        const during = rows.filter(r => g.periods.some(p => inside(r.t, p)));
        const fit = during.filter(r => fitsLock(r.radio, g.lock));
        const cmp = compare(speedBlocks(fit, radio => fitsLock(radio, g.lock)), autoBlocks, groups.size, { ...rules, minDays: 1 });
        const back = compare(autoBlocks, speedBlocks(fit, radio => fitsLock(radio, g.lock)), groups.size, { ...rules, minDays: 1 });
        const hours = fit.length * rules.sampleS / 3600;
        // A period counts as a win only on its own evidence, not on the pooled data.
        const own = p => {
            const all = during.filter(r => inside(r.t, p)), ok = all.filter(r => fitsLock(r.radio, g.lock));
            const h = ok.length * rules.sampleS / 3600;
            return { off: all.length >= 40 && ok.length < all.length * 0.5, hours: h,
                win: h >= rules.trialHours && compare(speedBlocks(ok, radio => fitsLock(radio, g.lock)), autoBlocks, 1, { ...rules, minDays: 1 }).clear };
        };
        const each = g.periods.map(own), cycles = each.filter(x => x.win).length;
        const now = each[g.periods.findIndex(p => p === trials.active)] || null;
        let result = 'running';
        if (during.length >= 40 && fit.length < during.length * 0.5) result = 'not-active';
        else if (hours >= rules.trialHours && cmp.enough) {
            if (cmp.clear) result = cycles >= 2 ? 'confirmed' : 'promising';
            else result = back.clear ? 'worse' : 'no-difference';
        }
        const sum = describe(fit, fit, () => true);
        return {
            lock: g.lock, label: lockLabel(g.lock), result, hours: round(hours), cycles, active: !!now,
            activeHours: now ? round(now.hours) : null, activeOff: !!now?.off, unfinished: !!now && now.hours < rules.trialHours,
            gain: cmp.gain, low: cmp.low, high: cmp.high, speed: sum.speed, ms: sum.ms, sinr: sum.sinr,
        };
    });
    return { list: out, auto, autoSpeed: describe(auto, auto, () => true) };
}

// --------------------------------------------------------------------- advice
const pct = g => `${Math.round(g * 100)}%`;

function lockSteps(lock) {
    const undo = 'To undo: open the same page, turn the lock off and save. If the modem has no internet for 5 minutes, do that first.';
    const hidden = 'No such page? Many operators hide it for normal accounts: only the modem’s top-level admin account sees it. Ask your operator, or skip this lock.';
    if (lock.kind === 'bands4') return [
        'Open the modem page and sign in, then go to Advanced Settings → Frequency Band.', hidden,
        `Turn on the 4G band lock and tick only ${lock.bands.map(b => `Band${b}`).join(' and ')}. Leave the 5G lock off.`,
        'Save. The modem restarts, which takes 1–3 minutes.', undo];
    if (lock.kind === 'cell4') return [
        'Open the modem page and sign in, then go to Advanced Settings → Local Physical Cell Locking.', hidden,
        `Turn on the 4G lock and add frequency point ${lock.freq} with physical cell ID ${lock.pci}.`,
        'Save. Remember: with a cell lock, you are offline whenever that one cell is down.', undo];
    return [
        'Open the modem page and sign in, then go to Network Setting → Network Mode.',
        'Choose 4G Only and save.', 'To undo: choose the 4G + 5G mode again.'];
}

function bandLock(win, opts) {
    const s = win.best.sample;
    if (!s.bands4.length || s.bands5.length) return null;
    const others = uniq(opts.filter(o => o !== win.best).flatMap(o => o.sample.bands4));
    return others.some(b => !s.bands4.includes(b)) ? { kind: 'bands4', bands: s.bands4 } : null;
}

/** Locks worth trying when the modem only ever used one configuration. */
function ideas(rows, usual, tried, supported4) {
    const out = [];
    const add = (lock, why) => {
        if (!tried.has(JSON.stringify(lock))) out.push({ lock, label: lockLabel(lock), why, steps: lockSteps(lock) });
    };
    const seen = usual.sample.bands4;
    if (seen.length && usual.sample.bands5.length)
        add({ kind: '4gonly' }, 'Shows whether the 5G part really helps here.');
    const primary = usual.sample.primary.slice(1);
    for (const b of seen.filter(x => seen.length > 1 && x !== primary))
        add({ kind: 'bands4', bands: [b] }, `Makes B${b} the main band instead of B${primary}. You lose carrier aggregation with the others, so it only wins if B${primary} is the noisy or crowded one.`);
    for (const b of (supported4 || []).filter(x => !seen.includes(x)))
        add({ kind: 'bands4', bands: [b] }, `Your modem supports B${b} but never used it. If the operator has it nearby, it may be less crowded.`);
    return out.slice(0, 4);
}

/**
 * Everything the Advisor shows.
 * trials: { active, done } lock periods, supported4: ['1','3',…] bands of the modem (optional).
 */
export function analyse(records, { trials = {}, supported4 = null, rules = RULES } = {}) {
    let rows = toRows(records);
    const vpnRows = rows.filter(r => r.vpn).length;
    const mixed = vpnRows > 0 && vpnRows < rows.length;
    const mainVpn = vpnRows * 2 >= rows.length;
    // A VPN changes the speed by itself: never compare tests across it.
    for (const r of rows) if (r.vpn !== mainVpn) { delete r.mbps; delete r.loadRadio; }
    const wifiAll = median(rows.map(r => r.wifi).filter(v => v !== null));
    for (const r of rows) if (r.wifi !== null && r.wifi < rules.weakWifi) { delete r.mbps; delete r.loadRadio; }

    const judged = judgeTrials(rows, trials, rules);
    const auto = judged.auto;
    const hours = auto.length * rules.sampleS / 3600;
    const days = new Set(auto.map(r => r.day)).size;
    const span = auto.length ? (auto[auto.length - 1].t - auto[0].t) / 3600 : 0;
    const ready = span >= rules.spanHours && hours >= rules.needHours && days >= rules.minDays;
    const sets = options(auto, x => x.set), cells = options(auto, x => x.cell?.id), primaries = options(auto, x => x.primary);
    const report = {
        ready, hours: round(hours), span: round(span), needHours: rules.needHours, days,
        progress: Math.min(1, span / rules.spanHours, hours / rules.needHours),
        overall: judged.autoSpeed, sets, cells, primaries, trials: judged.list,
        vpn: mainVpn, mixedVpn: mixed, verdict: null, notes: [], ideas: [],
        daily: [0, 1, 2, 3].map(p => {
            const g = auto.filter(r => r.part === p);
            const d = describe(g, g, () => true);
            return { part: DAYPARTS[p], speed: d.speed, tests: d.tests, ms: d.ms, sinr: d.sinr };
        }),
    };
    const o = report.overall;

    // --- things a lock does not fix (or that limit what can be concluded)
    if (wifiAll !== null && wifiAll < rules.weakWifi)
        report.notes.push({ kind: 'wifi', text: `Wi-Fi between this computer and the modem is weak (${round(wifiAll, 0)} dBm). Fix that first: it limits your speed whatever the bands do.` });
    if (hours >= 3 && o.rsrp !== null) {
        if (o.rsrp < rules.weakRsrp)
            report.notes.push({ kind: 'weak', text: `The mobile signal is weak (${o.rsrp} dBm). Moving the modem to a window or higher up usually helps more than any lock.` });
        else if (o.rsrp >= rules.okRsrp && o.sinr !== null && o.sinr < rules.badSinr)
            report.notes.push({ kind: 'noise', text: `The signal is strong (${o.rsrp} dBm) but noisy (SINR ${o.sinr} dB; above 10 is good). Several cells overlap here or the cell is very busy. Another band or cell may be cleaner, and turning or moving the modem can help too.` });
    }
    const timed = report.daily.filter(d => d.tests >= 3);
    if (timed.length >= 2) {
        const hi = timed.reduce((a, b) => b.speed > a.speed ? b : a), lo = timed.reduce((a, b) => b.speed < a.speed ? b : a);
        if (lo.speed < hi.speed * 0.5 && (lo.sinr === null || hi.sinr === null || Math.abs(lo.sinr - hi.sinr) < 4))
            report.notes.push({ kind: 'busy', text: `Speed drops from ${hi.speed} Mbps in the ${hi.part.split(' ')[0]} to ${lo.speed} Mbps in the ${lo.part.split(' ')[0]} with about the same signal quality. That points to a busy network at those hours.` });
    }
    if (mixed) report.notes.push({ kind: 'vpn', text: `Some of the time was ${mainVpn ? 'without' : 'with'} a VPN. Those speed tests are left out, because a VPN changes the speed by itself.` });

    // --- verdict, strongest evidence first
    const best = judged.list.filter(t => t.result === 'confirmed').sort((a, b) => b.gain - a.gain)[0];
    const promising = judged.list.filter(t => t.result === 'promising').sort((a, b) => b.gain - a.gain)[0];
    const open = t => t.result === 'running' || t.result === 'not-active';
    const tried = new Set(judged.list.filter(t => !open(t)).map(t => JSON.stringify(t.lock)));
    const activeLock = trials?.active?.lock || null;
    const testing = activeLock && judged.list.find(t => t.active);
    const usual = sets[0];
    if (activeLock && (!testing || open(testing) || testing.unfinished || testing.activeOff)) {
        const off = !!testing?.activeOff;
        report.verdict = {
            kind: 'testing', title: off ? `The ${lockLabel(activeLock)} is not active` : `Testing: ${lockLabel(activeLock)}`,
            text: off
                ? 'The modem is still using other bands or cells. Check that the lock was saved and that the modem restarted, or press “I turned it off” below.'
                : `${testing?.activeHours ?? 0} of about ${rules.trialHours} hours recorded with the lock on. Leave it on for about a day, then compare. If you lose internet, turn the lock off.`,
            steps: [],
        };
    } else if (testing && (testing.result === 'worse' || testing.result === 'no-difference')) {
        report.verdict = {
            kind: 'drop', title: `Turn the ${testing.label} off`,
            text: testing.result === 'worse'
                ? `It was slower than automatic mode at the same times of day (${pct(testing.gain)}). Turn it off in the modem, then press “I turned it off” below.`
                : 'It made no clear difference compared with automatic mode at the same times of day. Without a gain it only adds risk: turn it off in the modem, then press “I turned it off” below.',
            steps: [],
        };
    } else if (best) {
        report.verdict = {
            kind: 'confirmed', lock: best.lock, title: `Keep the ${best.label}`,
            text: `While it was active you got ${pct(best.gain)} more speed than automatic mode at the same times of day (likely range ${pct(best.low)} to ${pct(best.high)}), over ${best.cycles} separate periods.`,
            steps: lockSteps(best.lock),
        };
    } else if (promising) {
        report.verdict = {
            kind: 'promising', lock: promising.lock, title: `The ${promising.label} looks better, test it once more`,
            text: `One period gave ${pct(promising.gain)} more speed than automatic mode (likely range ${pct(promising.low)} to ${pct(promising.high)}). One period can be luck: go back to automatic for a day, then lock again for a day.`,
            steps: lockSteps(promising.lock),
        };
    } else if (!ready) {
        report.verdict = {
            kind: 'collecting', title: span >= rules.spanHours ? 'Almost there: a few more hours of data needed' : `Collecting data: ${Math.floor(span)} of ${rules.spanHours} hours`,
            text: `${round(hours)} hours recorded so far; at least ${rules.needHours} are needed within the two days. This computer must be on and connected to the modem. You get a notification when the result is ready.`, steps: [],
        };
    } else {
        const ws = winner(sets, rules), wc = winner(cells, rules);
        let lock = ws ? bandLock(ws, sets) : null, w = lock ? ws : null;
        if (!lock && wc) { lock = { kind: 'cell4', pci: wc.best.sample.cell.pci, freq: wc.best.sample.cell.freq }; w = wc; }
        if (!lock && ws && usual.sample.bands5.length && !ws.best.sample.bands5.length) { lock = { kind: '4gonly' }; w = ws; }
        const again = lock && tried.has(JSON.stringify(lock));        // already tried and not better
        if (again) lock = null;
        if (ws && !lock && !again) {
            report.verdict = {
                kind: 'not-lockable', title: 'Faster at times, but no lock can force it',
                text: `On ${ws.best.key} you got about ${pct(ws.cmp.gain)} more speed than on ${ws.usual.key}. The modem adds or drops those extra bands by itself, and the lock pages can only remove bands, not add them. A better modem position (higher SINR) makes it use the faster combination more often.`, steps: [],
            };
        } else if (lock) {
            report.verdict = {
                kind: 'candidate', lock, title: `Try this: ${lockLabel(lock)}`,
                text: `When the modem was on ${w.best.key} you got about ${plain(w.best.speed, 'Mbps')}, against ${plain(w.usual.speed, 'Mbps')} on ${w.usual.key}, which it uses ${pct(w.usual.share)} of the time. Compared at the same times of day that is ${pct(w.cmp.gain)} more (likely range ${pct(w.cmp.low)} to ${pct(w.cmp.high)}). Test it for a day to be sure.`,
                steps: lockSteps(lock),
            };
        } else {
            report.ideas = usual ? ideas(auto, usual, tried, supported4) : [];
            const only = usual && usual.share >= rules.dominant;
            const noisy = report.notes.some(n => n.kind === 'noise');
            const enoughTests = o.tests >= 12;
            if (!enoughTests) report.verdict = {
                kind: 'no-speed', title: 'Not enough speed tests to give advice',
                text: `Only ${o.tests} usable speed tests were recorded, so bands and cells cannot be compared by speed. Check that speed tests are on.`, steps: [],
            };
            else if (only) report.verdict = {
                kind: 'one-config', title: noisy ? 'Worth testing another band' : 'The modem always picks the same bands',
                text: `It used ${usual.key} ${pct(usual.share)} of the time, so watching alone cannot show whether another choice is faster. ${report.ideas.length ? 'The trials below answer that. Each takes about a day.' : 'All trials for this setup are done, and automatic mode did best.'}`, steps: [],
            };
            else {
                const doubt = uniq([...unresolved(sets, rules), ...unresolved(cells, rules)].map(x => x.key));
                if (doubt.length && span < rules.extendHours) report.verdict = {
                    kind: 'inconclusive', title: 'No clear winner yet, still measuring',
                    text: `After two days it is not certain whether ${doubt.slice(0, 3).join(' or ')} is faster than ${usual.key}. Keep it running: the answer comes within five days at most. You can also settle it sooner by testing a lock below.`, steps: [],
                };
                else report.verdict = {
                    kind: 'keep-auto', title: 'Leave the modem on automatic',
                    text: doubt.length
                        ? `After five days no band combination or cell was reliably faster than ${usual.key}. A small advantage is still possible, but it is not worth the risk of a lock.`
                        : `None of the other bands and cells it used is ${pct(rules.minGain)} or more faster than ${usual.key} at the same times of day. A lock would add risk without a gain.`, steps: [],
                };
            }
        }
    }
    for (const x of [...sets, ...cells, ...primaries]) { delete x.blocks; }
    report.final = FINAL.has(report.verdict.kind);
    return report;
}

// Verdicts that answer the question. They are saved, because the raw samples
// are deleted after a while and speed tests stop once there is an answer.
const FINAL = new Set(['confirmed', 'promising', 'candidate', 'keep-auto', 'one-config', 'not-lockable']);

/** The live report, or the saved answer when the live data no longer has one. */
export function current(live, saved, trials) {
    if (live.final || !saved?.report?.final) return live;
    if (trials?.active && trials.active.from > saved.at) return live;
    if ((trials?.done || []).some(p => p.to > saved.at)) return live;     // tested since: outdated
    return { ...saved.report, savedAt: saved.at };
}
