"""Queue a protected workflow dispatch once the current master commit is ready."""
import argparse
import json
import os
from pathlib import Path
import time

from release_gates import GitHub, REPO, REQUIRED, SHA, ReleaseError, request, require


WORKFLOW = 'actions/workflows/deploy.yml'


def candidate(phase, event_name, event, run_sha):
    require(event['repository']['full_name'] == REPO, 'unexpected_repository')
    if phase == 'backend':
        require(event_name == 'workflow_run', 'unexpected_queue_event')
        run = event['workflow_run']
        require(run['event'] == 'push' and run['head_branch'] == 'master' and
                run['head_repository']['full_name'] == REPO and run['conclusion'] == 'success' and
                run['path'] in {'.github/workflows/' + name for name in REQUIRED}, 'untrusted_push_run')
        commit = run['head_sha']
    else:
        inputs = event['inputs']
        require(phase == 'client' and event_name == 'workflow_dispatch' and
                inputs.get('phase') == 'backend' and inputs.get('dry_run') == 'false' and
                inputs.get('expected_sha') == run_sha, 'unexpected_backend_run')
        commit = run_sha
    require(SHA.fullmatch(commit), 'invalid_release_commit')
    return commit


def existing_run(gh, commit, phase):
    # Both successful and rejected real runs are durable. Repair a failed phase manually.
    query = f'{WORKFLOW}/runs?branch=master&event=workflow_dispatch&head_sha={commit}&per_page=100'
    page = 1
    while True:
        runs = gh.get(f'{query}&page={page}')['workflow_runs']
        for run in runs:
            if (run['head_sha'] == commit and run['head_branch'] == 'master' and
                    run['event'] == 'workflow_dispatch' and run['head_repository']['full_name'] == REPO and
                    run['display_title'].strip() == f'guaji-1 {phase}'):
                return run['id']
        if len(runs) < 100:
            return None
        page += 1


def dispatch(token, commit, phase):
    # POST once. A failed response can still mean GitHub created the run.
    request(f'https://api.github.com/repos/{REPO}/{WORKFLOW}/dispatches', token,
            {'ref': 'master', 'inputs': {'phase': phase, 'dry_run': 'false', 'expected_sha': commit}})


def queue(gh, commit, phase, send, sleep=time.sleep):
    if not gh.gates(commit):
        return 'Skipped: master has advanced or its four push checks have not all passed.'
    previous = existing_run(gh, commit, phase)
    if previous:
        return f'{phase} release already requested in run {previous}.'
    try:
        send(commit, phase)
    except ReleaseError:
        # A transport failure can arrive after GitHub created the requested run.
        # Confirm its state under the queue lock before a later event can retry.
        pass
    # Keep the per-commit queue lock until sibling completion events can see this run.
    for retry in range(12):
        queued = existing_run(gh, commit, phase)
        if queued:
            return f'Queued {phase} release of {commit} in run {queued}.'
        if gh.get('git/ref/heads/master')['object']['sha'] != commit:
            return 'Master advanced during dispatch. The release plan checks the expected commit.'
        if retry < 11:
            sleep(5)
    raise ReleaseError('dispatch_not_visible_check_actions_before_retry')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('phase', choices=('backend', 'client'))
    phase = parser.parse_args().phase
    require(os.environ['GITHUB_REPOSITORY'] == REPO and os.environ['GITHUB_REF'] == 'refs/heads/master',
            'unexpected_queue_ref')
    event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text())
    commit = candidate(phase, os.environ['GITHUB_EVENT_NAME'], event, os.environ['GITHUB_SHA'])
    token = os.environ['GH_TOKEN']
    print(queue(GitHub(token), commit, phase, lambda sha, target: dispatch(token, sha, target)))


if __name__ == '__main__':
    try:
        main()
    except ReleaseError as error:
        raise SystemExit(str(error)) from None
