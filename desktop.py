"""QueryPilot's Windows desktop host and release updater."""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
from http.client import HTTPException
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from app import Handler, Workspace

VERSION = "0.4.0"
ORIGIN = "https://github.com/Sutharsan-TP/QueryPilot"
RELEASE_API = "https://api.github.com/repos/Sutharsan-TP/QueryPilot/releases/latest"
INSTALLER = "QueryPilot-Setup.exe"
PORT = 47865  # Keep the WebView storage origin stable across launches.


def latest_update():
    request = Request(RELEASE_API, headers={"User-Agent": "QueryPilot", "Accept": "application/vnd.github+json"})
    try:
        with urlopen(request, timeout=12) as response:
            release = json.loads(response.read(2_000_000))
    except HTTPError as error:
        if error.code == 404:
            return None
        raise
    tag = release.get("tag_name", "")
    if not re.fullmatch(r"v\d{1,6}\.\d{1,6}\.\d{1,6}", tag):
        return None
    if tuple(map(int, tag[1:].split("."))) <= tuple(map(int, VERSION.split("."))):
        return None
    url = f"{ORIGIN}/releases/download/{tag}/{INSTALLER}"
    for asset in release.get("assets", []):
        digest = asset.get("digest") or ""
        if asset.get("browser_download_url") == url and re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            return tag, url, digest[7:]
    raise ValueError("The release is missing a verified Windows installer.")


def download_installer(url, installer, digest):
    """Only expose the executable after a complete, verified download."""
    partial = installer.with_suffix(".part")
    try:
        checksum = hashlib.sha256()
        size = 0
        with urlopen(url, timeout=20) as response, partial.open("wb") as output:
            while chunk := response.read(256 * 1024):
                size += len(chunk)
                if size > 150 * 1024 * 1024:
                    raise ValueError("The installer exceeds the supported size.")
                checksum.update(chunk)
                output.write(chunk)
        if not size or checksum.hexdigest() != digest:
            raise ValueError("Incomplete or invalid download. Retry the update.")
        partial.replace(installer)
    except (HTTPException, OSError) as error:
        raise ValueError("Download interrupted. Check your connection and retry.") from error
    finally:
        partial.unlink(missing_ok=True)


class DesktopHandler(Handler):
    update_lock = threading.Lock()

    def do_GET(self):
        if self.path == "/api/desktop":
            if self.trusted_request():
                self.send_json({"version": VERSION, "updates": getattr(sys, "frozen", False)})
            else:
                self.error(403, "Use the QueryPilot window.")
            return
        super().do_GET()

    def do_POST(self):
        if self.path != "/api/desktop/update":
            return super().do_POST()
        if not self.trusted_request() or not getattr(sys, "frozen", False):
            self.error(403, "Updates require the installed app.")
            return
        if not self.update_lock.acquire(blocking=False):
            self.error(409, "An update check is already running.")
            return
        try:
            payload = self.get_payload(1024)
            action = payload.get("action")
            if action not in ("check", "install"):
                raise ValueError("Unknown update action.")
            update = latest_update()
            if action == "check" or update is None:
                self.send_json({"version": update[0] if update else None})
                return
            tag, url, digest = update
            if payload.get("version") != tag:
                raise ValueError("The available update changed. Check again.")
            with tempfile.TemporaryDirectory(prefix="querypilot-update-", ignore_cleanup_errors=True) as directory:
                installer = Path(directory) / INSTALLER
                download_installer(url, installer, digest)
                # NSIS runs from its temporary copy; this thread keeps the
                # original installer available until setup exits.
                process = subprocess.Popen([str(installer)])
                self.send_json({"started": True})
                process.wait()
        except (OSError, HTTPException, ValueError) as error:
            self.error(502, str(error))
        finally:
            self.update_lock.release()


def main():
    if "--verify-bundle" in sys.argv:
        from app import STATIC
        for asset in ("index.html", "ui.js", "styles.css", "period.mjs", "agent_history.mjs"):
            if not (STATIC / asset).read_bytes():
                raise RuntimeError(f"Missing bundled asset: {asset}")
        return
    import webview
    data = Path(os.environ["LOCALAPPDATA"]) / "QueryPilot"
    data.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="querypilot-") as directory:
        with ThreadingHTTPServer(("127.0.0.1", PORT), DesktopHandler) as server:
            server.workspace = Workspace(directory, None)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            webview.settings["ALLOW_DOWNLOADS"] = True
            webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
            webview.create_window(f"QueryPilot {VERSION}", f"http://127.0.0.1:{PORT}/",
                                  width=1320, height=860, min_size=(620, 480), text_select=True)
            try:
                webview.start(gui="edgechromium", private_mode=False, storage_path=str(data / "WebView"))
            finally:
                server.shutdown()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        ctypes.windll.user32.MessageBoxW(None, str(error), "QueryPilot could not start", 0x10)
        sys.exit(1)
