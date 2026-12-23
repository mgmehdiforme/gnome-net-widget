// GNOME side of the modem client: HTTP transport and the password keyring.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Secret from 'gi://Secret?version=1';
import Soup from 'gi://Soup?version=3.0';

const MAX_REPLY = 64 * 1024;
export const sha256 = text => GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);

/** post(object) → Promise<object> for one modem on the LAN. No redirects, size cap. */
export function modemTransport(session, ip, cancellable, networkError) {
    return payload => new Promise((resolve, reject) => {
        const msg = Soup.Message.new('POST', `http://${ip}/cgi-bin/http.cgi`);
        msg.set_flags(Soup.MessageFlags.NO_REDIRECT);
        msg.set_request_body_from_bytes('application/json', new GLib.Bytes(new TextEncoder().encode(JSON.stringify(payload))));
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            try {
                const bytes = s.send_and_read_finish(res);
                if (msg.get_status() !== 200 || bytes.get_size() > MAX_REPLY) throw new Error(`HTTP ${msg.get_status()}`);
                resolve(JSON.parse(new TextDecoder().decode(bytes.get_data())));
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) reject(e);
                else reject(networkError(e));
            }
        });
    });
}

// The password lives in the GNOME Keyring, tied to one modem id.
const SCHEMA = new Secret.Schema('io.github.mgmehdiforme.NetWidget.Modem', Secret.SchemaFlags.NONE,
    { app: Secret.SchemaAttributeType.STRING, modem: Secret.SchemaAttributeType.STRING });
const APP = 'net-widget';
const wrap = (start, finish) => new Promise((ok, no) => start((_o, r) => { try { ok(finish(r)); } catch (e) { no(e); } }));

export async function loadLogin(modem, cancellable = null) {
    const text = await wrap(cb => Secret.password_lookup(SCHEMA, { modem }, cancellable, cb), r => Secret.password_lookup_finish(r));
    if (!text) return null;
    try {
        const j = JSON.parse(text);
        return j.user && j.pass ? j : null;
    } catch (e) { return null; }
}

export const saveLogin = (modem, user, pass, cancellable = null) =>
    wrap(cb => Secret.password_store(SCHEMA, { app: APP, modem }, Secret.COLLECTION_DEFAULT, 'Net Widget: modem sign-in',
        JSON.stringify({ user, pass }), cancellable, cb), r => Secret.password_store_finish(r));

export const forgetLogin = (modem, cancellable = null) =>
    wrap(cb => Secret.password_clear(SCHEMA, { modem }, cancellable, cb), r => Secret.password_clear_finish(r));

/** Every password this app ever saved (uninstall). */
export const forgetAll = () =>
    wrap(cb => Secret.password_clear(SCHEMA, { app: APP }, null, cb), r => Secret.password_clear_finish(r));
