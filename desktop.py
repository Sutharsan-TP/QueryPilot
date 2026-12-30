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
from gemini_settings import configure_windows_storage, configuration, update_configuration

VERSION = "0.5.1"
ORIGIN = "https://github.com/Sutharsan-TP/QueryPilot"
RELEASE_API = "https://api.github.com/repos/Sutharsan-TP/QueryPilot/releases/latest"
INSTALLER = "QueryPilot-Setup.exe"
PORT = 47865  # Keep the WebView storage origin stable across launches.


def windows_update_transport():
    return os.name == "nt" and getattr(sys, "frozen", False)


def windows_fetch(url, destination, limit, timeout):
    """Use the OS-managed HTTPS client in the packaged Windows app."""
    root = os.environ.get("SystemRoot")
    if not root or not Path(root).is_absolute():
        raise ValueError("The Windows system directory is unavailable. Open GitHub Releases to update.")
    system_root = Path(root)
    # A 32-bit process on 64-bit Windows may need Sysnative to reach system curl.
    curl = next((system_root / folder / "curl.exe" for folder in ("Sysnative", "System32")
                 if (system_root / folder / "curl.exe").is_file()), None)
    if curl is None:
        raise ValueError("Windows curl is unavailable. Download the installer from GitHub Releases.")
    try:
        result = subprocess.run(
            [str(curl), "--disable", "--fail", "--silent", "--location", "--max-redirs", "4",
             "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "8",
             "--max-time", str(timeout), "--max-filesize", str(limit), "--user-agent", "QueryPilot",
             "--output", str(destination), "--", url],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout+3,
            creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0), shell=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ValueError("The Windows update connection failed. Try again or use GitHub Releases.") from error
    if result.returncode:
        raise ValueError(f"Windows could not fetch the update from GitHub (curl code {result.returncode}). "
                         "Try again or use GitHub Releases.")
    if not destination.is_file() or destination.stat().st_size > limit:
        raise ValueError("The update response exceeded the supported size.")


def latest_update(current_version=None):
    if windows_update_transport():
        with tempfile.TemporaryDirectory(prefix="querypilot-release-") as directory:
            metadata = Path(directory) / "release.json"
            windows_fetch(RELEASE_API,metadata,2_000_000,18)
            release = json.loads(metadata.read_bytes())
    else:
        request = Request(RELEASE_API, headers={"User-Agent": "QueryPilot", "Accept": "application/vnd.github+json"})
        try:
            with urlopen(request, timeout=12) as response:
                release = json.loads(response.read(2_000_000))
        except HTTPError as error:
            if error.code == 404:
                return None
            raise
    if not isinstance(release,dict):
        raise ValueError("GitHub returned invalid release information.")
    tag = release.get("tag_name", "")
    if not isinstance(tag,str):
        raise ValueError("GitHub returned an invalid release tag.")
    if not re.fullmatch(r"v\d{1,6}\.\d{1,6}\.\d{1,6}", tag):
        return None
    if tuple(map(int, tag[1:].split("."))) <= tuple(map(int, (current_version or VERSION).split("."))):
        return None
    url = f"{ORIGIN}/releases/download/{tag}/{INSTALLER}"
    assets = release.get("assets")
    if not isinstance(assets,list):
        raise ValueError("GitHub returned an invalid release asset list.")
    for asset in assets:
        if not isinstance(asset,dict):
            continue
        digest = asset.get("digest")
        if asset.get("browser_download_url") == url and isinstance(digest,str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            return tag, url, digest[7:]
    raise ValueError("The release is missing a verified Windows installer.")


def download_installer(url, installer, digest):
    """Only expose the executable after a complete, verified download."""
    partial = installer.with_suffix(".part")
    try:
        checksum = hashlib.sha256()
        size = 0
        limit = 150 * 1024 * 1024
        if windows_update_transport():
            windows_fetch(url,partial,limit,60)
            with partial.open("rb") as downloaded:
                while chunk := downloaded.read(256 * 1024):
                    checksum.update(chunk)
                    size += len(chunk)
        else:
            with urlopen(url, timeout=20) as response, partial.open("wb") as output:
                while chunk := response.read(256 * 1024):
                    size += len(chunk)
                    if size > limit:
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
        if self.path == "/api/desktop/gemini":
            if self.trusted_request():
                self.send_json(configuration()[1])
            else:
                self.error(403,"Use the QueryPilot window.")
            return
        if self.path == "/api/desktop":
            if self.trusted_request():
                self.send_json({"version": VERSION, "updates": getattr(sys, "frozen", False)})
            else:
                self.error(403, "Use the QueryPilot window.")
            return
        super().do_GET()

    def do_POST(self):
        if self.path == "/api/desktop/gemini":
            if not self.trusted_request():
                self.error(403,"Use the QueryPilot window.")
                return
            try:
                self.send_json(update_configuration(self.get_payload(2048)))
            except ValueError as error:
                self.error(400,str(error))
            except (OSError, TimeoutError):
                self.error(500,"Windows could not save or remove the local Gemini credential.")
            return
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
    if len(sys.argv) in (3, 4) and sys.argv[1] == "--verify-update-transport":
        # Release verification exercises the packaged transport without launching Setup.
        with Path(sys.argv[2]).open("x",encoding="utf-8") as report:
            try:
                baseline = sys.argv[3] if len(sys.argv) == 4 else "0.0.0"
                update = latest_update(current_version=baseline)
                if update is None:
                    json.dump({"installed":VERSION,"detected":None,"verified_download":False},report)
                    return
                tag,url,digest = update
                with tempfile.TemporaryDirectory(prefix="querypilot-update-probe-") as directory:
                    download_installer(url,Path(directory)/INSTALLER,digest)
                json.dump({"installed":VERSION,"detected":tag,"verified_download":True},report)
            except Exception as error:
                json.dump({"installed":VERSION,"error":str(error)},report)
        return
    if "--verify-bundle" in sys.argv:
        from app import STATIC
        for asset in ("index.html", "ui.js", "styles.css", "period.mjs", "agent_history.mjs"):
            if not (STATIC / asset).read_bytes():
                raise RuntimeError(f"Missing bundled asset: {asset}")
        return
    import webview
    data = Path(os.environ["LOCALAPPDATA"]) / "QueryPilot"
    data.mkdir(parents=True, exist_ok=True)
    configure_windows_storage(data)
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
