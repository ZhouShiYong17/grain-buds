"""Windows launcher. The UI server runs in the same pythonw process."""
import os, sys, time, threading, webbrowser, ctypes
from pathlib import Path
from app import server, paths

def notify(msg, error=False):
    if sys.stdout is not None:
        print(msg,flush=True)
    else:
        ctypes.windll.user32.MessageBoxW(None,str(msg),"Finance Manager",16 if error else 64)

def client_for(rt):
    import httpx
    return httpx.Client(base_url=f"http://127.0.0.1:{int(rt['port'])}", trust_env=False, timeout=90)

def ready():
    for _ in range(180):
        rt = server.read_runtime()
        if rt and server.healthy(rt["port"]):
            with client_for(rt) as client:
                health=client.get("/api/health").raise_for_status().json()
                if health["database"] and health["worker"]:
                    if not os.getenv("FM_NO_BROWSER"):
                        session=client.get("/api/session").raise_for_status().json()
                        setup="" if session["passkey_registered"] else f"#setup={rt['setup_key']}"
                        webbrowser.open_new_tab(f"http://{paths.APP_HOST}:{int(rt['port'])}/{setup}")
                    return
        time.sleep(.5)
    notify("Startup timed out. Check the application logs or run Repair Finance Manager.",True)

def main(action):
    rt=server.existing_instance()
    if action=="stop":
        if rt:
            with client_for(rt) as client:
                client.post("/api/system/shutdown",headers={"X-FM-Shutdown":rt["shutdown_key"]}).raise_for_status()
            for _ in range(100):
                if not paths.runtime_file().exists(): return
                time.sleep(.2)
            raise RuntimeError("Shutdown is still pending")
        return
    if action=="backup":
        if rt:
            with client_for(rt) as client:
                health=client.get("/api/health").raise_for_status().json()
                response=client.post("/api/backups",headers={"X-FM-Shutdown":rt["shutdown_key"]},json={}) if health["environment"]=="personal" else None
                if response is None or response.status_code==423:
                    raise RuntimeError("Unlock Finance Manager and exit demo mode before backup.")
                result=response.raise_for_status().json()
        else:
            from app import db
            from app.services.backup import create_local_snapshot
            try:
                result=create_local_snapshot(db.init("personal"))
            finally:
                db.shutdown()
        notify("Verified snapshot created · "+result["file_name"])
        return
    if not (paths.FRONTEND_DIST/"index.html").is_file():
        raise RuntimeError("Missing web application")
    if rt:
        return ready()
    import msvcrt
    with (paths.data_root()/"launcher.lock").open("a+b") as lock:
        try:
            msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
        except OSError:
            return ready()
        threading.Thread(target=ready,daemon=True).start()
        return server.main([])

if __name__=="__main__":
    try:
        main(sys.argv[1].lower())
    except Exception as exc:
        notify(f"{type(exc).__name__} · {exc}\nRun Repair Finance Manager if startup fails.", True)
        raise
