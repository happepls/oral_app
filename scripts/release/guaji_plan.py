"""Plan and recheck the immutable images approved for a guaji-1 deployment."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

from release_gates import host_files, image_packages

from zeabur_release import (
    DIGEST, GitHub, REPO, ReleaseError, SHA, plan_artifact_name, require,
    resolve_image, sha,
)


def make_plan(gh, token, commit, phase):
    require(SHA.fullmatch(commit) and phase in ('backend', 'client'), 'invalid_candidate')
    gates = gh.gates(commit)
    require(gates, 'master_candidate_or_checks_not_ready')
    images = {}
    for service, package in image_packages(phase).items():
        if service in ('api-gateway', 'client-app'):
            digest = resolve_image(package, commit, token, reference=f'guaji-{commit}')
        else:
            digest = resolve_image(package, commit, token)
        require(DIGEST.fullmatch(digest), 'invalid_registry_digest')
        images[service] = f'ghcr.io/{REPO}/{package}@{digest}'
    return {'commit': commit, 'phase': phase, 'gates': gates, 'images': images,
            'host_files': host_files()}


def verify(gh, token, commit, phase, raw, expected_hash, run_id):
    require(sha(raw) == expected_hash, 'approval_artifact_changed')
    require(gh.approval_configured(), 'production_required_reviewers_not_configured')
    require(re.fullmatch('[1-9][0-9]*', run_id), 'invalid_run_id')
    reviews = gh.get('actions/runs/' + run_id + '/approvals')
    require(any(review.get('state') == 'approved' and review.get('user', {}).get('login')
                and any(env.get('name') == 'production' for env in review.get('environments', []))
                for review in reviews), 'production_approval_missing')
    require(json.loads(raw) == make_plan(gh, token, commit, phase), 'candidate_or_images_changed')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('create', 'verify'))
    parser.add_argument('--phase', required=True, choices=('backend', 'client'))
    args = parser.parse_args()
    require(os.environ.get('GITHUB_REPOSITORY') == REPO and
            os.environ.get('GITHUB_REF') == 'refs/heads/master' and
            os.environ.get('GITHUB_EVENT_NAME') == 'workflow_dispatch', 'invalid_workflow_context')
    commit = os.environ['GITHUB_SHA']
    expected = os.environ.get('EXPECTED_SHA')
    require(not expected or expected == commit, 'master_advanced_before_dispatch')
    require(subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip() == commit,
            'checkout_does_not_match_candidate')
    token = os.environ['GH_TOKEN']
    gh = GitHub(token)
    path = Path('release-plan.json')
    if args.action == 'verify':
        verify(gh, token, commit, args.phase, path.read_bytes(), os.environ['PLAN_HASH'],
               os.environ['GITHUB_RUN_ID'])
        return

    plan = make_plan(gh, token, commit, args.phase)
    raw = (json.dumps(plan, indent=2) + '\n').encode()
    path.write_bytes(raw)
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        output.write(f'plan_hash={sha(raw)}\nartifact={plan_artifact_name()}\n')
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
        summary.write(f'## guaji-1 {args.phase} deployment\n\nCommit `{commit}`\n\n')
        for service, image in plan['images'].items():
            if (service == 'client-app') == (args.phase == 'client'):
                summary.write(f'- {service} — `{image}`\n')
        summary.write(f'\nPlan SHA-256 `{sha(raw)}`\n')


if __name__ == '__main__':
    try:
        main()
    except ReleaseError as error:
        raise SystemExit(str(error)) from None
