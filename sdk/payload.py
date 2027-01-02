"""Assemble the local-install packages and the ordinary Web/server entry points."""
import base64
import hashlib
import json
import re
import subprocess

from archive import compressed, document, require, tar

PACKAGES = ("domain", "extension-api", "core-server", "core-web")


def check_local_dependencies(manifest, version):
    for name, wanted in manifest.get("dependencies", {}).items():
        if name.startswith("@project-management/"):
            require(name.removeprefix("@project-management/") in PACKAGES and wanted == version,
                    "incompatible local dependency in " + manifest["name"])


def package_contents(root, name, manifest, files, license_text):
    directory = root / "packages" / name
    contents = {"LICENSE": license_text}
    if name == "core-web":
        # Preserve the relative resolution of the Web's public JSON examples inside its archive.
        for path in files[name]:
            contents["packages/core-web/" + path] = (directory / path).read_bytes()
        for path in files["examples"]:
            contents[path] = (root / path).read_bytes()
        manifest["exports"] = {key: "./packages/core-web/" + path.removeprefix("./")
                               for key, path in manifest["exports"].items()}
    else:
        for stem in files[name]:
            for suffix in (".js", ".d.ts"):
                path = "dist/" + stem + suffix
                contents[path] = (directory / path).read_bytes()
        if name == "core-server":
            for path in files["migrations"] + files["serverResources"]:
                contents[path] = (directory / path).read_bytes()
            for entry in manifest["exports"].values():
                entry["types"] = entry["default"].removesuffix(".js") + ".d.ts"
        if name == "extension-api":
            contents["README.md"] = (directory / "README.md").read_bytes()
    public = {key: manifest[key] for key in ("name", "version", "license", "private", "type", "exports", "dependencies")
              if key in manifest}
    contents["package.json"] = document(public)
    return public, {"package/" + path: data for path, data in contents.items()}


def public_inputs(root, revision):
    files = json.loads((root / "sdk/files.json").read_bytes())
    workspace = json.loads((root / "package.json").read_bytes())
    version = workspace["version"]
    require(re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", version), "invalid core version")
    api = subprocess.check_output(["node", "--input-type=module", "-e",
                                   "import {EXTENSION_API_VERSION as v} from '@project-management/extension-api';"
                                   "console.log(JSON.stringify(v))"], cwd=root, text=True)
    require(json.loads(api) == 1, "unsupported extension API")
    meta = {"version": version, "revision": revision, "extensionApiVersion": 1}
    layer = {path: (root / path).read_bytes() for path in files["starter"]}
    layer["sdk.json"] = document(meta)
    packages = {}
    dependencies = {}
    development = {}
    for app in ("web", "server"):
        manifest = json.loads((root / f"apps/{app}/package.json").read_bytes())
        require(manifest["version"] == version, "app version mismatch")
        check_local_dependencies(manifest, version)
        dependencies.update(manifest["dependencies"])
        development.update(manifest.get("devDependencies", {}))
    for name in ("typescript", "@types/node"):
        development[name] = workspace["devDependencies"][name]
    lock = json.loads((root / "package-lock.json").read_bytes())
    locked = {}
    for path, entry in lock["packages"].items():
        if path.startswith("node_modules/") and not entry.get("link"):
            require(entry["resolved"].startswith("https://registry.npmjs.org/")
                    and entry["integrity"].startswith("sha512-"), "non-public locked dependency")
            locked[path] = entry
    for name in PACKAGES:
        directory = root / "packages" / name
        manifest = json.loads((directory / "package.json").read_bytes())
        require(manifest["name"] == "@project-management/" + name and manifest["version"] == version,
                "SDK package name or version mismatch")
        check_local_dependencies(manifest, version)
        public, members = package_contents(root, name, manifest, files, layer["LICENSE"])
        archive_name = f"packages/{name}-{version}.tgz"
        packages[archive_name] = members
        blob = compressed(tar(members))
        layer[archive_name] = blob
        ref = "file:" + archive_name
        dependencies[public["name"]] = ref
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(blob).digest()).decode()
        locked["node_modules/" + public["name"]] = {
            "version": version, "resolved": ref, "integrity": integrity, "license": public["license"],
            "dependencies": public.get("dependencies", {}),
        }
    consumer = {"name": "core-sdk-consumer", "version": version, "private": True, "type": "module",
                "engines": workspace["engines"], "packageManager": workspace["packageManager"],
                "license": "MIT", "dependencies": dependencies, "devDependencies": development,
                "scripts": {"build": "tsc -p apps/server && vite build apps/web",
                            "start": "node apps/server/dist/main.js"}}
    layer["package.json"] = document(consumer)
    locked[""] = {key: consumer[key] for key in ("name", "version", "license", "engines", "dependencies", "devDependencies")}
    layer["package-lock.json"] = document({"name": consumer["name"], "version": version,
                                          "lockfileVersion": 3, "requires": True, "packages": locked})
    web_config = json.loads((root / "tsconfig.json").read_bytes())
    layer["tsconfig.json"] = document({**web_config, "include": ["apps/web/src"]})
    config = json.loads((root / "tsconfig.node.json").read_bytes())["compilerOptions"]
    layer["apps/server/tsconfig.json"] = document({"compilerOptions": {**config, "rootDir": "src", "outDir": "dist"},
                                                   "include": ["src"]})
    return meta, layer, packages
