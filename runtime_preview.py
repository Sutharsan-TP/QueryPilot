"""Disposable, offline runtime preview for reviewed source proposals."""

import base64
import json
import os
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path
from uuid import uuid4

IMAGE = "querypilot-preview:local"
EXTRA_SOURCES = ("runtime_preview.py", "developer_mode.py", "excel_import.py", "followup.py",
                 "investigations.py", "joins.py", "metrics.py", "gemini_settings.py")
MAX_OUTPUT = 2 * 1024 * 1024

HARNESS = """
import base64,json,os,subprocess,sys,time,urllib.request
from pathlib import Path
from urllib.error import URLError

os.environ.update(HOME="/tmp", XDG_CONFIG_HOME="/tmp/config", XDG_CACHE_HOME="/tmp/cache")
origin="http://127.0.0.1:8765"
app=subprocess.Popen([sys.executable,"app.py"],cwd="/preview",stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
try:
    data=None
    for _ in range(32):
        if app.poll() is not None:
            raise RuntimeError("The proposed backend exited before serving its sample data.")
        try:
            with urllib.request.urlopen(origin+"/api/dataset", timeout=.5) as reply:
                data=json.load(reply)
            break
        except (URLError, TimeoutError):
            time.sleep(.2)
    if not data or not data.get("dataset",{}).get("sample"):
        raise RuntimeError("The isolated backend did not return its synthetic retail dataset.")
    args=["chromium","--headless","--no-sandbox","--disable-dev-shm-usage","--disable-gpu",
          "--no-first-run","--no-default-browser-check","--window-size=1280,840",
          "--virtual-time-budget=3500"]
    page=origin+"/#analytics"
    dom=subprocess.run(args+["--user-data-dir=/tmp/dom-profile","--dump-dom",page],
                       stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=12,check=True).stdout
    if b'data-service="analytics"' not in dom or b'id="analytics-form"' not in dom:
        raise RuntimeError("The proposed JavaScript did not mount the Analytics screen.")
    image=Path("/tmp/preview.png")
    subprocess.run(args+["--user-data-dir=/tmp/image-profile","--screenshot="+str(image),page],
                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=12,check=True)
    if image.stat().st_size>1024*1024:
        raise RuntimeError("The preview screenshot exceeded the supported size.")
    print(json.dumps({"image":base64.b64encode(image.read_bytes()).decode("ascii")}))
except RuntimeError as err:
    print(json.dumps({"error":str(err)}))
except Exception:
    print(json.dumps({"error":"The proposed runtime failed to start or render within the preview limits."}))
finally:
    app.terminate()
    try:
        app.wait(timeout=2)
    except subprocess.TimeoutExpired:
        app.kill()
"""


def docker_command():
    executable = shutil.which("docker")
    if not executable:
        raise ValueError("Runtime preview needs a local Docker engine and the QueryPilot preview image.")
    host = "npipe:////./pipe/docker_engine" if os.name == "nt" else "unix:///var/run/docker.sock"
    return [executable,"--host",host]


def container_args(docker, name, stage):
    return [*docker,"run","--rm","--name",name,"--pull","never","--network","none",
            "--read-only","--cap-drop","ALL","--security-opt","no-new-privileges",
            "--user","65534:65534","--memory","896m","--cpus","1.5","--pids-limit","96",
            "--tmpfs","/tmp:rw,nosuid,nodev,size=160m","--log-driver","none",
            "--mount",f"type=bind,source={stage},target=/preview,readonly",
            "--workdir","/preview","--entrypoint","python",IMAGE,"-I","/preview/preview_harness.py"]


def bounded_run(args, cleanup):
    with subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT) as process:
        output = bytearray()

        def read():
            while len(output) <= MAX_OUTPUT:
                chunk = process.stdout.read1(65536)
                if not chunk:
                    return
                output.extend(chunk)
            process.kill()

        thread = threading.Thread(target=read,daemon=True)
        thread.start()
        try:
            process.wait(timeout=42)
            thread.join(timeout=3)
            if thread.is_alive() or len(output)>MAX_OUTPUT or process.returncode:
                raise ValueError("The isolated runtime did not complete. Check that the local preview image exists.")
            return bytes(output)
        except subprocess.TimeoutExpired as error:
            process.kill()
            raise ValueError("The isolated runtime timed out and was stopped.") from error
        finally:
            if process.poll() is None:
                process.kill()
            if process.returncode != 0:
                try:
                    subprocess.run(cleanup,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=5)
                except (OSError,subprocess.TimeoutExpired):
                    pass


def run_preview(root, changes, files):
    docker = docker_command()
    name = "querypilot-preview-" + uuid4().hex
    with tempfile.TemporaryDirectory(prefix="querypilot-runtime-") as directory:
        stage = Path(directory)
        stage.chmod(0o755)
        for name_in_repo in dict.fromkeys((*files,*EXTRA_SOURCES)):
            source = root/name_in_repo
            if source.resolve()!=source or not source.is_file() or source.stat().st_size>512*1024:
                raise ValueError(f"The runtime needs a regular checked-out source file: {name_in_repo}.")
            dest = stage/name_in_repo
            dest.parent.mkdir(parents=True,exist_ok=True)
            dest.write_bytes(changes[name_in_repo][1] if name_in_repo in changes else source.read_bytes())
            dest.chmod(0o644)
        (stage/"preview_harness.py").write_text(HARNESS,encoding="utf-8")
        try:
            result = json.loads(bounded_run(container_args(docker,name,stage),[*docker,"rm","-f",name]))
            if result.get("error"):
                raise ValueError(str(result["error"])[:300])
            image = base64.b64decode(result["image"],validate=True)
        except (OSError, KeyError, TypeError, json.JSONDecodeError) as error:
            raise ValueError("The isolated runtime did not return a preview image.") from error
        if len(image)>1024*1024 or not image.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("The isolated runtime returned an invalid preview image.")
        return image
