"""Builds the two packages.

  dist/public/    the Chrome Web Store build: records and exports locally, no network code,
                  no host access. This is the repository root as it is.
  dist/internal/  the same, plus the optional counts-only summary to AI Monitor (files in
                  internal/ laid over it, and optional host access added to the manifest).

Each folder can be loaded with "Load unpacked"; each also gets a zip next to it.
"""
import json, os, re, shutil, sys, zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DIST = os.path.join(ROOT, "dist")
RUNTIME = ["manifest.json", "ui.css", "icons", "src", "popup", "viewer", "options", "LICENSE", "PRIVACY.md"]
MARK = "  <!-- build:internal-reporting -->\n"
NETWORK_CODE = re.compile(r"\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|sendBeacon|importScripts|\beval\s*\(")


def copy_runtime(dest):
    shutil.rmtree(dest, ignore_errors=True)
    os.makedirs(dest)
    for name in RUNTIME:
        src = os.path.join(ROOT, name)
        if os.path.isdir(src):
            shutil.copytree(src, os.path.join(dest, name), ignore=shutil.ignore_patterns(".DS_Store"))
        else:
            shutil.copy2(src, os.path.join(dest, name))


def edit(path, fn):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    with open(path, "w", encoding="utf-8") as f:
        f.write(fn(text))


def zip_dir(folder, out):
    if os.path.exists(out):
        os.remove(out)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for base, _dirs, files in os.walk(folder):
            for name in sorted(files):
                full = os.path.join(base, name)
                z.write(full, os.path.relpath(full, folder))
    return out


def build_public(version):
    dest = os.path.join(DIST, "public")
    copy_runtime(dest)
    page = os.path.join(dest, "options", "options.html")
    assert MARK in open(page, encoding="utf-8").read()
    edit(page, lambda t: t.replace(MARK, ""))
    # The promise of the public build, checked on every build: nothing in it can call out.
    manifest = json.load(open(os.path.join(dest, "manifest.json")))
    assert "host_permissions" not in manifest and "optional_host_permissions" not in manifest, "public build asks for host access"
    for base, _dirs, files in os.walk(dest):
        for name in files:
            if name.endswith((".js", ".html")):
                text = open(os.path.join(base, name), encoding="utf-8").read()
                hit = NETWORK_CODE.search(text)
                assert not hit, f"public build has network code in {name}: {hit.group(0)}"
                assert "reporter.js" not in text or name == "report-hook.js", f"{name} refers to the reporter"
    assert not os.path.exists(os.path.join(dest, "src", "reporter.js"))
    return dest, zip_dir(dest, os.path.join(DIST, f"session-network-recorder-{version}.zip"))


def build_internal(version):
    dest = os.path.join(DIST, "internal")
    copy_runtime(dest)
    inner = os.path.join(ROOT, "internal")
    for rel in ("src/report-hook.js", "src/reporter.js", "options/reporting.js", "PRIVACY.md"):
        shutil.copy2(os.path.join(inner, rel), os.path.join(dest, rel))
    fragment = open(os.path.join(inner, "options", "reporting.html"), encoding="utf-8").read()
    edit(os.path.join(dest, "options", "options.html"), lambda t: t.replace(MARK, fragment))

    def manifest(text):
        m = json.loads(text)
        m["name"] += " (internal)"
        m["description"] = m["description"] + " Internal build: can report a counts-only summary to AI Monitor."
        m["optional_host_permissions"] = ["https://*/*"]
        return json.dumps(m, indent=2) + "\n"
    edit(os.path.join(dest, "manifest.json"), manifest)
    return dest, zip_dir(dest, os.path.join(DIST, f"session-network-recorder-internal-{version}.zip"))


if __name__ == "__main__":
    version = json.load(open(os.path.join(ROOT, "manifest.json")))["version"]
    os.makedirs(DIST, exist_ok=True)
    for folder, archive in (build_public(version), build_internal(version)):
        print(f"{os.path.relpath(folder, ROOT)}/  ->  {os.path.relpath(archive, ROOT)}  ({os.path.getsize(archive) // 1024} kB)")
