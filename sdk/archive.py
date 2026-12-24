"""Normalized tar archives. No metadata, links, padding or trailing files outside the inventory."""
import gzip
import hashlib
import io
import json
import tarfile
from pathlib import PurePosixPath


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def document(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def tar(files):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, contents in sorted(files.items()):
            member = tarfile.TarInfo(name)
            member.size = len(contents)
            member.mode = 0o644
            archive.addfile(member, io.BytesIO(contents))
    return output.getvalue()


def untar(data):
    files = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            require(member.type == tarfile.REGTYPE and not path.is_absolute()
                    and ".." not in path.parts and str(path) == member.name
                    and member.name not in files, "unexpected tar entry")
            files[member.name] = archive.extractfile(member).read()
    require(tar(files) == data, "noncanonical tar headers or trailing data")
    return files


def compressed(data):
    output = io.BytesIO()
    with gzip.GzipFile(fileobj=output, mode="wb", mtime=0) as stream:
        stream.write(data)
    return output.getvalue()


def unpack_compressed_tar(data):
    raw = gzip.decompress(data)
    require(compressed(raw) == data, "unexpected gzip metadata or trailing data")
    return untar(raw)
