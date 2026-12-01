import unittest
from unittest.mock import Mock, patch

import guaji_queue as release


COMMIT = 'a' * 40
FUTURE = 'b' * 40
REPO = {'full_name': release.REPO}


class QueueTests(unittest.TestCase):
    def setUp(self):
        self.run = {'event': 'push', 'head_branch': 'master', 'head_repository': REPO,
                    'conclusion': 'success', 'head_sha': COMMIT, 'path': '.github/workflows/ci.yml'}
        self.record = {**self.run, 'id': 17, 'event': 'workflow_dispatch', 'display_title': 'guaji-1 backend '}
        self.gh = Mock()
        self.gh.gates.return_value = {name: [index + 1, 1] for index, name in enumerate(release.REQUIRED)}
        self.send = Mock()

    def test_backend_receives_exact_trusted_push_sha(self):
        event = {'repository': REPO, 'workflow_run': self.run}
        self.assertEqual(COMMIT, release.candidate('backend', 'workflow_run', event, FUTURE))
        for name, value in {'event': 'pull_request', 'head_branch': 'develop', 'head_repository': {'full_name': 'fork/r'},
                            'conclusion': 'failure', 'path': '.github/workflows/unrelated.yml'}.items():
            with self.subTest(name=name), patch.dict(self.run, {name: value}), self.assertRaises(release.ReleaseError):
                release.candidate('backend', 'workflow_run', event, FUTURE)

    def test_client_requires_an_automatic_backend_dispatch(self):
        inputs = {'phase': 'backend', 'dry_run': 'false', 'expected_sha': COMMIT}
        event = {'repository': REPO, 'inputs': inputs}
        self.assertEqual(COMMIT, release.candidate('client', 'workflow_dispatch', event, COMMIT))
        for name, bad in [('phase', 'client'), ('dry_run', 'true'), ('expected_sha', ''), ('expected_sha', FUTURE)]:
            with patch.dict(inputs, {name: bad}), self.assertRaises(release.ReleaseError):
                release.candidate('client', 'workflow_dispatch', event, COMMIT)

    def test_dispatch_one_accepted_event_after_checks(self):
        others = [dict(self.record, display_title=f'guaji-1 {name}') for name in ('backend (dry run)', 'client', 'stale dispatch')]
        self.gh.get.side_effect = [{'workflow_runs': others}, {'workflow_runs': []},
                                   {'object': {'sha': COMMIT}}, {'workflow_runs': [self.record]}]
        sleep = Mock()
        self.assertIn('run 17', release.queue(self.gh, COMMIT, 'backend', self.send, sleep))
        self.send.assert_called_once_with(COMMIT, 'backend')
        sleep.assert_called_once()
        self.gh.gates.assert_called_once_with(COMMIT)

    def test_missing_gates_or_existing_release_do_not_dispatch_again(self):
        self.gh.gates.return_value = None
        self.assertIn('Skipped', release.queue(self.gh, COMMIT, 'backend', self.send))
        self.gh.get.assert_not_called()
        self.gh.gates.return_value = {'ci.yml': [7, 1]}
        self.gh.get.return_value = {'workflow_runs': [dict(self.record, conclusion='cancelled')]}
        self.assertIn('already requested', release.queue(self.gh, COMMIT, 'backend', self.send))
        self.send.assert_not_called()

    def test_serialized_events_observe_dispatched_run_on_next_check(self):
        self.gh.get.side_effect = [{'workflow_runs': []}, {'workflow_runs': [self.record]}, {'workflow_runs': [self.record]}]
        for _ in range(2):
            release.queue(self.gh, COMMIT, 'backend', self.send)
        self.send.assert_called_once()

    def test_uncertain_dispatch_response_is_confirmed_without_reposting(self):
        self.send.side_effect = release.ReleaseError('remote_request_failed')
        self.gh.get.side_effect = [{'workflow_runs': []}, {'workflow_runs': [self.record]}]
        self.assertIn('run 17', release.queue(self.gh, COMMIT, 'backend', self.send))
        self.send.assert_called_once()

    def test_post_is_pinned_and_not_retried_on_races(self):
        with patch.object(release, 'request') as post:
            release.dispatch('test', COMMIT, 'client')
        url, token, body = post.call_args.args
        self.assertTrue(url.endswith('/actions/workflows/deploy.yml/dispatches'))
        self.assertEqual('test', token)
        self.assertEqual({'ref': 'master', 'inputs': {'phase': 'client', 'dry_run': 'false', 'expected_sha': COMMIT}}, body)
        self.gh.get.side_effect = [{'workflow_runs': []}, {'workflow_runs': []}, {'object': {'sha': FUTURE}}]
        self.assertIn('advanced', release.queue(self.gh, COMMIT, 'backend', self.send))
        self.send.assert_called_once_with(COMMIT, 'backend')


if __name__ == '__main__':
    unittest.main()
