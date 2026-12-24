"""Transfer only the checked outer OCI layout to the release's fixed GHCR image."""
import json
import os
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import retry
from archive import digest, require, untar
from release import REPOSITORY, confirm_public_release, published_event

IMAGE = "ghcr.io/" + REPOSITORY + "-sdk"


def checked_layout(archive, destination, checksum):
    data = archive.read_bytes()
    require(digest(data) == "sha256:" + checksum, "Transferred archive checksum mismatch")
    files = untar(data)
    require({"index.json", "oci-layout"} <= files.keys() and all(
        name in ("index.json", "oci-layout") or re.fullmatch(r"blobs/sha256/[0-9a-f]{64}", name)
        for name in files), "Unexpected outer OCI layout")
    # Create ordinary files in a fresh directory. Never apply tar owners, modes or links.
    destination.mkdir(mode=0o700)
    for name, contents in files.items():
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as out:
            out.write(contents)
    return f"oci:{destination}:core-sdk"


def needs_copy(image, authfile, expected):
    result = subprocess.run(["skopeo", "inspect", "--authfile", str(authfile), "--raw", "docker://" + image],
                            capture_output=True)
    if result.returncode == 0:
        require(digest(result.stdout) == expected, "Refusing to replace a different registry manifest")
        return False
    # Only an explicit distribution 'manifest unknown' or 'name unknown' permits creation.
    name, tag = image.removeprefix("ghcr.io/").split(":")
    missing = rf"reading manifest {re.escape(tag)} in (?:ghcr\.io/)?{re.escape(name)}: (?:manifest|name) unknown\b"
    if not re.search(missing, result.stderr.decode(errors="replace")):
        raise RuntimeError("Could not establish whether the destination tag exists")
    return True


def main():
    env = os.environ
    version = env["VERSION"]
    if env["GITHUB_EVENT_NAME"] == "workflow_dispatch":
        retry.confirm_dispatch(env)
        require(version == retry.VERSION, "Unexpected retry version")
        revision, release_id, checksum = retry.REVISION, retry.RELEASE_ID, retry.CHECKSUM
        expected_manifest = retry.MANIFEST
    else:
        event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
        revision, release_id, checksum = env["GITHUB_SHA"], event["release"]["id"], env["CHECKSUM"]
        require(published_event(env, event, version, revision), "Expected a verified published release")
        expected_manifest = None

    with TemporaryDirectory(dir=env["RUNNER_TEMP"]) as directory:
        scratch = Path(directory)
        source = checked_layout(Path(env["RUNNER_TEMP"]) / "checked" / "core-sdk.tar", scratch / "oci", checksum)
        manifest = digest(subprocess.check_output(["skopeo", "inspect", "--raw", source]))
        require(expected_manifest is None or manifest == expected_manifest, "Checked manifest digest mismatch")

        authfile = scratch / "auth.json"
        subprocess.run(["skopeo", "login", "--authfile", str(authfile), "--username", env["GITHUB_ACTOR"],
                        "--password-stdin", "ghcr.io"], input=env["GH_TOKEN"].encode(), check=True)
        image = IMAGE + ":" + version
        copy = needs_copy(image, authfile, manifest)
        confirm_public_release(release_id, version, revision)
        if copy:
            subprocess.run(["skopeo", "copy", "--authfile", str(authfile), "--preserve-digests",
                            source, "docker://" + image], check=True)
        print(f"{image} {manifest}")


if __name__ == "__main__":
    main()
