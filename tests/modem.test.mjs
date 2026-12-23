import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ModemClient, ModemError, RebootWatch, modemIdFrom, uptimeFrom } from '../src/modem.js';

const sha256 = t => createHash('sha256').update(t).digest('hex');

/** Mock of the modem's protocol, as its own web page uses it. */
function mockModem({ password = 'secret', dropReply = false } = {}) {
    const m = { calls: [], tokens: new Set(), sid: null, fails: 0, rebooted: 0, n: 0 };
    m.post = async j => {
        m.calls.push(j);
        const no = message => ({ success: false, cmd: j.cmd, message });
        const spend = () => m.tokens.delete(j.token);
        if (j.cmd === 232) { const token = `t${++m.n}`; m.tokens.add(token); return { success: true, cmd: 232, token }; }
        if (j.cmd === 0) return { success: true, lanMac: 'AA:BB', theUptime: '700.5 900.1 ' };
        if (j.cmd === 100) {
            const good = spend() && j.username === 'admin' && j.passwd === sha256(j.token + password);
            if (m.fails >= 3) return { success: true, login_fail2: 'fail', login_time: '300' };
            if (!good) { m.fails++; return { success: true, login_fail: 'fail', login_times: String(m.fails) }; }
            m.sid = 's-1';
            return { success: true, sessionId: m.sid, AUTH: 'AUTH' };
        }
        if (!m.sid || j.sessionId !== m.sid) return no('NO_AUTH');
        if (j.method === 'POST' && !spend()) return no('TOKEN');
        if (j.cmd === 6) {
            if (j.rebootType !== 1) return no('TYPE');
            m.rebooted++;
            if (dropReply) throw new ModemError('network', 'gone');
            return { success: true };
        }
        if (j.cmd === 161) return { success: true, all_band_4g: '45', band_4g_switch: '0', band_4g_mask: '0' };
        if (j.cmd === 101) { m.sid = null; return { success: true }; }
        return no('UNKNOWN');
    };
    return m;
}

test('login, read bands, restart: with a fresh token for every change', async () => {
    const m = mockModem(), c = new ModemClient({ post: m.post, sha256 });
    await c.login('admin', 'secret');
    assert.equal((await c.bandLock()).all4, '45');
    await c.reboot();
    assert.equal(m.rebooted, 1);
    assert.ok(!JSON.stringify(m.calls).includes('secret'), 'the password itself never leaves');
});

test('the reply may be lost while the modem goes down', async () => {
    const m = mockModem({ dropReply: true }), c = new ModemClient({ post: m.post, sha256 });
    await c.login('admin', 'secret');
    await c.reboot();
    assert.equal(m.rebooted, 1);
});

test('a wrong password is tried once and reported; lockout is explained', async () => {
    const m = mockModem(), c = new ModemClient({ post: m.post, sha256 });
    await assert.rejects(c.login('admin', 'nope'), e => e.code === 'password');
    assert.equal(m.calls.filter(j => j.cmd === 100).length, 1);
    m.fails = 3;
    await assert.rejects(c.login('admin', 'secret'), e => e.code === 'locked' && /5 min/.test(e.message));
    assert.equal(m.rebooted, 0);
});

test('without login the restart is refused, not reported as done', async () => {
    const m = mockModem(), c = new ModemClient({ post: m.post, sha256 });
    await assert.rejects(c.reboot(), e => e.code === 'auth');
});

test('RebootWatch trusts the uptime counter', () => {
    const w = () => new RebootWatch(1000, 5000);
    let a = w();
    assert.equal(a.see(1010, 5010), 'waiting');
    assert.equal(a.see(1030, null), 'waiting');
    assert.equal(a.see(1120, 25), 'done');
    a = w();
    assert.equal(a.see(1095, 5095), 'ignored');
    a = w(); a.see(1020, null);
    assert.equal(a.see(1050, 5050), 'waiting');
    assert.equal(a.see(1200, 5200), 'ignored', 'a short Wi-Fi drop is not a restart');
    a = w();
    assert.equal(a.see(1361, null), 'timeout');
    assert.equal(uptimeFrom({ theUptime: '100600.71 189446.11 ' }), 100600.71);
    assert.equal(uptimeFrom({ theUptime: '' }), null);
    assert.equal(modemIdFrom({ lanMac: 'AA' }, sha256).length, 12);
});
