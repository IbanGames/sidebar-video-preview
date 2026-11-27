#!/usr/bin/env python3
"""Scratch-instance harness for sidebar-video-preview.

Copies your Zen profile to /tmp (read-only on the original, secrets and
sessions left out), installs the mod there, serves dev/test/video.html, launches a
separate Zen (--no-remote, own profile, Marionette on a private port), runs
the scenario in scenario.js through Marionette's chrome context, prints the
results, then kills the instance and deletes the copy.

Usage: python3 dev/test/harness.py [--headless] [--keep]

The profile to copy comes from $SVP_SOURCE_PROFILE, else it is auto-detected
(dev/install.py's detection). The Zen binary comes from $SVP_ZEN_BIN, else
`zen` / `zen-browser` on PATH, else /opt/zen-browser-bin/zen.

The mod is installed into the copy with the real dev/install.py (script + CSS). The
scenario saves screenshots to /tmp/svp-shots/ and reports layout checks; the exit
code is 1 if one fails.
"""

import functools
import http.server
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import install  # dev/install.py: profile detection and the mod installer

PROFILE = Path("/tmp/svp-profile")
MEDIA = Path("/tmp/svp-media")
TEST = Path(__file__).resolve().parent
MARIONETTE_PORT = 2899
HTTP_PORT = 8917

EXCLUDES = [
    "cache2", "storage", "sessionstore*", "zen-sessions*", "lock", ".parentlock",
    "cookies.sqlite*", "logins*.json", "key4.db", "signedInUser.json", "weave",
    "extensions", "extensions.json", "extension-*", "gmp-*", "places.sqlite*",
    "favicons.sqlite*", "synced-tabs.db*", "zia-icons", "crashes", "minidumps",
    "datareporting", "saved-telemetry-pings", "security_state",
    "SiteSecurityServiceState*",  # the real HSTS entries for youtube.com / twitch.tv would upgrade the test pages to https
]

PREFS = {
    "marionette.port": MARIONETTE_PORT,
    # The mod only previews YouTube and Twitch: these names (and one that merely
    # ends like YouTube's) resolve to the local test server, over plain http.
    "network.dns.localDomains": "www.youtube.com,www.twitch.tv,www.example.com,www.notyoutube.com",
    "network.stricttransportsecurity.preloadlist": False,
    "dom.security.https_first": False,
    "dom.security.https_only_mode": False,
    "media.autoplay.default": 0,
    "media.autoplay.blocking_policy": 0,
    "browser.sessionstore.resume_from_crash": False,
    "browser.shell.checkDefaultBrowser": False,
    "extensions.update.enabled": False,
    "app.update.enabled": False,
    "services.sync.engine.tabs": False,
    "datareporting.policy.dataSubmissionEnabled": False,
    "toolkit.telemetry.enabled": False,
}


def find_source_profile():
    """The profile to copy: $SVP_SOURCE_PROFILE, else the one install.py detects."""
    given = os.environ.get("SVP_SOURCE_PROFILE")
    if given:
        path = Path(given).expanduser()
        if not path.is_dir():
            sys.exit(f"error: SVP_SOURCE_PROFILE {path} is not a folder")
        return path
    return install.detect_profile(install.default_zen_dirs())


def find_zen():
    """The Zen binary: $SVP_ZEN_BIN, else zen / zen-browser on PATH, else the Arch package path."""
    for candidate in (os.environ.get("SVP_ZEN_BIN"), shutil.which("zen"), shutil.which("zen-browser"),
                      "/opt/zen-browser-bin/zen"):
        if candidate and Path(candidate).is_file():
            return candidate
    sys.exit("error: Zen binary not found. Set SVP_ZEN_BIN to its path.")


def setup_profile(source):
    if PROFILE.exists():
        shutil.rmtree(PROFILE)
    cmd = ["rsync", "-a"] + [f"--exclude={e}" for e in EXCLUDES]
    cmd += [f"{source}/", f"{PROFILE}/"]
    subprocess.run(cmd, check=True)
    prefs = dict(PREFS, **json.loads(os.environ.get("SVP_PREFS", "{}")))  # e.g. SVP_PREFS='{"zia.features.media-player": true}'
    with open(PROFILE / "user.js", "a") as f:
        for k, v in prefs.items():
            f.write(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n")
    install_mod()


def install_mod():
    """Installs the mod into the copy with the real installer (install.py)."""
    subprocess.run([sys.executable, str(TEST.parent / "install.py"), "--profile", str(PROFILE)], check=True)
    mods = PROFILE / "chrome/sine-mods"
    disabled = [m for m in os.environ.get("SVP_DISABLE_MODS", "").split(",") if m]
    if disabled:
        registry = json.loads((mods / "mods.json").read_text())
        for mod_id in disabled:
            if mod_id in registry:
                registry[mod_id]["enabled"] = False
        (mods / "mods.json").write_text(json.dumps(registry))


def make_media():
    MEDIA.mkdir(exist_ok=True)
    out = MEDIA / "test.webm"
    if out.exists():
        return
    # 90 s (PiP wants >= 45 s), moving test pattern, audible but very quiet tone.
    subprocess.run([
        "ffmpeg", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
        "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000,volume=0.003",
        "-t", "90", "-c:v", "libvpx", "-b:v", "300k", "-deadline", "realtime",
        "-cpu-used", "8", "-c:a", "libopus", "-b:a", "32k", str(out),
    ], check=True)


class Handler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        path = path.split("?")[0]
        if path.startswith("/media/"):
            return str(MEDIA / path[len("/media/"):])
        return str(TEST / path.lstrip("/"))

    def log_message(self, *args):
        pass


def serve():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", HTTP_PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class Marionette:
    def __init__(self, port, timeout=60):
        deadline = time.time() + timeout
        while True:
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), timeout=5)
                break
            except OSError:
                if time.time() > deadline:
                    raise
                time.sleep(0.5)
        self.sock.settimeout(400)
        self.buf = b""
        self.id = 0
        self.read()  # handshake

    def read(self):
        while b":" not in self.buf:
            self.buf += self.recv()
        size, _, rest = self.buf.partition(b":")
        size = int(size)
        while len(rest) < size:
            rest += self.recv()
        self.buf = rest[size:]
        return json.loads(rest[:size])

    def recv(self):
        data = self.sock.recv(65536)
        if not data:
            raise ConnectionError("marionette closed")
        return data

    def cmd(self, name, params=None):
        self.id += 1
        body = json.dumps([0, self.id, name, params or {}]).encode()
        self.sock.sendall(str(len(body)).encode() + b":" + body)
        while True:
            msg = self.read()
            if msg[0] == 1 and msg[1] == self.id:
                if msg[2]:
                    raise RuntimeError(f"{name}: {msg[2]}")
                return msg[3]

    def js(self, script, *args):
        return self.cmd("WebDriver:ExecuteScript", {"script": script, "args": list(args)}).get("value")


def main():
    headless = "--headless" in sys.argv
    keep = "--keep" in sys.argv
    zen = find_zen()
    source = find_source_profile()
    print(f"source profile: {source}\nzen binary: {zen}", flush=True)
    make_media()
    Path("/tmp/svp-shots").mkdir(exist_ok=True)
    exit_code = 0
    setup_profile(source)
    server = serve()
    env = dict(os.environ, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1")
    args = [zen, "--profile", str(PROFILE), "--no-remote", "--marionette",
            "--remote-allow-system-access"]
    if headless:
        args.append("--headless")
    proc = subprocess.Popen(args, env=env, stdout=open("/tmp/svp-zen.log", "w"),
                            stderr=subprocess.STDOUT, start_new_session=True)
    print(f"zen pid {proc.pid}", flush=True)
    try:
        m = Marionette(MARIONETTE_PORT)
        m.cmd("WebDriver:NewSession", {"capabilities": {}})
        m.cmd("Marionette:SetContext", {"value": "chrome"})
        m.cmd("WebDriver:SetTimeouts", {"script": 240000})
        scenario = "return (async () => {\n" + Path(os.environ.get("SVP_SCENARIO", TEST / "scenario.js")).read_text() + "\n})();"
        result = m.js(scenario, f"http://127.0.0.1:{HTTP_PORT}")
        Path("/tmp/svp-result.json").write_text(json.dumps(result, indent=1))
        print("result in /tmp/svp-result.json", flush=True)
        checks = result.get("checks", {})
        failed = {k: v for k, v in checks.items() if v != "ok"}
        print(f"layout checks: {len(checks) - len(failed)} ok, {len(failed)} failed (screenshots in /tmp/svp-shots/)", flush=True)
        for name, detail in failed.items():
            print(f"  {name}: {detail}", flush=True)
        exit_code = 1 if failed else 0
        try:
            m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
        except Exception:
            pass
    finally:
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)  # our own session group only
            proc.wait()
        server.shutdown()
        if not keep:
            shutil.rmtree(PROFILE, ignore_errors=True)
        print("instance stopped, profile copy", "kept" if keep else "deleted", flush=True)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
