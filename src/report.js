// Command line side of the Connection Advisor. The monitor runs it every hour.
//   gjs -m report.js [--dir DIR] [--notify] [--print] [--start [--no-speed]] [--stop] [--forget]
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
import { RADIO_DIR, buildReport, pruneOld, readJson, startService, stopService, writeJson } from './store.js';

const args = System.programArgs;
const dirAt = args.indexOf('--dir');
const dir = dirAt >= 0 && args[dirAt + 1] ? args[dirAt + 1] : RADIO_DIR;

function notify(title, body) {
    Gio.DBus.session.call_sync('org.freedesktop.Notifications', '/org/freedesktop/Notifications',
        'org.freedesktop.Notifications', 'Notify',
        new GLib.Variant('(susssasa{sv}i)', ['Net Widget', 0, 'network-cellular-symbolic', title, body, [], {}, -1]),
        null, Gio.DBusCallFlags.NONE, 5000, null);
}

if (args.includes('--forget')) {        // used by uninstall.sh
    const { forgetAll } = await import('./net.js');
    try { await forgetAll(); print('Saved modem password removed.'); } catch (e) { print(`Keyring: ${e.message}`); }
    System.exit(0);
}
if (args.includes('--start') || args.includes('--stop')) {
    const err = args.includes('--start') ? await startService(!args.includes('--no-speed')) : await stopService();
    print(err ? `Failed: ${err}` : args.includes('--start') ? 'Monitoring is on.' : 'Monitoring is off.');
    System.exit(err ? 1 : 0);
}

pruneOld(dir);
const { report } = buildReport(dir);
const before = readJson(dir, 'report.json');
const v = report.verdict;
// "ready" also tells the monitor to stop scheduled speed tests.
const ready = !!report.final;
const news = ready || ['inconclusive', 'drop'].includes(v.kind);
const state = `${v.kind}|${v.title}|${report.trials.map(t => `${t.label}:${t.result}`).join(',')}`;
let notified = before.notified || '';
if (args.includes('--notify') && news && state !== notified) {
    try {
        notify(`Connection advisor: ${v.title}`, 'Open it from the ⋮ button on Net Widget.');
        notified = state;
    } catch (e) { printerr(`net-widget: ${e.message}`); }
}
writeJson(dir, 'report.json', { ready, kind: v.kind, title: v.title, hours: report.hours, at: Math.floor(Date.now() / 1000), notified });
if (args.includes('--print')) print(JSON.stringify(report, null, 2));
