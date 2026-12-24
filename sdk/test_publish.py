import io
import os
import subprocess
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from archive import digest, tar, untar
from image import assemble
from publish import IMAGE, checked_layout, needs_copy


class Transfer(unittest.TestCase):
    def test_copy_preserves_checked_manifest_and_all_blobs(self):
        meta = {"version": "1.2.3", "revision": "a" * 40, "extensionApiVersion": 1}
        data = assemble(meta, [{"sample": b"synthetic"}])
        with TemporaryDirectory() as tmp:
            archive, layout, copied = (Path(tmp) / name for name in ("image.tar", "layout", "copied"))
            archive.write_bytes(data)
            source = checked_layout(archive, layout, digest(data).removeprefix("sha256:"))
            for name, contents in untar(data).items():
                self.assertEqual((layout / name).read_bytes(), contents)
                self.assertEqual((layout / name).stat().st_uid, os.getuid())
            destination = f"oci:{copied}:core-sdk"
            subprocess.run(["skopeo", "copy", "--preserve-digests", source, destination], check=True)
            for blob in (layout / "blobs/sha256").iterdir():
                self.assertEqual(blob.read_bytes(), (copied / "blobs/sha256" / blob.name).read_bytes())
            manifests = [subprocess.check_output(["skopeo", "inspect", "--raw", ref]) for ref in (source, destination)]
            self.assertEqual(*manifests)
            self.assertEqual(archive.read_bytes(), data)

    def test_requires_checked_regular_files_and_fresh_destination(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "image.tar"
            layout = root / "layout"
            data = tar({"oci-layout": b"{}", "index.json": b"{}"})
            archive.write_bytes(data)
            with self.assertRaisesRegex(ValueError, "checksum"):
                checked_layout(archive, layout, "0" * 64)
            self.assertFalse(layout.exists())
            layout.mkdir()
            with self.assertRaises(FileExistsError):
                checked_layout(archive, layout, digest(data)[7:])
            layout.rmdir()
            for name in ("../outside", "/outside", "unexpected"):
                data = tar({"index.json": b"{}", "oci-layout": b"{}", name: b"synthetic"})
                archive.write_bytes(data)
                with self.subTest(name=name), self.assertRaises(ValueError):
                    checked_layout(archive, layout, digest(data)[7:])
                self.assertFalse(layout.exists())
            stream = io.BytesIO()
            with tarfile.open(mode="w", fileobj=stream) as out:
                link = tarfile.TarInfo("oci-layout")
                link.type = tarfile.SYMTYPE
                link.linkname = "sample"
                out.addfile(link)
            archive.write_bytes(stream.getvalue())
            with self.assertRaises(ValueError):
                checked_layout(archive, layout, digest(stream.getvalue())[7:])
            self.assertFalse(layout.exists())

    @patch("publish.subprocess.run")
    def test_registry_decision(self, run):
        image, manifest = IMAGE + ":1.2.3", b"synthetic"
        checked = digest(manifest)
        run.return_value = subprocess.CompletedProcess([], 0, manifest)
        self.assertFalse(needs_copy(image, "auth.json", checked))
        with self.assertRaisesRegex(ValueError, "different registry manifest"):
            needs_copy(image, "auth.json", digest(b"different"))
        for error in ("manifest unknown", "name unknown"):
            message = f"reading manifest 1.2.3 in {IMAGE}: {error}"
            run.return_value = subprocess.CompletedProcess([], 1, b"", message.encode())
            self.assertTrue(needs_copy(image, "auth.json", checked))
        for error in ("unauthorized", "connection refused", "manifest unknown",
                      f"reading manifest other in {IMAGE}: manifest unknown", "too many requests"):
            run.return_value = subprocess.CompletedProcess([], 1, b"", error.encode())
            with self.subTest(error=error), self.assertRaises(RuntimeError):
                needs_copy(image, "auth.json", checked)
