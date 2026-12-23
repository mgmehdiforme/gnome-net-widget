// Client for ZLT / Tozed-style 4G/5G modems (POST /cgi-bin/http.cgi).
// Protocol taken from the modem's own web page. No GNOME imports: the caller
// passes `post(object) → Promise<object>` and `sha256(text) → hex`, so the whole
// login + restart sequence is tested in Node against a mock modem.

export const CMD = { INFO: 0, REBOOT: 6, LOGIN: 100, LOGOUT: 101, STATUS: 113, LOCK_BAND: 161, TOKEN: 232 };

export class ModemError extends Error {
    /** code: unsupported | password | locked | auth | network | wrong-modem */
    constructor(code, message, extra = {}) {
        super(message);
        this.code = code;
        Object.assign(this, extra);
    }
}

/** Same id as monitor.py: ties samples and the saved password to one modem. */
export function modemIdFrom(info, sha256) {
    const mac = String(info?.lanMac || '');
    return mac ? sha256(`net-widget:${mac}`).slice(0, 12) : null;
}

/** Seconds since the modem started, or null. */
export function uptimeFrom(info) {
    const v = parseFloat(String(info?.theUptime ?? ''));
    return Number.isFinite(v) && v > 0 ? v : null;
}

export class ModemClient {
    constructor({ post, sha256, random = Math.random }) {
        this._post = post;
        this._sha = sha256;
        this._random = random;
        this._sid = '';
    }

    _get(cmd) {
        return this._post({ cmd, method: 'GET', language: 'EN', sessionId: this._sid });
    }

    async info() { return this._get(CMD.INFO); }

    async _token() {
        const r = await this._get(CMD.TOKEN);
        if (!r?.token) throw new ModemError('unsupported', 'The modem did not offer a login.');
        return String(r.token);
    }

    /** One login attempt, never more: the modem locks the account after a few. */
    async login(username, password) {
        const token = await this._token();
        const r = await this._post({
            cmd: CMD.LOGIN, method: 'POST', language: 'EN', token,
            sessionId: this._sha(`${this._random()}`) , username,
            passwd: this._sha(token + password), isAutoUpgrade: '0',
        });
        if (r?.login_fail2 === 'fail') {
            const s = Number(r.login_time) || 0;
            throw new ModemError('locked', `The modem has locked sign-in${s ? ` for about ${Math.ceil(s / 60)} min` : ''} after too many wrong passwords.`);
        }
        if (r?.login_fail === 'fail') throw new ModemError('password', 'The modem did not accept this user name or password.');
        if (!r?.success || !r.sessionId) throw new ModemError('auth', 'Sign-in to the modem failed.');
        this._sid = String(r.sessionId);
    }

    /** Band lock settings, or null. Needs login. */
    async bandLock() {
        const r = await this._get(CMD.LOCK_BAND);
        if (!r?.success) return null;
        return { all4: r.all_band_4g || '', on4: r.band_4g_switch === '1', mask4: r.band_4g_mask || '' };
    }

    /** Ask the modem to restart. Needs login. The reply can be lost: it is going down. */
    async reboot() {
        const token = await this._token();
        let r;
        try {
            r = await this._post({ cmd: CMD.REBOOT, rebootType: 1, method: 'POST', language: 'EN', token, sessionId: this._sid });
        } catch (e) {
            if (e instanceof ModemError && e.code === 'network') return;
            throw e;
        }
        if (r && r.success === false) throw new ModemError('auth', `The modem refused to restart (${String(r.message || 'unknown reason').slice(0, 60)}).`);
    }

    async logout() {
        if (!this._sid) return;
        try {
            await this._post({ cmd: CMD.LOGOUT, method: 'POST', language: 'EN', token: await this._token(), sessionId: this._sid });
        } catch (e) { /* the session times out by itself */ }
        this._sid = '';
    }
}

/**
 * Follows a restart by the modem's own uptime counter, so "done" means it really
 * restarted. Feed it one uptime reading (or null = no answer) at a time.
 * → 'waiting' | 'done' | 'ignored' | 'timeout'
 */
export class RebootWatch {
    constructor(startedAt, uptimeBefore, { ignoredAfter = 90, timeout = 360 } = {}) {
        Object.assign(this, { startedAt, uptimeBefore, ignoredAfter, timeout, wentAway: false });
    }

    see(now, uptime) {
        const t = now - this.startedAt;
        if (uptime === null) this.wentAway = true;
        else if (this.uptimeBefore !== null ? uptime < this.uptimeBefore : this.wentAway) return 'done';
        // Still counting up from before: it never restarted, even if a poll was lost.
        else if (t >= this.ignoredAfter) return 'ignored';
        return t >= this.timeout ? 'timeout' : 'waiting';
    }
}
