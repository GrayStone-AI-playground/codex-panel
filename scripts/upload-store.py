"""Panel-owned image store. Run through command/exec; no model or service needed."""
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import sys
import time

CAP = 5 * 1024**3
RESERVE = 5 * 1024**3
MAX_BATCH = 500 * 1024**2
TTL = 30 * 86400
ABANDONED = 3600
TYPES = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}
ROOT = Path.home() / ".local/share/codex-panel/uploads-v1"


def emit(value):
    print(json.dumps(value), flush=True)


def save(folder, record):
    temporary = folder / "manifest.tmp"
    with open(temporary, "w", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW, 0o600)) as stream:
        json.dump(record, stream)
    temporary.replace(folder / "manifest.json")


def records():
    result = []
    for folder in ROOT.iterdir():
        if folder.name == ".lock":
            continue
        if not re.fullmatch(r"[a-f0-9]{32}", folder.name) or folder.is_symlink() or not folder.is_dir():
            raise ValueError("Unexpected file in Panel upload store; cleanup stopped")
        manifest = folder / "manifest.json"
        if manifest.is_symlink():
            raise ValueError("Unsafe upload manifest")
        record = json.loads(manifest.read_text())
        if record["id"] != folder.name:
            raise ValueError("Invalid upload manifest")
        result.append(record)
    return result


def file_path(record, index):
    image = record["files"][index]
    return ROOT / record["id"] / (str(index) + TYPES[image["type"]])


def remove(record):
    folder = ROOT / record["id"]
    # Never recursively remove a path: only unlink our exact generated filenames.
    for index in range(len(record["files"])):
        file_path(record, index).unlink(missing_ok=True)
    (folder / "manifest.tmp").unlink(missing_ok=True)
    (folder / "manifest.json").unlink()
    folder.rmdir()


def cleanup(items, incoming=0):
    now = time.time()
    for record in list(items):
        age = now - record["touched"]
        expired = (record["state"] == "retained" and now - record["created"] >= TTL
                   or record["state"] in ("uploading", "ready") and age >= ABANDONED)
        if expired:
            remove(record)
            items.remove(record)
    used = sum(record["size"] for record in items)
    for record in sorted(items, key=lambda r: r["created"]):
        if used + incoming <= CAP:
            break
        if record["state"] != "retained":
            continue
        remove(record)
        items.remove(record)
        used -= record["size"]
    if used + incoming > CAP:
        raise ValueError("Upload storage is full; pending or active images are protected")
    # Reservations include the bytes not yet written by concurrent uploads.
    outstanding = sum(max(0, r["size"] - r.get("written", 0)) for r in items)
    if incoming and shutil.disk_usage(ROOT).free - outstanding - incoming < RESERVE:
        raise ValueError("Not enough disk space: uploads must leave 5 GB free")
    return used


def status(items):
    disk = shutil.disk_usage(ROOT)
    return {"directory": str(ROOT), "used": sum(r["size"] for r in items), "cap": CAP,
            "total": disk.total, "free": disk.free, "diskUsed": disk.used,
            "reserve": RESERVE, "expiryDays": 30,
            "protected": sum(r["size"] for r in items if r["state"] != "retained"),
            "pins": [{"id": r["id"], "threadId": r["threadId"], "confirmed": r.get("confirmed", False),
                      "turnId": r.get("turnId")}
                     for r in items if r["state"] == "pinned"]}


def is_image(data, mime):
    return {"image/png": data.startswith(b"\x89PNG\r\n\x1a\n"),
            "image/jpeg": data.startswith(b"\xff\xd8\xff"),
            "image/gif": data.startswith((b"GIF87a", b"GIF89a")),
            "image/webp": data.startswith(b"RIFF") and data[8:12] == b"WEBP"}.get(mime, False)


def run(action, args):
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    if ROOT.resolve() != ROOT.absolute():
        raise ValueError("Panel upload directory must not contain symlinks")
    os.chmod(ROOT, 0o700)
    with open(ROOT / ".lock", "a", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW, 0o600)) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        items = records()
        if action == "upload":
            files = args["files"]
            if not 1 <= len(files) <= 20:
                raise ValueError("Attach up to 20 images per prompt")
            for image in files:
                if image["type"] not in TYPES or type(image["size"]) is not int or image["size"] <= 0:
                    raise ValueError("Invalid image upload")
            size = sum(image["size"] for image in files)
            if size > MAX_BATCH:
                raise ValueError("Images must total 500 MB or less")
            cleanup(items, size)
            upload_id = args["id"]
            if not re.fullmatch(r"[a-f0-9]{32}", upload_id):
                raise ValueError("Invalid upload ID")
            folder = ROOT / upload_id
            folder.mkdir(mode=0o700)
            record = {"id": upload_id, "files": files, "size": size, "written": 0,
                      "created": time.time(), "touched": time.time(), "state": "uploading"}
            save(folder, record)
            fcntl.flock(lock, fcntl.LOCK_UN)
            emit({"ready": True})
            try:
                for index, image in enumerate(files):
                    remaining = image["size"]
                    with open(file_path(record, index), "xb") as output:
                        while remaining:
                            data = sys.stdin.buffer.read(min(1024 * 1024, remaining))
                            if not data:
                                raise ValueError("Upload interrupted; original was not saved")
                            if remaining == image["size"] and not is_image(data, image["type"]):
                                raise ValueError("Unsupported or invalid image file")
                            fcntl.flock(lock, fcntl.LOCK_EX)
                            try:
                                if shutil.disk_usage(ROOT).free - len(data) < RESERVE:
                                    raise ValueError("Disk space became low during upload")
                                output.write(data)
                                output.flush()
                                record["written"] += len(data)
                                record["touched"] = time.time()
                                save(folder, record)
                            finally:
                                fcntl.flock(lock, fcntl.LOCK_UN)
                            remaining -= len(data)
                        os.fsync(output.fileno())
                if sys.stdin.buffer.read(1):
                    raise ValueError("Upload exceeded declared size")
                fcntl.flock(lock, fcntl.LOCK_EX)
                record["state"] = "ready"
                record["touched"] = time.time()
                save(folder, record)
                emit({"id": upload_id, "images": [{"type": "localImage", "path": str(file_path(record, i))}
                                                 for i in range(len(files))]})
            except Exception:
                fcntl.flock(lock, fcntl.LOCK_EX)
                remove(record)
                raise
            return
        if action == "status":
            cleanup(items)
            emit(status(items))
            return
        record = next((r for r in items if r["id"] == args["id"]), None)
        if record is None:
            raise ValueError("Original expired or was removed to make room for newer uploads")
        folder = ROOT / record["id"]
        if action == "pin":
            if record["state"] not in ("ready", "retained", "pinned"):
                raise ValueError("Upload is not complete")
            paths = [str(file_path(record, i)) for i in range(len(record["files"]))]
            if args["paths"] != paths:
                raise ValueError("Image attachments do not match this upload")
            if record.get("threadId", args["threadId"]) != args["threadId"]:
                raise ValueError("Upload belongs to another session")
            record.update(state="pinned", threadId=args["threadId"], confirmed=False)
        elif action == "confirm":
            record["confirmed"] = True
            record["turnId"] = args.get("turnId")
        elif action == "release":
            record["state"] = "retained"
        elif action == "read":
            import base64
            index = args["index"]
            target = file_path(record, index)
            if target.is_symlink():
                raise ValueError("Unsafe image path")
            with open(target, "rb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW)) as source:
                source.seek(args.get("offset", 0))
                data = source.read(min(args.get("length", 0), 1024 * 1024))
            emit({"size": target.stat().st_size, "type": record["files"][index]["type"],
                  "dataBase64": base64.b64encode(data).decode()})
            return
        else:
            raise ValueError("Unknown upload operation")
        record["touched"] = time.time()
        save(folder, record)
        emit({"ok": True})


if __name__ == "__main__":
    try:
        run(sys.argv[1], json.loads(sys.argv[2]))
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
