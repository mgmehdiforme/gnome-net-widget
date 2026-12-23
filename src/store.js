// Files and the background service of the Connection Advisor (plain GJS, used by
// advisor.js and report.js, not by the shell).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { analyse, current, parseSamples } from './radio.js';

export const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
export const RADIO_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-net-widget', 'radio']);
export const UNIT = 'net-widget-monitor.service';
const UNIT_PATH = GLib.build_filenamev([GLib.get_user_config_dir(), 'systemd', 'user', UNIT]);
const KEEP_DAYS = 14;
const TRIAL_MAX_S = 4 * 86400;
const text = b => new TextDecoder().decode(b);

export function readJson(dir, name) {
    try { return JSON.parse(text(GLib.file_get_contents(`${dir}/${name}`)[1])) || {}; } catch (e) { return {}; }
}

export function writeJson(dir, name, obj) {
    GLib.mkdir_with_parents(dir, 0o700);
    GLib.file_set_contents_full(`${dir}/${name}`, new TextEncoder().encode(JSON.stringify(obj)),
        GLib.FileSetContentsFlags.CONSISTENT, 0o600);
}

function sampleFiles(dir) {
    const names = [];
    try {
        const d = GLib.Dir.open(dir, 0);
        let n;
        while ((n = d.read_name()) !== null) if (/^(samples|tests)-\d{4}-\d\d-\d\d\.jsonl$/.test(n)) names.push(n);
        d.close();
    } catch (e) { /* nothing recorded yet */ }
    return names.sort();
}

export function loadRecords(dir) {
    return sampleFiles(dir).flatMap(n => {
        try { return parseSamples(text(GLib.file_get_contents(`${dir}/${n}`)[1])); } catch (e) { return []; }
    });
}

export function buildReport(dir) {
    const records = loadRecords(dir);
    const trials = readJson(dir, 'trials.json');
    const live = analyse(records, { trials, supported4: readJson(dir, 'modem.json').bands4 || null });
    if (live.final) writeJson(dir, 'result.json', { at: Math.floor(Date.now() / 1000), report: live });
    const report = current(live, readJson(dir, 'result.json'), trials);
    if (!report.final) GLib.unlink(`${dir}/result.json`);      // outdated: let the monitor measure again
    return { records, report };
}

/** t → is it in the first days of a lock test? Those samples prove its result. */
function trialFilter(dir) {
    const { done, active } = readJson(dir, 'trials.json');
    const spans = [...(done || []), active].filter(p => Number.isFinite(p?.from))
        .map(p => [p.from, Math.min(p.to ?? Infinity, p.from + TRIAL_MAX_S)]);
    return t => spans.some(([a, b]) => t >= a && t < b);
}

/** Same rule as monitor.py, so old recordings go even when monitoring is off. */
export function pruneOld(dir) {
    const limit = `samples-${GLib.DateTime.new_now_local().add_days(-KEEP_DAYS).format('%Y-%m-%d')}.jsonl`;
    const inTrial = trialFilter(dir);
    for (const n of sampleFiles(dir)) {
        if (!n.startsWith('samples-') || n >= limit) continue;
        try {
            const tests = parseSamples(text(GLib.file_get_contents(`${dir}/${n}`)[1])).filter(r => r.dl || inTrial(r.t)).map(slim);
            if (tests.length) GLib.file_set_contents_full(`${dir}/${n.replace('samples', 'tests')}`,
                new TextEncoder().encode(`${tests.map(r => JSON.stringify(r)).join('\n')}\n`), GLib.FileSetContentsFlags.CONSISTENT, 0o600);
            GLib.unlink(`${dir}/${n}`);
        } catch (e) { printerr(`net-widget: ${e.message}`); }
    }
}

/** Old speed tests stay as evidence, without the IDs that locate the cell. */
function slim(rec) {
    for (const r of [rec.r, rec.dl?.r]) for (const k of ['PLMN', 'ENODEBID', 'CELL_ID', 'ENODEBID_5G', 'CELL_ID_5G']) if (r) delete r[k];
    return rec;
}

export function clearData(dir) {
    for (const n of [...sampleFiles(dir), 'report.json', 'result.json', 'trials.json']) GLib.unlink(`${dir}/${n}`);
}

// ------------------------------------------------------------------ service
function systemctl(...args) {
    return new Promise(resolve => {
        try {
            const p = Gio.Subprocess.new(['systemctl', '--user', ...args], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            p.communicate_utf8_async(null, null, (o, r) => {
                try {
                    const [, out, err] = o.communicate_utf8_finish(r);
                    resolve({ ok: o.get_successful(), out: out.trim(), err: err.trim() });
                } catch (e) { resolve({ ok: false, out: '', err: e.message }); }
            });
        } catch (e) { resolve({ ok: false, out: '', err: e.message }); }
    });
}

export const serviceActive = async () => (await systemctl('is-active', UNIT)).out === 'active';

function unitText(speed) {
    const script = `${HERE}/monitor.py`.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$');
    return `[Unit]
Description=Net Widget radio monitor (4G/5G bands, cells and speed)

[Service]
ExecStart=/usr/bin/env python3 "${script}"${speed ? '' : ' --no-speed'}
Restart=on-failure
RestartSec=60
Nice=10
NoNewPrivileges=yes

[Install]
WantedBy=default.target
`;
}

/** Install (or update) and start the user service. → error text or null */
export async function startService(speed = true) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(UNIT_PATH), 0o755);
        GLib.file_set_contents(UNIT_PATH, unitText(speed));
    } catch (e) { return e.message; }
    for (const args of [['daemon-reload'], ['enable', UNIT], ['restart', UNIT]]) {
        const r = await systemctl(...args);
        if (!r.ok) return r.err || `systemctl ${args[0]} failed`;
    }
    return null;
}

export async function stopService() {
    const r = await systemctl('disable', '--now', UNIT);
    return r.ok ? null : r.err;
}
