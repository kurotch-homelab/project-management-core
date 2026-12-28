"""Post-publication comparison for 0.3.0. Reads local evidence and anonymous GHCR only.

Arguments: checked-core-sdk ZIP, GitHub ZIP digest, reported tar SHA-256,
reported manifest digest. Standard output ends with a proposed SDK lock.
Only the public package is inspected.
"""
import base64
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import zipfile

SCRIPTS = Path(__file__).resolve().parent
ROOT = Path.cwd()
REVISION = "743151e18f7100aadf29fdd139236306bb21126b"
VERSION = "0.3.0"
REPO = "ghcr.io/kurotch-homelab/project-management-core-sdk"
NAMES = ("core-server", "core-web", "domain", "extension-api")


def check(ok, context):
    if not ok:
        raise ValueError(context)


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def files(data):
    out = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
        for entry in tar:
            check(entry.isfile() and entry.name not in out, "unexpected tar member")
            out[entry.name] = tar.extractfile(entry).read()
    return out


def main():
    zip_path, zip_digest, tar_sha, manifest_digest = sys.argv[1:]
    for value in (zip_digest, manifest_digest):
        check(re.fullmatch(r"sha256:[a-f0-9]{64}", value), "digest format")
    check(re.fullmatch(r"[a-f0-9]{64}", tar_sha), "tar hash format")
    archive = ROOT / "release.tar"
    data = archive.read_bytes()
    check(digest(data) == "sha256:" + tar_sha, "preflight archive changed")
    transfer = Path(zip_path).read_bytes()
    check(digest(transfer) == zip_digest, "Actions artifact digest")
    with zipfile.ZipFile(io.BytesIO(transfer)) as bundle:
        member, = bundle.infolist()
        check(member.filename == "core-sdk.tar" and member.file_size == len(data),
              "Actions artifact layout")
        check(bundle.read(member) == data, "Actions and preflight differ")

    layout = files(data)

    def blob(desc):
        content = layout["blobs/" + desc["digest"].replace(":", "/")]
        check(digest(content) == desc["digest"] and len(content) == desc["size"], "OCI blob")
        return content

    ref, = json.loads(layout["index.json"])["manifests"]
    check(ref["digest"] == manifest_digest, "preflight manifest")
    manifest = json.loads(blob(ref))
    cfg = json.loads(blob(manifest["config"]))
    layer, = manifest["layers"]
    raw = gzip.decompress(blob(layer))
    check(cfg["rootfs"] == {"type": "layers", "diff_ids": [digest(raw)]}, "layer identity")
    check((cfg["os"], cfg["architecture"]) == ("linux", "amd64"), "platform")
    labels = cfg["config"]["Labels"]
    check(labels["org.opencontainers.image.source"] ==
          "https://github.com/kurotch-homelab/project-management-core" and
          labels["org.opencontainers.image.version"] == VERSION and
          labels["org.opencontainers.image.revision"] == REVISION and
          labels["io.project-management.extension-api.version"] == "1", "SDK labels")
    entries = files(raw)
    check(json.loads(entries["sdk.json"]) == {
        "version": VERSION, "revision": REVISION, "extensionApiVersion": 1}, "SDK identity")
    pins = json.loads(entries["package-lock.json"])["packages"]
    paths = {name: f"packages/{name}-{VERSION}.tgz" for name in NAMES}
    check({n for n in entries if n.startswith("packages/")} == set(paths.values()), "package set")
    integrity = {}
    for name, path in paths.items():
        value = "sha512-" + base64.b64encode(hashlib.sha512(entries[path]).digest()).decode("ascii")
        entry = pins["node_modules/@project-management/" + name]
        check((entry["version"], entry["resolved"], entry["integrity"]) ==
              (VERSION, "file:" + path, value), "package lock")
        integrity[name] = value

    # Use an isolated interpreter so environment flags cannot disable assertions.
    subprocess.run([sys.executable, "-I", str(SCRIPTS / "compare_registry.py"),
                    str(archive), VERSION, REVISION, manifest_digest], check=True)
    check(archive.read_bytes() == data, "archive changed during comparison")
    print("Actions and inspected tar match. Verified package metadata.")
    print(json.dumps({
        "sdkRepository": REPO, "sdkDigest": manifest_digest,
        "coreCommit": REVISION, "coreVersion": VERSION, "extensionApi": 1,
        "platform": "linux/amd64", "config": manifest["config"]["digest"],
        "layers": [{"digest": layer["digest"], "diffId": digest(raw)}],
        "packages": integrity, "extensions": [],
    }, indent=2))


if __name__ == "__main__":
    main()
