import json
import unittest

from archive import compressed, digest, document, tar, untar
from image import REF, MANIFEST, assemble, audit, descriptor
from payload import check_local_dependencies

META = {"version": "1.2.3", "revision": "a" * 40, "extensionApiVersion": 1}
PATH = "packages/sample-1.2.3.tgz"
MEMBERS = {"package/index.js": b"export const value = 1;\n"}
PACKAGES = {PATH: MEMBERS}
GOOD = {PATH: compressed(tar(MEMBERS)), "sdk.json": document(META)}


class PublicationBoundary(unittest.TestCase):
    def test_valid(self):
        audit(assemble(META, [GOOD]), META, GOOD, PACKAGES)

    def test_deleted_file_in_lower_layer(self):
        layers = [{"scratch.env": b"synthetic"}, {".wh.scratch.env": b"", **GOOD}]
        with self.assertRaisesRegex(ValueError, "unlisted file: scratch.env"):
            audit(assemble(META, layers), META, GOOD, PACKAGES)

    def test_files_inside_npm_archive(self):
        for name in ("package/private.env", "package/nested.tgz", "package/index.js.map"):
            members = {**MEMBERS, name: compressed(tar({"sample": b"synthetic"}))}
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "unlisted file"):
                audit(assemble(META, [{**GOOD, PATH: compressed(tar(members))}]), META, GOOD, PACKAGES)

    def test_inline_map_even_on_approved_path(self):
        members = {"package/index.js": b"//# sourceMappingURL=data:application/json;base64,e30="}
        with self.assertRaisesRegex(ValueError, "embedded data or source map"):
            audit(assemble(META, [{**GOOD, PATH: compressed(tar(members))}]), META, GOOD, PACKAGES)
        for value in (b'{"sourcesContent":["synthetic"]}', br'{"sources\u0043ontent":["synthetic"]}'):
            with self.assertRaisesRegex(ValueError, "source map"):
                audit(assemble(META, [{**GOOD, "sdk.json": value}]), META, GOOD, PACKAGES)

    def test_manifest_and_unreferenced_blob(self):
        layout = untar(assemble(META, [GOOD]))
        extra = b"synthetic"
        layout["blobs/" + digest(extra).replace(":", "/")] = extra
        with self.assertRaisesRegex(ValueError, "unreferenced"):
            audit(tar(layout), META, GOOD, PACKAGES)
        root = json.loads(layout["index.json"])["manifests"][0]
        manifest = json.loads(layout["blobs/" + root["digest"].replace(":", "/")])
        contaminated = document({**manifest, "annotations": {"sample": "synthetic"}})
        changed = {**descriptor(MANIFEST, contaminated), "annotations": REF}
        layout["blobs/" + changed["digest"].replace(":", "/")] = contaminated
        layout["index.json"] = document({"schemaVersion": 2, "manifests": [changed]})
        with self.assertRaisesRegex(ValueError, "unexpected image manifest"):
            audit(tar(layout), META, GOOD, PACKAGES)

    def test_consumer_rejects_incompatible_or_missing_local_packages(self):
        for name, version in [("core-server", "1.2.2"), ("sample", "1.2.3")]:
            manifest = {"name": "consumer", "dependencies": {"@project-management/" + name: version}}
            with self.assertRaisesRegex(ValueError, "incompatible local dependency"):
                check_local_dependencies(manifest, "1.2.3")

    def test_identity_and_compatibility(self):
        for key, value in [("revision", "b" * 40), ("version", "2.0.0"), ("extensionApiVersion", 2)]:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "unexpected image config"):
                audit(assemble({**META, key: value}, [GOOD]), META, GOOD, PACKAGES)


class PackageExports(unittest.TestCase):
    def test_every_exported_module_is_published(self):
        import re
        from pathlib import Path
        root = Path(__file__).resolve().parent.parent
        files = json.loads((root / "sdk/files.json").read_text())
        for name in ("core-server", "domain", "extension-api"):
            exports = json.loads((root / "packages" / name / "package.json").read_text()).get("exports", {})
            for key, target in exports.items():
                found = re.fullmatch(r"\./dist/(.+)\.js", target["default"] if isinstance(target, dict) else target)
                if found and name in files:
                    with self.subTest(package=name, export=key):
                        self.assertIn(found.group(1), files[name])
