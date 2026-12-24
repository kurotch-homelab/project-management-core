"""Read-only authorization for the checked v0.1.0 artifact from the original release run."""
import base64
import json
import os
from datetime import datetime, timezone

from archive import require
from release import REPOSITORY, api, confirm_public_release

VERSION = "0.1.0"
REVISION = "87c789f071753a77b70acadb491d0f1122362e94"
RELEASE_ID = 496398176
RUN_ID = 51631837454
VERIFY_ID = 159592782214
ARTIFACT_ID = 17786539129
CHECKSUM = "18593cf86a5a5b4a45ed458c3dff9724db9e94b19edab5fb6f31a6ab296f3a43"
MANIFEST = "sha256:3a2b26414e9f03225bf72f9e03b3ee2d5c919fde49f945c1382e4220599af644"
WORKFLOW_PATH = ".github/workflows/core-sdk.yml"


def confirm_dispatch(env):
    require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REPOSITORY"] == REPOSITORY
            and env["GITHUB_REF"] == "refs/heads/main" and env["GITHUB_REF_TYPE"] == "branch"
            and env["GITHUB_WORKFLOW_REF"] == f"{REPOSITORY}/{WORKFLOW_PATH}@refs/heads/main",
            "Retry requires a main-branch dispatch of the Core SDK workflow")


def confirm_evidence(run, verify, artifact, version, now):
    require(version == VERSION and run["id"] == RUN_ID and run["run_attempt"] == 1
            and run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPOSITORY
            and run["path"] == WORKFLOW_PATH and run["workflow_id"] == 466921431
            and run["event"] == "release" and run["head_branch"] == "v" + VERSION
            and run["head_sha"] == REVISION and run["status"] == "completed" and run["conclusion"] == "failure",
            "Original failed release run must match")
    require(verify["id"] == VERIFY_ID and verify["run_id"] == RUN_ID and verify["run_attempt"] == 1
            and verify["name"] == "verify" and verify["head_sha"] == REVISION
            and verify["status"] == "completed" and verify["conclusion"] == "success",
            "Original verify job must have succeeded")
    source = artifact["workflow_run"]
    require(artifact["id"] == ARTIFACT_ID and artifact["name"] == "checked-core-sdk"
            and source["id"] == RUN_ID and source["head_branch"] == "v" + VERSION and source["head_sha"] == REVISION
            and source["repository_id"] == run["repository"]["id"]
            and source["head_repository_id"] == run["head_repository"]["id"]
            and artifact["expired"] is False and datetime.fromisoformat(artifact["expires_at"].replace("Z", "+00:00")) > now,
            "Original checked artifact must exist and be unexpired")


def main():
    confirm_dispatch(os.environ)
    confirm_public_release(RELEASE_ID, VERSION, REVISION)
    package = api(f"contents/package.json?ref={REVISION}")
    version = json.loads(base64.b64decode(package["content"]))["version"]
    confirm_evidence(api(f"actions/runs/{RUN_ID}"), api(f"actions/jobs/{VERIFY_ID}"),
                     api(f"actions/artifacts/{ARTIFACT_ID}"), version, datetime.now(timezone.utc))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as outputs:
        for key, value in (("version", VERSION), ("artifact", ARTIFACT_ID), ("run", RUN_ID)):
            print(f"{key}={value}", file=outputs)


if __name__ == "__main__":
    main()
