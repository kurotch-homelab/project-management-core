"""Build or audit the SDK OCI archive without a container daemon."""
import argparse
import json
import re
import subprocess
from pathlib import Path

from archive import compressed, digest, document, require, tar, unpack_compressed_tar, untar
from payload import public_inputs

OCI = "application/vnd.oci.image."
MANIFEST = OCI + "manifest.v1+json"
CONFIG = OCI + "config.v1+json"
LAYER = OCI + "layer.v1.tar+gzip"
REF = {"org.opencontainers.image.ref.name": "core-sdk"}
LAYOUT = document({"imageLayoutVersion": "1.0.0"})
SOURCE = "https://github.com/kurotch-homelab/project-management-core"


def config(meta, diff_ids):
    labels = {"org.opencontainers.image.source": SOURCE, "org.opencontainers.image.licenses": "MIT",
              "org.opencontainers.image.version": meta["version"], "org.opencontainers.image.revision": meta["revision"],
              "io.project-management.extension-api.version": str(meta["extensionApiVersion"])}
    return {"architecture": "amd64", "os": "linux", "config": {"Labels": labels},
            "rootfs": {"type": "layers", "diff_ids": diff_ids}}


def descriptor(kind, blob):
    return {"mediaType": kind, "digest": digest(blob), "size": len(blob)}


def assemble(meta, layers):
    layout = {"oci-layout": LAYOUT}

    def store(kind, data):
        desc = descriptor(kind, data)
        layout["blobs/" + desc["digest"].replace(":", "/")] = data
        return desc

    raw_layers = [tar(layer) for layer in layers]
    layers = [store(LAYER, compressed(raw)) for raw in raw_layers]
    manifest = {"schemaVersion": 2, "mediaType": MANIFEST, "layers": layers,
                "config": store(CONFIG, document(config(meta, [digest(raw) for raw in raw_layers])))}
    image = {**store(MANIFEST, document(manifest)), "annotations": REF}
    layout["index.json"] = document({"schemaVersion": 2, "manifests": [image]})
    return tar(layout)


def review_text(path, data):
    text = data.decode("utf-8")
    require(not re.search(r"sourceMappingURL|sourceURL\s*=|sourcesContent|data:[^,\s]*;base64,", text, re.I)
            and "\x00" not in text, f"embedded data or source map in {path}")
    if path.endswith(".json"):
        # Decode escapes in JSON keys and values before accepting the document.
        normalized = json.dumps(json.loads(text), ensure_ascii=False)
        require(not re.search(r'sourceMappingURL|sourcesContent|"mappings"\s*:', normalized, re.I),
                f"embedded source map in {path}")


def review_member(path, data, expected):
    require(path in expected, f"unlisted file: {path}")
    review_text(path, data)
    require(data == expected[path], f"unexpected contents: {path}")


def audit(archive, meta, expected, packages):
    layout = untar(archive)
    consumed = {"index.json", "oci-layout"}
    require(layout["oci-layout"] == LAYOUT, "invalid OCI layout")

    def load(desc, kind, annotations=None):
        require(re.fullmatch(r"sha256:[0-9a-f]{64}", desc["digest"]), "invalid descriptor digest")
        path = "blobs/" + desc["digest"].replace(":", "/")
        consumed.add(path)
        data = layout[path]
        exact = descriptor(kind, data)
        if annotations is not None:
            exact["annotations"] = annotations
        require(desc == exact, "unexpected descriptor metadata or digest")
        return data

    index = json.loads(layout["index.json"])
    root, = index["manifests"]
    require(layout["index.json"] == document({"schemaVersion": 2, "manifests": [root]}), "invalid OCI index")
    manifest_data = load(root, MANIFEST, REF)
    manifest = json.loads(manifest_data)
    layers = manifest["layers"]
    require(manifest_data == document({"schemaVersion": 2, "mediaType": MANIFEST, "config": manifest["config"],
                                       "layers": layers}), "unexpected image manifest")
    config_data = load(manifest["config"], CONFIG)
    diff_ids = []
    checked_files = {}
    for layer in layers:
        files = unpack_compressed_tar(load(layer, LAYER))
        diff_ids.append(digest(tar(files)))
        for path, data in files.items():
            require(path not in checked_files, f"overwritten file: {path}")
            checked_files[path] = data
            if path in packages:
                members = unpack_compressed_tar(data)
                for name, contents in members.items():
                    review_member(name, contents, packages[path])
                require(members.keys() == packages[path].keys() and data == expected[path], "package inventory mismatch")
            else:
                review_member(path, data, expected)
    require(config_data == document(config(meta, diff_ids)), "unexpected image config")
    require(checked_files.keys() == expected.keys() and len(layers) == 1, "incomplete SDK or unexpected layers")
    require(consumed == layout.keys(), "unreferenced image blobs")
    return checked_files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("build", "verify", "extract"))
    parser.add_argument("archive", type=Path)
    parser.add_argument("--destination", type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    subprocess.run(["git", "diff", "--quiet", revision], cwd=root, check=True)
    meta, expected, packages = public_inputs(root, revision)
    data = assemble(meta, [expected]) if args.action == "build" else args.archive.read_bytes()
    files = audit(data, meta, expected, packages)
    if args.action == "build":
        args.archive.write_bytes(data)
    if args.action == "extract":
        dest = args.destination
        require(dest is not None and dest.is_dir() and not any(dest.iterdir()), "empty destination required")
        for name, contents in files.items():
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(contents)
    print(meta["version"], revision, "extension API", meta["extensionApiVersion"], digest(data))


if __name__ == "__main__":
    main()
