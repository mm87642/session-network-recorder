"""Builds the package: dist/extension/ (load it with "Load unpacked") and a zip for the Chrome Web Store."""
import json, os, re, shutil, zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DIST = os.path.join(ROOT, "dist")
RUNTIME = ["manifest.json", "ui.css", "icons", "src", "popup", "viewer", "options", "LICENSE", "PRIVACY.md"]
NETWORK_CODE = re.compile(r"\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|sendBeacon|importScripts|\beval\s*\(")

if __name__ == "__main__":
    manifest = json.load(open(os.path.join(ROOT, "manifest.json")))
    version = manifest["version"]
    assert "host_permissions" not in manifest and "optional_host_permissions" not in manifest, "no host access"
    dest = os.path.join(DIST, "extension")
    shutil.rmtree(DIST, ignore_errors=True)
    os.makedirs(dest)
    for name in RUNTIME:
        src = os.path.join(ROOT, name)
        if os.path.isdir(src):
            shutil.copytree(src, os.path.join(dest, name), ignore=shutil.ignore_patterns(".DS_Store"))
        else:
            shutil.copy2(src, os.path.join(dest, name))
    # Checked on every build: the extension has no code that can send anything anywhere.
    for base, _dirs, files in os.walk(dest):
        for name in files:
            rel = os.path.relpath(os.path.join(base, name), dest)
            if name.endswith((".js", ".html")):
                hit = NETWORK_CODE.search(open(os.path.join(base, name), encoding="utf-8").read())
                assert not hit, f"{rel} has network code ({hit.group(0)}): the extension must not send anything"
    archive = os.path.join(DIST, f"session-network-recorder-{version}.zip")
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
        for base, _dirs, files in os.walk(dest):
            for name in sorted(files):
                full = os.path.join(base, name)
                z.write(full, os.path.relpath(full, dest))
    print(f"dist/extension/  ->  {os.path.relpath(archive, ROOT)}  ({os.path.getsize(archive) // 1024} kB)")
