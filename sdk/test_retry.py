import copy
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

import retry
from release import REPOSITORY, confirm_public_release


class CheckedReleaseRetry(unittest.TestCase):
    def test_only_main_workflow_dispatch(self):
        env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REPOSITORY": REPOSITORY,
               "GITHUB_REF": "refs/heads/main", "GITHUB_REF_TYPE": "branch",
               "GITHUB_WORKFLOW_REF": f"{REPOSITORY}/{retry.WORKFLOW_PATH}@refs/heads/main"}
        retry.confirm_dispatch(env)
        for key, value in (("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_EVENT_NAME", "push"),
                           ("GITHUB_REF", "refs/heads/other"), ("GITHUB_REF_TYPE", "tag"),
                           ("GITHUB_REPOSITORY", "sample/core"), ("GITHUB_WORKFLOW_REF", "other")):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                retry.confirm_dispatch({**env, key: value})

    def test_release_run_verify_and_unexpired_artifact_must_agree(self):
        repo = {"id": 1, "full_name": REPOSITORY}
        run = {"id": retry.RUN_ID, "run_attempt": 1, "repository": repo, "head_repository": repo,
               "workflow_id": 466921431, "path": retry.WORKFLOW_PATH, "event": "release", "head_branch": "v0.1.0",
               "head_sha": retry.REVISION, "status": "completed", "conclusion": "failure"}
        job = {"id": retry.VERIFY_ID, "run_id": retry.RUN_ID, "run_attempt": 1, "name": "verify",
               "head_sha": retry.REVISION, "status": "completed", "conclusion": "success"}
        source = {"id": retry.RUN_ID, "head_branch": "v0.1.0", "head_sha": retry.REVISION,
                  "repository_id": 1, "head_repository_id": 1}
        artifact = {"id": retry.ARTIFACT_ID, "name": "checked-core-sdk", "workflow_run": source,
                    "expired": False, "expires_at": "2030-01-02T00:00:00Z"}
        args = (run, job, artifact, retry.VERSION, datetime(2030, 1, 1, tzinfo=timezone.utc))
        retry.confirm_evidence(*args)
        with self.assertRaises(ValueError):
            retry.confirm_evidence(run, job, artifact, "1.0.0", args[-1])
        for pos, changes in enumerate((
            {"id": 0, "run_attempt": 2, "repository": {"full_name": "other/core"},
             "head_repository": {"full_name": "other/core"}, "path": "other.yml", "workflow_id": 0,
             "event": "push", "head_branch": "main", "head_sha": "0" * 40, "status": "in_progress"},
            {"id": 0, "run_id": 0, "run_attempt": 2, "name": "other", "head_sha": "0" * 40,
             "status": "queued", "conclusion": "failure"},
            {"id": 0, "name": "other", "expired": True, "expires_at": "2030-01-01T00:00:00Z"},
        )):
            for key, value in changes.items():
                changed = copy.deepcopy(args)
                changed[pos][key] = value
                with self.subTest(pos=pos, key=key), self.assertRaises(ValueError):
                    retry.confirm_evidence(*changed)
        for key in source:
            changed = {**artifact, "workflow_run": {**source, key: 0}}
            with self.subTest(key=key), self.assertRaises(ValueError):
                retry.confirm_evidence(run, job, changed, *args[3:])

    @patch("release.subprocess.check_output")
    @patch("release.api")
    def test_current_release_main_history_and_peeled_tag(self, api, remote):
        sha, tag = "a" * 40, "refs/tags/v1.2.3"
        release = {"id": 1, "published_at": "2030-01-01", "draft": False, "prerelease": False,
                   "tag_name": "v1.2.3", "target_commitish": sha}
        history = {"merge_base_commit": {"sha": sha}}
        for lines in (f"{sha}\t{tag}\n", f"{'b' * 40}\t{tag}\n{sha}\t{tag}^{{}}\n"):
            api.side_effect = [release, history]
            remote.return_value = lines
            confirm_public_release(1, "1.2.3", sha)
        for key, value in (("id", 2), ("draft", True), ("prerelease", True), ("published_at", None),
                           ("tag_name", "v1.2.4"), ("target_commitish", "other")):
            api.side_effect = [{**release, key: value}]
            with self.subTest(key=key), self.assertRaises(ValueError):
                confirm_public_release(1, "1.2.3", sha)
        api.side_effect = [release, {"merge_base_commit": {"sha": "b" * 40}}]
        with self.assertRaises(ValueError):
            confirm_public_release(1, "1.2.3", sha)
        for lines in ("", f"{'b' * 40}\t{tag}\n", f"{sha}\t{tag}\n{'b' * 40}\t{tag}^{{}}\n"):
            api.side_effect = [release, history]
            remote.return_value = lines
            with self.assertRaises(ValueError):
                confirm_public_release(1, "1.2.3", sha)
