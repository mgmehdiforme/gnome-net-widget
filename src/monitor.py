#!/usr/bin/env python3
"""Net Widget radio monitor.

Records what a ZLT-style 4G/5G modem is connected to (bands, cells, signal
quality) next to how the connection really performs (latency, loss, speed), so
the Connection Advisor can compare bands and cells after two days.

* Python standard library only. Runs as a systemd user service.
* Radio values come from the modem's read-only status call (cmd 205, no login).
* Data stays on this computer: ~/.local/share/gnome-net-widget/radio/ (0600).
* It never logs in to the modem and never changes a setting.
"""
import argparse
import hashlib
import http.client
import json
import os
import signal
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time

SAMPLE_EVERY_S = 30
SPEED_EVERY_S = 40 * 60            # 36 scheduled tests a day, day and night
SPEED_AFTER_CHANGE_S = 90          # let a new band/cell settle, then measure it
SPEED_MIN_GAP_S = 8 * 60           # flapping between cells must not burn data
SPEED_MAX_BYTES = 8_000_000
SPEED_MAX_S = 7
SPEED_DAILY_CAP = 380_000_000
SPEED_CHANGE_TESTS = 10            # a day, on top of the schedule, never out of its share
TRIAL_MAX_S = 4 * 86400            # a forgotten lock trial must not test forever
REPORT_EVERY_S = 3600
UNKNOWN_RETRY_S = 300             # other networks: ask rarely
KEEP_DAYS = 14
LATENCY_HOST, LATENCY_PORT, LATENCY_TRIES = "1.1.1.1", 443, 5
SPEED_HOST = "speed.cloudflare.com"
MAX_REPLY = 64 * 1024

DATA_HOME = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
RADIO_DIR = os.path.join(DATA_HOME, "gnome-net-widget", "radio")

# Only radio facts are stored. The reply also holds usage counters etc.: dropped.
RADIO_FIELDS = (
    "network_type_str", "signal_lvl", "PLMN",
    "RSRP", "RSRQ", "RSSI", "SINR", "CQI", "PCI", "FREQ", "bandwidth", "currentband",
    "ENODEBID", "CELL_ID", "dl_mcs", "ul_mcs",
    "RSRP_5G", "RSRQ_5G", "SINR_5G", "CQI_5G", "PCI_5G", "FREQ_5G", "bandwidth_5g",
    "currentband_5g", "ENODEBID_5G", "CELL_ID_5G", "dl_mcs_5g", "ul_mcs_5g",
)


# ---------------------------------------------------------------- system facts
def default_routes(text):
    """/proc/net/route -> [(metric, iface, gateway)] for default routes."""
    out = []
    for line in text.splitlines()[1:]:
        f = line.split()
        if len(f) < 8 or f[1] != "00000000":
            continue
        gw = socket.inet_ntoa(struct.pack("<L", int(f[2], 16)))
        out.append((int(f[6]), f[0], gw))
    return sorted(out)


def is_hardware(iface):
    return os.path.exists(f"/sys/class/net/{iface}/device")


def current_path():
    """(physical iface, modem ip, traffic goes through a VPN) or None."""
    with open("/proc/net/route", encoding="ascii") as f:
        routes = default_routes(f.read())
    phys = next((r for r in routes if is_hardware(r[1]) and r[2] != "0.0.0.0"), None)
    if not phys:
        return None
    return phys[1], phys[2], not is_hardware(routes[0][1])


def iface_rx_bytes(iface):
    with open(f"/sys/class/net/{iface}/statistics/rx_bytes", encoding="ascii") as f:
        return int(f.read())


def wifi_dbm(iface):
    """Wi-Fi signal to the modem in dBm, or None on cable."""
    try:
        with open("/proc/net/wireless", encoding="ascii") as f:
            for line in f:
                name, _, rest = line.partition(":")
                if name.strip() == iface:
                    return int(float(rest.split()[2]))
    except (OSError, ValueError, IndexError):
        pass
    return None


# ----------------------------------------------------------------------- modem
def modem_call(ip, cmd, port=80, timeout=6):
    """Read-only status call. Returns the JSON object or None. No redirects."""
    body = json.dumps({"cmd": cmd, "method": "GET", "language": "EN", "sessionId": ""})
    conn = http.client.HTTPConnection(ip, port, timeout=timeout)
    try:
        conn.request("POST", "/cgi-bin/http.cgi", body, {"Content-Type": "application/json"})
        res = conn.getresponse()
        raw = res.read(MAX_REPLY + 1)
        if res.status != 200 or len(raw) > MAX_REPLY:
            return None
        data = json.loads(raw.decode("utf-8", "replace"))
        return data if isinstance(data, dict) and data.get("success") is True else None
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        conn.close()


def radio_fields(reply):
    """Keep only the known radio fields, as short strings, without empty ones."""
    out = {}
    for k in RADIO_FIELDS:
        v = str(reply.get(k) or "").strip()
        if v and v not in ("-", "NULL"):
            out[k] = v[:48]
    return out


def modem_id(ip, port=80):
    """Stable, non-reversible-looking id so two modems are never mixed."""
    info = modem_call(ip, 0, port)
    mac = str((info or {}).get("lanMac") or "")
    return hashlib.sha256(f"net-widget:{mac}".encode()).hexdigest()[:12] if mac else None


def config_key(r):
    """What the modem is attached to; a change triggers a fresh speed test."""
    return "|".join(r.get(k, "") for k in ("currentband", "PCI", "currentband_5g", "PCI_5G"))


class LoadWatch(threading.Thread):
    """Reads the modem while a download runs.

    Modems add carriers (bands) under load and drop them when idle, so the
    configuration read before a test is not always the one that carried it.
    """

    def __init__(self, ip, port=80, every=0.3):
        super().__init__(daemon=True)
        self.ip, self.port, self.every = ip, port, every
        self.seen = []
        self._halt = threading.Event()

    def run(self):
        while not self._halt.is_set():      # read at once: fast downloads are short
            reply = modem_call(self.ip, 205, self.port, timeout=3)
            if reply:
                self.seen.append(radio_fields(reply))
            self._halt.wait(self.every)

    def finish(self):
        self._halt.set()
        self.join(4)
        return list(self.seen)


def under_load(readings):
    """(most frequent configuration, primary cell changed) of readings, or (None, False)."""
    if not readings:
        return None, False
    keys = [config_key(r) for r in readings]
    top = max(set(keys), key=lambda k: (keys.count(k), keys.index(k)))
    primaries = {(r.get("PCI", "").split("+")[0], r.get("FREQ", "").split("+")[0]) for r in readings}
    return readings[len(keys) - 1 - keys[::-1].index(top)], len(primaries) > 1


# ---------------------------------------------------------------- measurements
def latency(iface, host=LATENCY_HOST, port=LATENCY_PORT, tries=LATENCY_TRIES, timeout=3.0, gap=0.15):
    """TCP connect times over the modem's own link (not through a VPN).

    ICMP is blocked on some mobile networks; a TCP handshake is one round trip.
    Returns {"ms": median, "jit": spread, "loss": failed share 0..1}.
    """
    times = []
    for i in range(tries):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(timeout)
        try:
            if iface:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, iface.encode() + b"\0")
            t = time.monotonic()
            s.connect((host, port))
            times.append((time.monotonic() - t) * 1000)
        except OSError:
            pass
        finally:
            s.close()
        if i < tries - 1:
            time.sleep(gap)
    times.sort()
    out = {"loss": round(1 - len(times) / tries, 2)}
    if times:
        out["ms"] = round(times[len(times) // 2], 1)
        out["jit"] = round(times[-1] - times[0], 1)
    return out


def speed_test(iface, host=SPEED_HOST, max_bytes=SPEED_MAX_BYTES, max_s=SPEED_MAX_S):
    """Short download over the user's normal route.

    The rate is taken from the physical interface counter, so traffic that was
    already running counts too: the result is what the radio link delivered.
    The first second (TCP slow start) is left out when there is enough data.
    """
    sock = None
    got = 0
    start = None
    before = iface_rx_bytes(iface)
    try:
        sock = socket.create_connection((host, 443), timeout=8)
        sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
        sock.sendall(
            f"GET /__down?bytes={max_bytes} HTTP/1.1\r\nHost: {host}\r\n"
            "User-Agent: net-widget-monitor\r\nConnection: close\r\n\r\n".encode())
        first = sock.recv(65536)
        status = first.split(b"\r\n", 1)[0]
        if b" 200" not in status:
            return {"err": "http", "used": iface_rx_bytes(iface) - before}
        start = time.monotonic()
        marks = [(0.0, iface_rx_bytes(iface))]
        got = len(first)
        while True:
            sock.settimeout(max(0.2, max_s - (time.monotonic() - start)))
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                chunk = b""                 # stalled: a very slow result, not a missing one
            now = time.monotonic() - start
            if chunk:
                got += len(chunk)
            if now - marks[-1][0] >= 0.25 or not chunk:
                marks.append((now, iface_rx_bytes(iface)))
            if not chunk or now >= max_s:
                break
        end_t, end_b = marks[-1]
        base = next((m for m in marks if m[0] >= 1.0), marks[0])
        if end_t - base[0] < 1.0:
            base = marks[0]
        span = end_t - base[0]
        if span < 0.2:
            return {"err": "short", "used": got}
        return {"mbps": round((end_b - base[1]) * 8 / 1e6 / span, 2), "used": max(got, 0)}
    except (OSError, ValueError):
        if start is not None:               # broke off mid-way: count what arrived
            span = max(time.monotonic() - start, 1.0)
            return {"mbps": round((iface_rx_bytes(iface) - before) * 8 / 1e6 / span, 2), "used": got}
        return {"err": "net", "used": got}
    finally:
        if sock is not None:
            sock.close()


# --------------------------------------------------------------------- storage
def ensure_dir(path):
    os.makedirs(path, mode=0o700, exist_ok=True)
    os.chmod(path, 0o700)


def write_json(path, obj):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))  # mkstemp is 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, separators=(",", ":"))
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def append_line(directory, rec, now):
    path = os.path.join(directory, time.strftime("samples-%Y-%m-%d.jsonl", time.localtime(now)))
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, separators=(",", ":")) + "\n")


def trial_filter(directory):
    """t -> is it in the first days of a lock test? Those samples are the proof of
    its result, so they are kept. Same rule as store.js."""
    data = read_json(os.path.join(directory, "trials.json"))
    spans = []
    for p in [*(data.get("done") or []), data.get("active")]:
        try:
            start = float(p["from"])
            spans.append((start, min(float(p.get("to") or start + TRIAL_MAX_S), start + TRIAL_MAX_S)))
        except (TypeError, KeyError, ValueError, AttributeError):
            pass
    return lambda t: any(a <= t < b for a, b in spans)


def prune(directory, now, keep_days=KEEP_DAYS):
    in_trial = trial_filter(directory)
    limit = time.strftime("samples-%Y-%m-%d.jsonl", time.localtime(now - keep_days * 86400))
    for name in os.listdir(directory):
        if not (name.startswith("samples-") and name.endswith(".jsonl") and name < limit):
            continue
        path = os.path.join(directory, name)
        tests = []
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    rec = json.loads(line)
                    if rec.get("dl") or in_trial(rec["t"]):
                        tests.append(slim(rec))
                except (ValueError, AttributeError, KeyError, TypeError):
                    pass
        if tests:
            fd, tmp = tempfile.mkstemp(dir=directory)       # 0600
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.writelines(json.dumps(r, separators=(",", ":")) + "\n" for r in tests)
            os.replace(tmp, os.path.join(directory, name.replace("samples", "tests", 1)))
        os.unlink(path)


def slim(rec):
    """Old speed tests stay as evidence, without the IDs that locate the cell."""
    for r in (rec.get("r"), (rec.get("dl") or {}).get("r")):
        for k in ("PLMN", "ENODEBID", "CELL_ID", "ENODEBID_5G", "CELL_ID_5G"):
            if isinstance(r, dict):
                r.pop(k, None)
    return rec


class SpeedBudget:
    """Decides when a speed test may run, and enforces the daily data cap.

    Scheduled tests keep their own share, so a modem that keeps changing cells
    cannot use up the data before the busy evening hours.
    """

    def __init__(self, state, enabled=True):
        self.enabled = enabled
        self.day = state.get("speed_day", "")
        self.used = int(state.get("speed_used", 0))
        self.extra = int(state.get("speed_extra", 0))
        self.last = float(state.get("speed_last", 0))
        self.key = None
        self.key_since = 0.0
        self.key_tested = True
        self.was_extra = False

    def see(self, key, now):
        if key != self.key:
            self.key_tested = self.key is None  # the first config after start is not a change
            self.key, self.key_since = key, now

    def due(self, now):
        day = time.strftime("%Y-%m-%d", time.localtime(now))
        if day != self.day:
            self.day, self.used, self.extra = day, 0, 0
        if self.last > now:                     # the clock was set back
            self.last = 0
        if not self.enabled or self.used + SPEED_MAX_BYTES > SPEED_DAILY_CAP:
            return False
        self.was_extra = False
        if now - self.last >= SPEED_EVERY_S:
            return True
        self.was_extra = (not self.key_tested and self.extra < SPEED_CHANGE_TESTS
                          and now - self.key_since >= SPEED_AFTER_CHANGE_S
                          and now - self.last >= SPEED_MIN_GAP_S)
        return self.was_extra

    def done(self, now, used):
        self.key_tested = True
        if self.was_extra:
            self.extra += 1
        self.last = now
        self.used += max(0, used)

    def state(self):
        return {"speed_day": self.day, "speed_used": self.used,
                "speed_extra": self.extra, "speed_last": self.last}


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def speed_wanted(directory, now):
    """Speed tests cost data: stop them once a result is ready, unless a lock
    trial is running (written by the Connection Advisor)."""
    trial = read_json(os.path.join(directory, "trials.json")).get("active") or {}
    try:
        if 0 <= now - float(trial.get("from", 0)) < TRIAL_MAX_S:
            return True
    except (TypeError, ValueError):
        pass
    return not (os.path.exists(os.path.join(directory, "result.json"))
                or read_json(os.path.join(directory, "report.json")).get("ready"))


def start_report(directory):
    """Let the analysis (same code as the Advisor window) refresh the result and
    notify when it is ready. Optional: skipped when gjs is missing."""
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "report.js")
    if not os.path.exists(script):
        return None
    try:
        return subprocess.Popen(["gjs", "-m", script, "--dir", directory, "--notify"],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    except OSError:
        return None


# ------------------------------------------------------------------------ main
def take_sample(path, budget, now, port=80):
    """One record, or None when no supported modem answers."""
    iface, ip, vpn = path
    reply = modem_call(ip, 205, port)
    if not reply:
        return None
    radio = radio_fields(reply)
    if "network_type_str" not in radio and "currentband" not in radio:
        return None
    rec = {"t": int(now), "r": radio, "lat": latency(iface)}
    if vpn:
        rec["vpn"] = 1
    dbm = wifi_dbm(iface)
    if dbm is not None:
        rec["wifi"] = dbm
    budget.see(config_key(radio), now)
    if budget.due(now):
        watch = LoadWatch(ip, port)
        watch.start()
        rec["dl"] = speed_test(iface)
        used_radio, moved = under_load(watch.finish())
        budget.done(now, rec["dl"].get("used", 0))
        if used_radio:
            rec["dl"]["r"] = used_radio
        if not used_radio:                  # no reading during it: the ones around it must agree
            after = modem_call(ip, 205, port)
            moved = not after or config_key(radio_fields(after)) != config_key(radio)
        if moved:
            rec["dl"]["moved"] = 1          # cannot be credited to one cell
        # The test server was unreachable. If the mobile link was dead too, that is a
        # real (zero) result; otherwise the server or VPN is to blame: no result.
        if rec["dl"].get("err") == "net" and rec["lat"]["loss"] >= 0.6:
            rec["dl"]["mbps"] = 0.0
    return rec


def run(directory, speed=True, once=False):
    ensure_dir(directory)
    state_path = os.path.join(directory, "monitor.json")
    state = read_json(state_path)
    budget = SpeedBudget(state, speed)
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    known_ip, mid, last_prune = None, None, 0.0
    report, last_report = None, time.monotonic()
    met, quiet_until, quiet_for = set(), 0.0, None
    while not stop.is_set():
        began = time.monotonic()
        now = time.time()
        rec = None
        try:
            path = current_path()
            if path:
                here = path[:2]
                if here != known_ip:          # new network: identify the modem again
                    mid = None
                    if here in met or here != quiet_for or time.monotonic() >= quiet_until:
                        mid = modem_id(path[1])
                    known_ip = here if mid else None
                    if mid:
                        met.add(here)         # a modem we know: a restart, ask again soon
                    elif here != quiet_for or time.monotonic() >= quiet_until:
                        quiet_for, quiet_until = here, time.monotonic() + UNKNOWN_RETRY_S
                if mid:
                    budget.enabled = speed and speed_wanted(directory, now)
                    rec = take_sample(path, budget, now)
                    if rec is None:
                        known_ip = None       # maybe rebooted or replaced
            if rec:
                rec["m"] = mid
                append_line(directory, rec, now)
            if now - last_prune > 86400 or last_prune > now:
                prune(directory, now)
                last_prune = now
            write_json(state_path, {**budget.state(), "pid": os.getpid(), "seen": int(now),
                                    "ok": bool(rec), "speed_on": speed})
        except OSError as e:
            print(f"net-widget-monitor: {e}", file=sys.stderr, flush=True)
        if report is not None and report.poll() is not None:
            report = None
        if not once and report is None and time.monotonic() - last_report >= REPORT_EVERY_S:
            report, last_report = start_report(directory), time.monotonic()
        if once:
            return 0 if rec else 1
        stop.wait(max(1.0, SAMPLE_EVERY_S - (time.monotonic() - began)))
    return 0


def main():
    ap = argparse.ArgumentParser(description="Record 4G/5G radio quality for Net Widget's Connection Advisor.")
    ap.add_argument("--dir", default=RADIO_DIR, help="where samples are stored")
    ap.add_argument("--no-speed", action="store_true", help="never run speed tests")
    ap.add_argument("--once", action="store_true", help="take one sample and exit")
    a = ap.parse_args()
    return run(a.dir, speed=not a.no_speed, once=a.once)


if __name__ == "__main__":
    sys.exit(main())
