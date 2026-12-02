import copy
import hashlib
import io
import json
import unittest
import urllib.error
import zipfile
from unittest.mock import Mock, patch

import guaji_approval as approval


def pack(entries):
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as bundle:
        for name, body in entries.items():
            bundle.writestr(name, body)
    return out.getvalue()


class ApprovalTests(unittest.TestCase):
    def setUp(self):
        repo = {'id': 73, 'full_name': approval.REPO}
        self.commit = 'a' * 40
        self.attempt = '2'
        self.run = dict(id=34, run_attempt=2, event='workflow_dispatch', head_sha=self.commit,
                        head_branch='master', head_repository=repo.copy(), repository=repo.copy(),
                        display_title='guaji-1 backend ', path='.github/workflows/deploy.yml',
                        status='in_progress', actor={'login': 'operator'})
        job = dict(run_id=34, head_sha=self.commit, run_attempt=1, name='plan', status='completed', conclusion='success',
                   started_at='2026-12-02T04:24:28Z', completed_at='2026-12-02T04:24:40Z')
        self.jobs = [job, dict(job, name='deploy', run_attempt=2, status='in_progress', conclusion=None)]
        self.reviews = [{'state': 'approved', 'user': {'login': 'reviewer'}, 'environments': [{'name': 'production'}]}]
        self.plan = {'commit': self.commit, 'phase': 'backend', 'gates': {k: [1, 2] for k in approval.REQUIRED},
                     'images': {s: f'ghcr.io/{approval.REPO}/{p}@sha256:' + 'a' * 64 for s, p in approval.image_packages('backend').items()},
                     'host_files': {name: 'e' * 64 for name in approval.FILES}}
        self.gh = Mock()
        self.gh.get.side_effect = self.get
        self.gh.approval_configured.return_value = True
        self.gh.gates.return_value = copy.deepcopy(self.plan['gates'])
        self.meta = dict(name='release-plan-1', expired=False, id=51,
                         workflow_run=dict(id=34, head_sha=self.commit, head_branch='master',
                                           repository_id=73, head_repository_id=73))
        self.archive()

    def archive(self, entries=None):
        blob = pack(entries or {'release-plan.json': json.dumps(self.plan)})
        self.meta.update(size_in_bytes=len(blob), digest='sha256:' + hashlib.sha256(blob).hexdigest())
        self.gh.download.return_value = blob

    def get(self, path):
        if path == 'actions/runs/34':
            return self.run
        if path == 'actions/runs/34/approvals':
            return self.reviews
        if path in ('actions/runs/34/attempts/2', 'actions/runs/34/attempts/3'):
            number = int(path.rsplit('/', 1)[1])
            return dict(self.run, run_attempt=number, run_started_at={
                2: '2026-12-02T04:43:47Z', 3: '2026-12-02T04:48:30Z',
            }[number])
        if path == 'actions/runs/34/jobs?filter=all&per_page=100&page=1':
            return {'jobs': self.jobs}
        if path.startswith('actions/runs/34/artifacts?name='):
            return {'total_count': 1, 'artifacts': [self.meta]}
        self.fail(f'unexpected GitHub request: {path}')

    def obtain(self, artifact='release-plan-1'):
        with patch.object(approval, 'ApprovalAPI', return_value=self.gh):
            return approval.obtain_plan('test', '34', self.attempt, artifact, 'backend')

    def test_deploy_only_rerun_accepts_previous_producer(self):
        self.assertEqual((self.plan, 'operator'), self.obtain())
        self.gh.download.assert_called_once_with(51)

    def test_full_rerun_accepts_only_new_plan(self):
        self.jobs.append(dict(self.jobs[0], run_attempt=2, started_at='2026-12-02T04:44:00Z',
                              completed_at='2026-12-02T04:44:16Z'))
        with self.assertRaisesRegex(approval.ReleaseError, 'wrong_plan_attempt'):
            self.obtain()
        self.meta['name'] = 'release-plan-2'
        self.assertEqual((self.plan, 'operator'), self.obtain('release-plan-2'))
        self.jobs[-1]['conclusion'] = 'failure'
        with self.assertRaisesRegex(approval.ReleaseError, 'producer_not_successful'):
            self.obtain()

    def test_partial_reruns_copy_the_original_plan_execution(self):
        self.attempt = '3'
        self.run['run_attempt'] = 3
        self.jobs[1]['run_attempt'] = 3
        self.jobs.extend(dict(self.jobs[0], id=100 + number, run_attempt=number) for number in (2, 3))
        self.assertEqual((self.plan, 'operator'), self.obtain())
        with patch.object(approval, 'ApprovalAPI', return_value=self.gh):
            approval.check_active_attempt('test', '34', '3', 'release-plan-1')
        with self.assertRaisesRegex(approval.ReleaseError, 'wrong_plan_attempt'):
            self.obtain('release-plan-3')
        self.jobs[0]['completed_at'] = '2026-12-02T04:24:35Z'
        with self.assertRaisesRegex(approval.ReleaseError, 'plan_execution_mismatch'):
            self.obtain()

    def test_partial_rerun_after_a_full_rerun_uses_its_newer_plan(self):
        self.attempt = '3'
        self.run['run_attempt'] = 3
        self.jobs[1]['run_attempt'] = 3
        fresh = dict(self.jobs[0], run_attempt=2, started_at='2026-12-02T04:44:00Z',
                     completed_at='2026-12-02T04:44:16Z')
        self.jobs.extend([fresh, dict(fresh, run_attempt=3)])
        self.meta['name'] = 'release-plan-2'
        self.assertEqual((self.plan, 'operator'), self.obtain('release-plan-2'))
        with self.assertRaisesRegex(approval.ReleaseError, 'wrong_plan_attempt'):
            self.obtain()

    def test_only_matching_active_master_dispatch_and_phase(self):
        for key, bad in dict(id=35, run_attempt=1, event='push', head_branch='develop', head_sha='wrong',
                             repository={'full_name': 'other/project'}, head_repository={'full_name': 'fork/project'},
                             path='.github/workflows/other.yml', display_title='guaji-1 backend (dry run)',
                             status='completed').items():
            with self.subTest(key=key), patch.dict(self.run, {key: bad}), self.assertRaises(approval.ReleaseError):
                self.obtain()
        with patch.dict(self.run, display_title='guaji-1 client'), self.assertRaises(approval.ReleaseError):
            self.obtain()
        self.gh.download.assert_not_called()

    def test_active_deploy_and_production_approval_required(self):
        with patch.dict(self.jobs[1], status='queued'), self.assertRaisesRegex(approval.ReleaseError, 'deploy_job_not_active'):
            self.obtain()
        with patch.dict(self.reviews[0], environments=[{'name': 'staging'}]), self.assertRaisesRegex(approval.ReleaseError, 'approval_missing'):
            self.obtain()
        self.gh.approval_configured.return_value = False
        with self.assertRaisesRegex(approval.ReleaseError, 'reviewers_missing'):
            self.obtain()
        self.gh.download.assert_not_called()

    def test_artifact_origin_and_bytes_checked(self):
        for key, bad in dict(id=35, head_sha='b' * 40, head_branch='feature', head_repository_id=74).items():
            with self.subTest(key=key), patch.dict(self.meta['workflow_run'], {key: bad}), self.assertRaisesRegex(approval.ReleaseError, 'untrusted_artifact'):
                self.obtain()
        for key, bad in dict(name='release-plan-0', expired=True, size_in_bytes=approval.ZIP_LIMIT + 1).items():
            with self.subTest(key=key), patch.dict(self.meta, {key: bad}), self.assertRaisesRegex(approval.ReleaseError, 'untrusted_artifact'):
                self.obtain()
        self.gh.download.assert_not_called()
        self.gh.download.return_value += b'!'
        with self.assertRaisesRegex(approval.ReleaseError, 'digest_mismatch'):
            self.obtain()

    def test_only_one_bounded_json_member(self):
        for entries in ({'../release-plan.json': '{}'}, {'release-plan.json': '{}', 'more': '0'},
                        {'release-plan.json': ' ' * (approval.PLAN_LIMIT + 1)}):
            self.archive(entries)
            with self.assertRaises(approval.ReleaseError):
                self.obtain()

    def test_plan_identity_gates_and_service_images(self):
        for key, bad in dict(commit='f' * 40, phase='client', extra=True, images={}, host_files={},
                             gates={k: [True, 1] for k in approval.REQUIRED}).items():
            with self.subTest(key=key), patch.dict(self.plan, {key: bad}):
                self.archive()
                with self.assertRaises(approval.ReleaseError):
                    self.obtain()
        self.plan['images']['workflow-service'] = self.plan['images']['user-service']
        self.archive()
        with self.assertRaisesRegex(approval.ReleaseError, 'invalid_plan_image'):
            self.obtain()

    def test_stale_master_or_repeated_gate_attempt_rejected(self):
        for value in (None, {**self.plan['gates'], 'ci.yml': [1, 3]}):
            self.gh.gates.return_value = value
            with self.assertRaisesRegex(approval.ReleaseError, 'candidate_or_checks_changed'):
                self.obtain()

    def test_release_plan_requires_every_app_backend_and_excludes_data_or_ops_services(self):
        original = self.plan['images']
        for missing in ('comms-service', 'api-gateway'):
            with self.subTest(missing=missing), patch.dict(self.plan, images={k: v for k, v in original.items() if k != missing}):
                self.archive()
                with self.assertRaisesRegex(approval.ReleaseError, 'invalid_plan_targets'):
                    self.obtain()
        for extra in ('postgres', 'mongo', 'redis', 'backup-service', 'uptime-kuma'):
            with self.subTest(extra=extra), patch.dict(self.plan, images={**original, extra: 'unexpected'}):
                self.archive()
                with self.assertRaisesRegex(approval.ReleaseError, 'invalid_plan_targets'):
                    self.obtain()

    def test_http_error_hides_signed_urls_and_credentials(self):
        self.gh.download.side_effect = urllib.error.URLError('private signed URL')
        with self.assertRaisesRegex(approval.ReleaseError, '^approval_evidence_unavailable$'):
            self.obtain()


class DownloadTests(unittest.TestCase):
    def test_storage_redirect_never_receives_bearer(self):
        client = approval.ApprovalAPI('unit-token')
        location = 'https://productionresultssa.blob.core.windows.net/container/file?signature=private'
        error = urllib.error.HTTPError('https://api.github.com/', 302, '', {'Location': location}, None)
        client.http = Mock()
        client.http.open.side_effect = [error, io.BytesIO(b'data')]
        self.assertEqual(b'data', client.download(42))
        first, second = [call.args[0] for call in client.http.open.call_args_list]
        self.assertEqual('Bearer unit-token', first.get_header('Authorization'))
        self.assertEqual(location, second.full_url)
        self.assertIsNone(second.get_header('Authorization'))
        self.assertIsNone(approval.NoRedirect().redirect_request(None, None, 302, '', {}, location))

    def test_unsafe_redirect_and_excess_bytes(self):
        client = approval.ApprovalAPI('unit-token')
        client.http = Mock()
        for location in ('http://example.invalid/', 'https://user:pass@example.invalid/', '/relative'):
            client.http.open.side_effect = urllib.error.HTTPError('', 302, '', {'Location': location}, None)
            with self.assertRaisesRegex(approval.ReleaseError, 'invalid_artifact_redirect'):
                client.download(42)
        client.http.open.side_effect = [io.BytesIO(b'.' * (approval.ZIP_LIMIT + 1))]
        with self.assertRaisesRegex(approval.ReleaseError, 'artifact_too_large'):
            client.download(42)


if __name__ == '__main__':
    unittest.main()
