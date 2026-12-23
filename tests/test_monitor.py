"""Collector tests against a mock modem. python3 -m unittest discover tests"""
import hashlib
import importlib.util
import json
import os
import stat
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

spec = importlib.util.spec_from_file_location(
    "monitor", os.path.join(os.path.dirname(__file__), "..", "src", "monitor.py"))
mon = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mon)

RADIO = {"success": True, "cmd": 205, "RSRP": "-76", "SINR": "-9", "PCI": "123+123", "FREQ": "1450+300",
         "currentband": "3+1", "network_type_str": "4G+", "RSRP_5G": "", "mon_total_flow": "1000.50", "ECGI": "x"}


class Modem(BaseHTTPRequestHandler):
    replies = {205: RADIO, 0: {"success": True, "lanMac": "AA:BB"}}

    def do_POST(self):
        cmd = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["cmd"]
        body = json.dumps(self.replies.get(cmd, {"success": False, "message": "NO_AUTH"})).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class WithModem(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), Modem)
        cls.port = cls.srv.server_port
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def test_calls_and_id(self):
        self.assertEqual(mon.modem_call("127.0.0.1", 205, self.port)["RSRP"], "-76")
        self.assertIsNone(mon.modem_call("127.0.0.1", 161, self.port))
        self.assertEqual(mon.modem_id("127.0.0.1", self.port),
                         hashlib.sha256(b"net-widget:AA:BB").hexdigest()[:12])

    def test_load_watch(self):
        w = mon.LoadWatch("127.0.0.1", self.port, every=0.02)
        w.start()
        threading.Event().wait(0.3)
        self.assertGreater(len(w.finish()), 2)

    def test_latency_on_a_real_socket(self):
        r = mon.latency(None, "127.0.0.1", self.port, tries=3, gap=0)
        self.assertEqual(r["loss"], 0)
        self.assertLess(r["ms"], 100)
        s = mon.socket.socket()            # a port nobody listens on
        s.bind(("127.0.0.1", 0))
        self.assertEqual(mon.latency(None, "127.0.0.1", s.getsockname()[1], tries=2, gap=0), {"loss": 1.0})
        s.close()


class Pure(unittest.TestCase):
    def test_only_radio_fields_are_kept(self):
        f = mon.radio_fields(RADIO)
        self.assertEqual(f["currentband"], "3+1")
        for k in ("mon_total_flow", "ECGI", "RSRP_5G"):
            self.assertNotIn(k, f)

    def test_routes(self):
        text = ("h\ntun0 00000000 0100080A 0003 0 0 50 00000000 0 0 0\n"
                "wlan0 00000000 0101A8C0 0003 0 0 600 00000000 0 0 0\n")
        self.assertEqual(mon.default_routes(text), [(50, "tun0", "10.8.0.1"), (600, "wlan0", "192.168.1.1")])

    def test_under_load(self):
        a, b = {"currentband": "3", "PCI": "1", "FREQ": "9"}, {"currentband": "3+1", "PCI": "1+1", "FREQ": "9+5"}
        self.assertEqual(mon.under_load([a, b, b]), (b, False))
        self.assertTrue(mon.under_load([a, {**a, "PCI": "2"}])[1])
        self.assertEqual(mon.under_load([]), (None, False))

    def test_budget(self):
        t = 1_800_000_000.0
        b = mon.SpeedBudget({})
        b.see("a", t)
        self.assertTrue(b.due(t))
        b.done(t, 8_000_000)
        self.assertFalse(b.due(t + 60))
        b.see("b", t + 100)
        self.assertFalse(b.due(t + 500 - 1 if mon.SPEED_MIN_GAP_S > 499 else t + 101))
        self.assertTrue(b.due(t + 100 + mon.SPEED_MIN_GAP_S))
        b.done(t + 600, 8_000_000)
        self.assertEqual(b.extra, 1)
        b.used = mon.SPEED_DAILY_CAP
        b.day = mon.time.strftime("%Y-%m-%d", mon.time.localtime(t + 4000))
        self.assertFalse(b.due(t + 4000))

    def test_flapping_cannot_use_up_the_schedule(self):
        b, t, tests = mon.SpeedBudget({}), 1_800_000_000.0, 0
        day = mon.time.strftime("%Y-%m-%d", mon.time.localtime(t))
        n = 0
        while mon.time.strftime("%Y-%m-%d", mon.time.localtime(t)) == day:
            n += 1
            b.see(str(n // 20), t)
            if b.due(t):
                b.done(t, mon.SPEED_MAX_BYTES)
                tests += 1
            t += 30
        self.assertLessEqual(b.extra, mon.SPEED_CHANGE_TESTS)
        self.assertLessEqual(b.used, mon.SPEED_DAILY_CAP)
        full = 24 * 3600 // mon.SPEED_EVERY_S + mon.SPEED_CHANGE_TESTS
        self.assertLessEqual(full * mon.SPEED_MAX_BYTES, mon.SPEED_DAILY_CAP)

    def test_results_are_not_dropped_by_speed(self):
        """A stalled server gives a slow result; a fast one still gets a reading."""
        srv = mon.socket.create_server(("127.0.0.1", 0))

        def serve():
            c, _ = srv.accept()
            c.recv(1000)
            c.sendall(b"HTTP/1.1 200 OK\r\n\r\n" + b"x" * 1000)
            threading.Event().wait(2)
            c.close()
        threading.Thread(target=serve, daemon=True).start()
        real, ctx, rx = mon.socket.create_connection, mon.ssl.create_default_context, mon.iface_rx_bytes
        plain = type("Ctx", (), {"wrap_socket": staticmethod(lambda s, server_hostname: s)})
        try:
            mon.socket.create_connection = lambda _a, timeout: real(srv.getsockname(), timeout=timeout)
            mon.ssl.create_default_context = lambda: plain
            mon.iface_rx_bytes = lambda _i: 0
            r = mon.speed_test("x", max_s=1.2)
        finally:
            mon.socket.create_connection, mon.ssl.create_default_context, mon.iface_rx_bytes = real, ctx, rx
            srv.close()
        self.assertEqual(r["mbps"], 0.0)

    def test_storage(self):
        with tempfile.TemporaryDirectory() as d:
            now = 1_800_000_000
            mon.append_line(d, {"t": now}, now)
            past = now - 20 * 86400
            mon.write_json(os.path.join(d, "trials.json"), {"done": [{"from": 3, "to": 5}, None, {"x": 1}], "active": None})
            mon.append_line(d, {"t": 4, "r": {"PLMN": "9"}}, past)
            mon.append_line(d, {"t": 1}, past)
            mon.append_line(d, {"t": 2, "r": {"PCI": "1", "CELL_ID": "X"}, "dl": {"mbps": 5}}, past)
            f = [n for n in sorted(os.listdir(d)) if n.startswith("samples-")][-1]
            self.assertEqual(stat.S_IMODE(os.stat(os.path.join(d, f)).st_mode), 0o600)
            mon.prune(d, now)
            names = sorted(os.listdir(d))
            self.assertEqual([names[0], names[1][:6], names[2]], [f, "tests-", "trials.json"])
            with open(os.path.join(d, names[1]), encoding="utf-8") as fh:
                self.assertEqual([json.loads(x) for x in fh],
                                 [{"t": 4, "r": {}}, {"t": 2, "r": {"PCI": "1"}, "dl": {"mbps": 5}}])
            mon.prune(d, now)
            self.assertEqual(sorted(os.listdir(d)), names)
            self.assertTrue(mon.speed_wanted(d, now))
            mon.write_json(os.path.join(d, "report.json"), {"ready": True})
            self.assertFalse(mon.speed_wanted(d, now))
            os.unlink(os.path.join(d, "report.json"))
            mon.write_json(os.path.join(d, "result.json"), {"at": 1})
            self.assertFalse(mon.speed_wanted(d, now + 30 * 86400))
            mon.write_json(os.path.join(d, "trials.json"), {"active": {"from": now - 100}})
            self.assertTrue(mon.speed_wanted(d, now))


if __name__ == "__main__":
    unittest.main()
