import unittest

from release import REPOSITORY, eligible


class StableRelease(unittest.TestCase):
    def test_event_matrix(self):
        sha = "a" * 40
        env = {"GITHUB_EVENT_NAME": "release", "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_SHA": sha,
               "GITHUB_REF_TYPE": "tag", "GITHUB_REF": "refs/tags/v1.2.3"}
        event = {"action": "published", "repository": {"full_name": REPOSITORY},
                 "release": {"tag_name": "v1.2.3", "draft": False, "prerelease": False, "target_commitish": "main"}}

        def allowed(environment=env, payload=event, version="1.2.3", tag=sha, on_main=True):
            return eligible(environment, payload, version, sha, tag, on_main)

        self.assertTrue(allowed())
        self.assertTrue(allowed(payload={**event, "release": {**event["release"], "target_commitish": sha}}))
        for name in ("push", "pull_request", "pull_request_target", "workflow_dispatch", "workflow_run", "schedule"):
            with self.subTest(event=name):
                self.assertFalse(allowed({**env, "GITHUB_EVENT_NAME": name}))
        for field, value in (("draft", True), ("prerelease", True), ("draft", None), ("tag_name", "v1.2.4"),
                             ("tag_name", "v1.2.3-rc.1"), ("target_commitish", "other")):
            with self.subTest(field=field, value=value):
                self.assertFalse(allowed(payload={**event, "release": {**event["release"], field: value}}))
        for field, value in (("action", "released"), ("repository", {"full_name": "sample/core"})):
            self.assertFalse(allowed(payload={**event, field: value}))
        for field, value in (("GITHUB_REF", "refs/heads/main"), ("GITHUB_REF_TYPE", "branch"),
                             ("GITHUB_SHA", "b" * 40), ("GITHUB_REPOSITORY", "sample/core")):
            self.assertFalse(allowed({**env, field: value}))
        self.assertFalse(allowed(tag="b" * 40))
        self.assertFalse(allowed(on_main=False))
        self.assertFalse(allowed(version="1.2.3-rc.1"))
