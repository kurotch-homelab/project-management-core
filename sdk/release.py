"""Read-only eligibility check for the package publishing job."""
import json
import os
import re
import subprocess
from pathlib import Path

REPOSITORY = "kurotch-homelab/project-management-core"


def eligible(env, event, version, head, peeled_tag, on_main):
    release = event.get("release") or {}
    tag = "v" + version
    return all((
        env.get("GITHUB_EVENT_NAME") == "release", event.get("action") == "published",
        env.get("GITHUB_REPOSITORY") == REPOSITORY,
        event.get("repository", {}).get("full_name") == REPOSITORY,
        release.get("draft") is False, release.get("prerelease") is False,
        re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version),
        release.get("tag_name") == tag, env.get("GITHUB_REF_TYPE") == "tag",
        env.get("GITHUB_REF") == "refs/tags/" + tag,
        release.get("target_commitish") in ("main", head), re.fullmatch("[0-9a-f]{40}", head),
        head == env.get("GITHUB_SHA") == peeled_tag, on_main,
    ))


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
