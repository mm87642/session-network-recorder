"""Builds the package: dist/extension/ (load it with "Load unpacked") and a zip for the Chrome Web Store."""
import json, os, re, shutil, zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DIST = os.path.join(ROOT, "dist")
RUNTIME = ["manifest.json", "ui.css", "icons", "src", "popup", "viewer", "options", "LICENSE", "PRIVACY.md"]
NETWORK_CODE = re.compile(r"\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|sendBeacon|importScripts|\beval\s*\(")
ONLY_SENDER = os.path.join("src", "reporter.js")   # the optional AI Monitor summary

if __name__ == "__main__":
    version = json.load(open(os.path.join(ROOT, "manifest.json")))["version"]
    dest = os.path.join(DIST, "extension")
    shutil.rmtree(DIST, ignore_errors=True)
    os.makedirs(dest)
    for name in RUNTIME:
        src = os.path.join(ROOT, name)
        if os.path.isdir(src):
            shutil.copytree(src, os.path.join(dest, name), ignore=shutil.ignore_patterns(".DS_Store"))
        else:
            shutil.copy2(src, os.path.join(dest, name))
    # Checked on every build: the one place that can send anything is the AI Monitor summary.
    for base, _dirs, files in os.walk(dest):
        for name in files:
            rel = os.path.relpath(os.path.join(base, name), dest)
            if name.endswith((".js", ".html")) and rel != ONLY_SENDER:
                hit = NETWORK_CODE.search(open(os.path.join(base, name), encoding="utf-8").read())
                assert not hit, f"{rel} has network code ({hit.group(0)}): only {ONLY_SENDER} may send anything"
    archive = os.path.join(DIST, f"session-network-recorder-{version}.zip")
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
        for base, _dirs, files in os.walk(dest):
            for name in sorted(files):
                full = os.path.join(base, name)
                z.write(full, os.path.relpath(full, dest))
    print(f"dist/extension/  ->  {os.path.relpath(archive, ROOT)}  ({os.path.getsize(archive) // 1024} kB)")
