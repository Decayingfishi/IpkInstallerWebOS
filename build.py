#!/usr/bin/env python3
"""Build the Ipk Installer webOS .ipk using only the Python standard library."""
import gzip
import io
import json
import os
import tarfile
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.join(ROOT, "app")
ID = "org.homebrew.ipkinstaller"


def tar_gz(entries):
    """entries: list of (arcname, kind, data, mtime). Returns gzip bytes."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name, kind, data, mtime in entries:
            info = tarfile.TarInfo(name)
            info.mtime = mtime
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            if kind == "dir":
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                info.size = 0
                tar.addfile(info)
            else:
                info.type = tarfile.REGTYPE
                info.mode = 0o644
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    return gzip.compress(raw.getvalue(), mtime=0)


def build():
    with open(os.path.join(APP_DIR, "appinfo.json"), "r", encoding="utf-8") as f:
        appinfo = json.load(f)
    app_id = appinfo["id"]
    version = appinfo["version"]
    if app_id != ID:
        raise SystemExit("unexpected app id in appinfo.json: %r" % app_id)

    mtime = int(os.environ.get("SOURCE_DATE_EPOCH", "0")) or int(time.time())
    app_root = "usr/palm/applications/" + app_id
    entries = []
    seen_dirs = set()

    def add_dir(path):
        if path in seen_dirs:
            return
        seen_dirs.add(path)
        entries.append((path + "/", "dir", None, mtime))

    add_dir("usr")
    add_dir("usr/palm")
    add_dir("usr/palm/applications")
    add_dir("usr/palm/packages")
    add_dir("usr/palm/packages/" + app_id)
    info_json = json.dumps({"id": app_id, "version": version, "app": app_id}, indent=2) + "\n"
    entries.append(("usr/palm/packages/%s/packageinfo.json" % app_id, "file", info_json.encode(), mtime))

    installed_size = 0
    for base, dirs, files in os.walk(APP_DIR):
        dirs.sort()
        files.sort()
        rel_dir = os.path.relpath(base, APP_DIR)
        arc_dir = app_root if rel_dir == "." else app_root + "/" + rel_dir.replace(os.sep, "/")
        add_dir(arc_dir)
        for name in files:
            src = os.path.join(base, name)
            with open(src, "rb") as f:
                data = f.read()
            installed_size += len(data)
            entries.append((arc_dir + "/" + name, "file", data, mtime))

    control = (
        "Package: %s\n"
        "Version: %s\n"
        "Section: misc\n"
        "Priority: optional\n"
        "Architecture: all\n"
        "Installed-Size: %d\n"
        "Maintainer: N/A <nobody@example.com>\n"
        "Description: Local upload server that installs webOS IPKs automatically.\n"
        "webOS-Package-Format-Version: 2\n"
        "webOS-Packager-Version: x.y.x\n"
    ) % (app_id, version, installed_size)

    control_entries = [("control", "file", control.encode(), mtime)]
    control_tar = tar_gz(control_entries)
    data_tar = tar_gz(entries)
    debian_binary = b"2.0\n"

    def ar_member(name, data):
        header = "%-16s%-12d%-6d%-6d%-8o%-10d`\n" % (name, int(mtime), 0, 0, 0o100644, len(data))
        out = header.encode("ascii") + data
        if len(data) % 2:
            out += b"\n"
        return out

    out_path = os.path.join(ROOT, "dist", "%s_%s_all.ipk" % (app_id, version))
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(b"!<arch>\n")
        f.write(ar_member("debian-binary", debian_binary))
        f.write(ar_member("control.tar.gz", control_tar))
        f.write(ar_member("data.tar.gz", data_tar))
    print(out_path)
    return out_path


if __name__ == "__main__":
    build()
