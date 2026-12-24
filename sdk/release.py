"""Read-only eligibility check for the package publishing job."""
import json
import os
import re
import subprocess
from pathlib import Path

REPOSITORY = "kurotch-homelab/project-management-core"


def stable_release(release, version, head):
    return all((
        release.get("draft") is False, release.get("prerelease") is False,
        re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version),
        re.fullmatch("[0-9a-f]{40}", head), release.get("tag_name") == "v" + version,
        release.get("target_commitish") in ("main", head),
    ))


def published_event(env, event, version, head):
    release = event.get("release") or {}
    tag = "v" + version
    return all((
        env.get("GITHUB_EVENT_NAME") == "release", event.get("action") == "published",
        env.get("GITHUB_REPOSITORY") == REPOSITORY,
        event.get("repository", {}).get("full_name") == REPOSITORY,
        stable_release(release, version, head), env.get("GITHUB_REF_TYPE") == "tag",
        env.get("GITHUB_REF") == "refs/tags/" + tag,
        head == env.get("GITHUB_SHA"),
    ))


def eligible(env, event, version, head, peeled_tag, on_main):
    return published_event(env, event, version, head) and head == peeled_tag and on_main


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", "--hostname", "github.com",
                                               f"repos/{REPOSITORY}/{path}"]))


def confirm_public_release(release_id, version, revision):
    release = api(f"releases/{release_id}")
    if (release["id"] != release_id or not release.get("published_at")
            or not stable_release(release, version, revision)):
        raise ValueError("Current published release must match the verified version and revision")
    if api(f"compare/{revision}...main")["merge_base_commit"]["sha"] != revision:
        raise ValueError("Release revision is outside main history")
    ref = "refs/tags/v" + version
    lines = subprocess.check_output(["git", "ls-remote", "--exit-code",
                                     f"https://github.com/{REPOSITORY}.git", ref, ref + "^{}"], text=True)
    refs = {name: sha for sha, name in (line.split() for line in lines.splitlines())}
    if ref not in refs or refs.get(ref + "^{}", refs[ref]) != revision:
        raise ValueError("Current public tag must point to the verified revision")


def main():
    env = os.environ
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
    version = json.loads(Path("package.json").read_bytes())["version"]
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    tag = subprocess.run(["git", "rev-parse", "--verify", "refs/tags/v" + version + "^{commit}"],
                         capture_output=True, text=True)
    ancestry = subprocess.run(["git", "merge-base", "--is-ancestor", head, "refs/remotes/origin/main"])
    if not eligible(env, event, version, head, tag.stdout.strip(), ancestry.returncode == 0):
        raise SystemExit("Release event, stable version, tag and main history must match")
    with open(env["GITHUB_OUTPUT"], "a", encoding="utf-8") as outputs:
        print("version=" + version, file=outputs)


if __name__ == "__main__":
    main()
