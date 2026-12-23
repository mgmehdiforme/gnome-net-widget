// Connection Advisor window (GTK 4 / libadwaita).  gjs -m advisor.js [--dir DIR]
import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

import { parseDefaultRoutes, routerIp } from './lib.js';
import { RULES, lockLabel, parseRadio } from './radio.js';
import { RADIO_DIR, buildReport, clearData, pruneOld, readJson, serviceActive, startService, stopService, writeJson } from './store.js';

const dirAt = System.programArgs.indexOf('--dir');
const DIR = dirAt >= 0 && System.programArgs[dirAt + 1] ? System.programArgs[dirAt + 1] : RADIO_DIR;
const REFRESH_S = 60;
const CSS = `
.verdict { padding: 20px; border-radius: 16px; }
.verdict.good { background: alpha(#2ec27e, .16); }
.verdict.try { background: alpha(#3584e4, .16); }
.verdict.wait { background: alpha(currentColor, .06); }
.speed { font-weight: 800; font-size: 1.15em; font-feature-settings: "tnum"; }
levelbar.day block { min-height: 10px; border-radius: 5px; }
`;
const TONE = { testing: 'try', inconclusive: 'wait', drop: 'try', confirmed: 'good', 'keep-auto': 'good', candidate: 'try', promising: 'try', 'one-config': 'try' };
const RESULT = {
    running: 'Running', 'not-active': 'Lock not active', confirmed: 'Confirmed faster', promising: 'Faster so far',
    worse: 'Slower than automatic', 'no-difference': 'No real difference',
};

const Advisor = GObject.registerClass(
class NetWidgetAdvisor extends Adw.ApplicationWindow {
    _init(app) {
        super._init({ application: app, title: 'Connection Advisor', default_width: 680, default_height: 820, width_request: 360, height_request: 400 });
        const header = new Adw.HeaderBar();
        const menu = new Gtk.Button({ icon_name: 'user-trash-symbolic', tooltip_text: 'Delete all recorded data' });
        menu.connect('clicked', () => this._confirmClear());
        header.pack_end(menu);
        this._page = new Adw.PreferencesPage();
        this._toasts = new Adw.ToastOverlay({ child: this._page });
        const view = new Adw.ToolbarView({ content: this._toasts });
        view.add_top_bar(header);
        this.set_content(view);
        this._groups = [];
        this._openIdeas = new Set();
        pruneOld(DIR);
        this._buildControls();
        this.refresh();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_S, () => { this.refresh(); return GLib.SOURCE_CONTINUE; });
        this.connect('close-request', () => { if (this._timer) GLib.source_remove(this._timer); this._timer = 0; return false; });
    }

    _toast(title) { this._toasts.add_toast(new Adw.Toast({ title, timeout: 4 })); }

    // ------------------------------------------------------------ controls
    _buildControls() {
        this._verdictBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 10, css_classes: ['verdict', 'wait'] });
        const top = new Adw.PreferencesGroup();
        top.add(this._verdictBox);
        this._page.add(top);

        const g = new Adw.PreferencesGroup({ title: 'Monitoring' });
        this._on = new Adw.SwitchRow({ title: 'Record bands, cells and speed', subtitle: 'Runs in the background, also with the screen locked' });
        this._speed = new Adw.SwitchRow({ title: 'Speed tests', subtitle: '' });
        this._now = new Adw.ActionRow({ title: 'Right now', subtitle: 'No reading yet' });
        g.add(this._on);
        g.add(this._speed);
        g.add(this._now);
        this._page.add(g);
        const change = async () => {
            if (this._loading) return;
            const err = this._on.active ? await startService(this._speed.active) : await stopService();
            if (err) this._toast(`Could not change monitoring: ${err}`);
            this.refresh();
        };
        this._on.connect('notify::active', change);
        this._speed.connect('notify::active', () => { this._speedWanted = this._speed.active; if (this._on.active) change(); });
    }

    // ------------------------------------------------------------- refresh
    async refresh() {
        const running = await serviceActive();
        const mon = readJson(DIR, 'monitor.json');
        const { records, report } = buildReport(DIR);
        this._loading = true;
        this._on.active = running;
        if (this._speedWanted === undefined) this._speed.active = this._speedWanted = mon.speed_on ?? true;
        this._loading = false;
        const today = GLib.DateTime.new_now_local().format('%Y-%m-%d');
        const used = mon.speed_day === today ? (mon.speed_used || 0) / 1e6 : 0;
        this._speed.subtitle = `Up to 380 MB a day, ${Math.round(used)} MB used today. They stop when the result is ready.`;

        const last = records[records.length - 1], r = parseRadio(last?.r);
        if (r) {
            const age = Math.max(0, Date.now() / 1000 - last.t);
            const q = [r.rsrp !== null ? `signal ${r.rsrp} dBm` : '', r.sinr !== null ? `quality (SINR) ${r.sinr} dB` : '', last.lat?.ms ? `${Math.round(last.lat.ms)} ms` : ''].filter(Boolean).join(' · ');
            this._now.title = age < 180 ? `Right now: ${r.type} on ${r.set}` : `Last reading: ${r.type} on ${r.set}`;
            this._now.subtitle = age < 180 ? q : `${q} · ${age < 7200 ? `${Math.round(age / 60)} min` : `${Math.round(age / 3600)} h`} ago`;
        } else {
            this._now.title = 'Right now';
            this._now.subtitle = running ? 'Waiting for the first reading (needs a supported ZLT-style modem)' : 'Monitoring is off';
        }
        for (const g of this._groups) this._page.remove(g);
        this._groups = [];
        this._showVerdict(report, running);
        this._showNotes(report);
        this._showTrials(report);
        this._showIdeas(report);
        this._showOptions('Band combinations', 'How the connection did on each set of bands. Speed counts for the bands in use during the download.', report.sets, report);
        this._showOptions('Cells', 'The main cell (tower sector) the modem was connected to.', report.cells, report);
        this._showDaily(report);
    }

    _group(title, description = '') {
        const g = new Adw.PreferencesGroup({ title: GLib.markup_escape_text(title, -1), description: GLib.markup_escape_text(description, -1) });
        this._groups.push(g);
        this._page.add(g);
        return g;
    }

    _row(title, subtitle = '') {
        return new Adw.ActionRow({ title: GLib.markup_escape_text(title, -1), subtitle: GLib.markup_escape_text(subtitle, -1) });
    }

    _label(text, css = [], props = {}) {
        return new Gtk.Label({ label: text, wrap: true, xalign: 0, css_classes: css, ...props });
    }

    // ------------------------------------------------------------- verdict
    _showVerdict(report, running) {
        const v = report.verdict, box = this._verdictBox;
        let c;
        while ((c = box.get_first_child())) box.remove(c);
        box.css_classes = ['verdict', TONE[v.kind] || 'wait'];
        const off = v.kind === 'collecting' && !running;
        box.append(this._label(off ? 'Monitoring is off' : v.title, ['title-2']));
        box.append(this._label(off ? 'Turn it on below and leave it running for two days. Then this page tells you whether a band or cell lock would make your connection faster.' : v.text));
        if (report.savedAt) box.append(this._label(`Result from ${GLib.DateTime.new_from_unix_local(report.savedAt).format('%e %B').trim()}. To measure again, delete the recorded data (bin button above).`, ['caption', 'dim-label']));
        if (v.kind === 'collecting' && !off) {
            box.append(new Gtk.ProgressBar({ fraction: report.progress }));
        }
        if (v.lock) box.append(this._steps(v.steps));
        if (v.lock && v.kind !== 'confirmed') box.append(this._lockButtons(v.lock));
        else if (v.lock) box.append(this._pageButton());
    }

    _steps(steps) {
        const b = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6 });
        steps.forEach((s, i) => b.append(this._label(`${i + 1}.  ${s}`, [], { selectable: true })));
        return b;
    }

    _pageButton() {
        const open = new Gtk.Button({ label: 'Open modem page', halign: Gtk.Align.START });
        open.connect('clicked', () => {
            let ip = null;
            try { ip = routerIp(parseDefaultRoutes(new TextDecoder().decode(GLib.file_get_contents('/proc/net/route')[1]))); } catch (e) { /* offline */ }
            if (ip) new Gtk.UriLauncher({ uri: `http://${ip}/` }).launch(this, null, null);
            else this._toast('No modem found on this network');
        });
        return open;
    }

    _lockButtons(lock) {
        const b = new Gtk.Box({ spacing: 10, margin_top: 6 });
        b.append(this._pageButton());
        const active = readJson(DIR, 'trials.json').active;
        if (!active) {
            const start = new Gtk.Button({ label: 'I turned this lock on', css_classes: ['suggested-action'] });
            start.connect('clicked', () => this._startTrial(lock));
            b.append(start);
        }
        return b;
    }

    // -------------------------------------------------------------- trials
    _startTrial(lock) {
        const t = readJson(DIR, 'trials.json');
        if (t.active) { this._toast('Another lock test is still running'); return; }
        writeJson(DIR, 'trials.json', { active: { lock, from: Math.floor(Date.now() / 1000) }, done: t.done || [] });
        this._toast('Test started. Leave the lock on for about a day.');
        this.refresh();
    }

    _endTrial() {
        const t = readJson(DIR, 'trials.json');
        if (!t.active) return;
        writeJson(DIR, 'trials.json', { active: null, done: [...(t.done || []), { ...t.active, to: Math.floor(Date.now() / 1000) }] });
        this._toast('Test ended. The result stays in the list.');
        this.refresh();
    }

    _showTrials(report) {
        const active = readJson(DIR, 'trials.json').active;
        if (!report.trials.length && !active) return;
        const g = this._group('Lock tests', 'Each lock compared with automatic mode at the same times of day.');
        const seen = new Set();
        for (const t of report.trials) {
            seen.add(t.label);
            const parts = [t.result === 'running' ? `${t.hours} of about ${RULES.trialHours} hours recorded` : `${t.hours} hours`];
            if (t.speed !== null) parts.push(`${t.speed} Mbps`);
            if (t.gain !== null && t.result !== 'running' && t.result !== 'not-active') parts.push(`${t.gain >= 0 ? '+' : ''}${Math.round(t.gain * 100)}% speed`);
            if (t.result === 'not-active') parts.push('the modem is still using other bands or cells: check that the lock was saved and the modem restarted');
            const row = this._row(`${t.label}: ${RESULT[t.result]}`, parts.join(' · '));
            if (t.active) row.add_suffix(this._endButton());
            g.add(row);
        }
        if (active && !seen.has(lockLabel(active.lock))) {
            const row = this._row(`${lockLabel(active.lock)}: starting`, 'Waiting for the first readings');
            row.add_suffix(this._endButton());
            g.add(row);
        }
    }

    _endButton() {
        const b = new Gtk.Button({ label: 'I turned it off', valign: Gtk.Align.CENTER });
        b.connect('clicked', () => this._endTrial());
        return b;
    }

    _showIdeas(report) {
        if (!report.ideas.length) return;
        const g = this._group('Locks worth testing', 'Turn one on in the modem page, press the button here, and leave it for about a day.');
        for (const idea of report.ideas) {
            const row = new Adw.ExpanderRow({ title: GLib.markup_escape_text(idea.label, -1), subtitle: GLib.markup_escape_text(idea.why, -1), subtitle_lines: 0 });
            const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, margin_top: 12, margin_bottom: 12, margin_start: 12, margin_end: 12 });
            box.append(this._steps(idea.steps));
            box.append(this._lockButtons(idea.lock));
            row.expanded = this._openIdeas.has(idea.label);       // survive the refresh
            row.connect('notify::expanded', () => this._openIdeas[row.expanded ? 'add' : 'delete'](idea.label));
            row.add_row(new Adw.PreferencesRow({ child: box, activatable: false }));
            g.add(row);
        }
    }

    // --------------------------------------------------------------- facts
    _showNotes(report) {
        if (!report.notes.length) return;
        const g = this._group('What else affects your speed');
        for (const n of report.notes) {
            const row = this._row(n.text);
            row.title_lines = 0;
            row.add_prefix(new Gtk.Image({ icon_name: n.kind === 'wifi' ? 'network-wireless-symbolic' : n.kind === 'busy' ? 'preferences-system-time-symbolic' : 'dialog-information-symbolic' }));
            g.add(row);
        }
    }

    _showOptions(title, description, opts, report) {
        const shown = opts.filter(o => o.share >= 0.005 || o.tests).slice(0, 8);
        if (!shown.length) return;
        const g = this._group(title, description);
        for (const o of shown) {
            const share = o.share >= 0.01 ? `${Math.round(o.share * 100)}% of the time` : o.share > 0 ? 'under 1% of the time' : 'only while downloading';
            const facts = [share, o.sinr !== null ? `SINR ${o.sinr} dB` : '', o.rsrp !== null ? `${o.rsrp} dBm` : '', o.ms !== null ? `${o.ms} ms` : ''];
            const row = this._row(o.key, facts.filter(Boolean).join(' · '));
            const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.CENTER });
            box.append(this._label(o.speed !== null ? `${o.speed} Mbps` : '–', ['speed'], { xalign: 1, wrap: false }));
            box.append(this._label(`${o.tests} ${o.tests === 1 ? 'test' : 'tests'}`, ['caption', 'dim-label'], { xalign: 1, wrap: false }));
            row.add_suffix(box);
            g.add(row);
        }
        if (title === 'Cells') g.add(this._row('Measured on your normal route', `Speeds are what this computer got${report.vpn ? ' through your VPN' : ''}. Other devices on the modem are not counted.`));
    }

    _showDaily(report) {
        const max = Math.max(...report.daily.map(d => d.speed || 0));
        if (!max) return;
        const g = this._group('Speed by time of day');
        for (const d of report.daily) {
            const row = this._row(d.part, d.tests ? `${d.tests} tests${d.ms !== null ? ` · ${d.ms} ms` : ''}` : 'no tests yet');
            if (d.speed !== null) {
                const bar = new Gtk.LevelBar({ value: d.speed / max, width_request: 150, valign: Gtk.Align.CENTER, css_classes: ['day'] });
                for (const n of ['low', 'high', 'full']) bar.remove_offset_value(n);
                row.add_suffix(bar);
                row.add_suffix(this._label(`${d.speed} Mbps`, ['speed'], { width_chars: 10, xalign: 1, wrap: false }));
            }
            g.add(row);
        }
    }

    _confirmClear() {
        const d = new Adw.AlertDialog({ heading: 'Delete all recorded data?', body: 'The two days of recording start again. Lock tests are deleted too.' });
        d.add_response('cancel', 'Cancel');
        d.add_response('clear', 'Delete');
        d.set_response_appearance('clear', Adw.ResponseAppearance.DESTRUCTIVE);
        d.connect('response', (_d, id) => { if (id === 'clear') { clearData(DIR); this.refresh(); } });
        d.present(this);
    }
});

const app = new Adw.Application({ application_id: 'io.github.mgmehdiforme.NetWidget.Advisor', flags: Gio.ApplicationFlags.DEFAULT_FLAGS });
app.connect('activate', () => {
    if (app.active_window) { app.active_window.present(); return; }
    const css = new Gtk.CssProvider();
    css.load_from_string(CSS);
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    new Advisor(app).present();
});
await app.runAsync([System.programInvocationName]);
