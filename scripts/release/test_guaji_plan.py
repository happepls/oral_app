import json
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import Mock, patch

import guaji_plan as release
from zeabur_release import REQUIRED


COMMIT = 'a' * 40
DIGEST = 'sha256:' + 'c' * 64
ROOT = Path(__file__).resolve().parents[2]


class PlanTests(unittest.TestCase):
    def setUp(self):
        self.gh = Mock()
        self.gh.gates.return_value = {workflow: [index + 1, 2] for index, workflow in enumerate(REQUIRED)}
        self.gh.approval_configured.return_value = True
        self.gh.get.return_value = [{'state': 'approved', 'user': {'login': 'reviewer'},
                                     'environments': [{'name': 'production'}]}]
        registry = patch.object(release, 'resolve_image', return_value=DIGEST)
        self.resolve = registry.start()
        self.addCleanup(registry.stop)
        self.plan = release.make_plan(self.gh, 'test', COMMIT, 'backend')
        self.raw = json.dumps(self.plan).encode()

    def verify(self, phase='backend', raw=None):
        release.verify(self.gh, 'test', COMMIT, phase, self.raw if raw is None else raw,
                       release.sha(self.raw), '42')

    def test_commit_gates_and_compose_to_ghcr_names(self):
        self.assertEqual(COMMIT, self.plan['commit'])
        self.assertEqual(self.gh.gates.return_value, self.plan['gates'])
        self.assertEqual(set(release.image_packages('backend')), set(self.plan['images']))
        self.assertNotIn('client-app', self.plan['images'])
        self.resolve.assert_any_call('api-gateway', COMMIT, 'test', reference='guaji-' + COMMIT)
        client_plan = release.make_plan(self.gh, 'test', COMMIT, 'client')
        self.assertEqual('ghcr.io/happepls/oral_app/client@' + DIGEST, client_plan['images']['client-app'])
        self.resolve.assert_any_call('client', COMMIT, 'test', reference='guaji-' + COMMIT)
        self.verify()
        self.gh.get.assert_called_once_with('actions/runs/42/approvals')

    def test_unchecked_master_stops_before_registry(self):
        self.gh.gates.return_value = None
        self.resolve.reset_mock()
        with self.assertRaisesRegex(release.ReleaseError, 'checks_not_ready'):
            release.make_plan(self.gh, 'test', COMMIT, 'backend')
        self.resolve.assert_not_called()

    def test_review_and_exact_artifact_are_rechecked(self):
        with self.assertRaisesRegex(release.ReleaseError, 'artifact_changed'):
            self.verify(raw=self.raw + b' ')
        with self.assertRaisesRegex(release.ReleaseError, 'candidate_or_images_changed'):
            self.verify(phase='client')
        self.gh.approval_configured.return_value = False
        with self.assertRaisesRegex(release.ReleaseError, 'reviewers_not_configured'):
            self.verify()
        self.gh.approval_configured.return_value = True
        for reviews in ([], [{'state': 'approved', 'environments': [{'name': 'staging'}], 'user': {'login': 'r'}}],
                        [{'state': 'rejected', 'environments': [{'name': 'production'}], 'user': {'login': 'r'}}]):
            self.gh.get.return_value = reviews
            with self.assertRaisesRegex(release.ReleaseError, 'approval_missing'):
                self.verify()

    def test_gate_reruns_and_registry_tag_drift_invalidate_approval(self):
        self.gh.gates.return_value['ci.yml'] = [18, 3]
        with self.assertRaisesRegex(release.ReleaseError, 'candidate_or_images_changed'):
            self.verify()
        self.gh.gates.return_value = json.loads(self.raw)['gates']
        self.resolve.return_value = 'sha256:' + 'f' * 64
        with self.assertRaisesRegex(release.ReleaseError, 'candidate_or_images_changed'):
            self.verify()

    def test_invalid_registry_digest_fails_closed(self):
        self.resolve.return_value = 'latest'
        with self.assertRaisesRegex(release.ReleaseError, 'invalid_registry_digest'):
            release.make_plan(self.gh, 'test', COMMIT, 'client')

    def test_cli_rejects_other_branches_before_using_credentials(self):
        result = subprocess.run(['python3', str(ROOT / 'scripts/release/guaji_plan.py'), 'create', '--phase', 'client'],
                                env={**os.environ, 'GITHUB_REPOSITORY': release.REPO, 'GITHUB_REF': 'refs/heads/develop',
                                     'GITHUB_EVENT_NAME': 'workflow_dispatch'}, capture_output=True, text=True)
        self.assertNotEqual(0, result.returncode)
        self.assertIn('invalid_workflow_context', result.stderr)

    def test_dispatch_rejects_master_advance_before_planning_or_approval(self):
        env = {**os.environ, 'GITHUB_REPOSITORY': release.REPO, 'GITHUB_REF': 'refs/heads/master',
               'GITHUB_EVENT_NAME': 'workflow_dispatch', 'GITHUB_SHA': 'e' * 40, 'EXPECTED_SHA': COMMIT}
        for action in ('create', 'verify'):
            result = subprocess.run(['python3', str(ROOT / 'scripts/release/guaji_plan.py'), action, '--phase', 'client'],
                                    env=env, capture_output=True, text=True)
            self.assertNotEqual(0, result.returncode)
            self.assertIn('master_advanced_before_dispatch', result.stderr)


if __name__ == '__main__':
    unittest.main()
