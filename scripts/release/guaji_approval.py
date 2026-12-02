"""Read a protected release plan directly from its active GitHub Actions run."""
from datetime import datetime
import hashlib
import io
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import zipfile

from release_gates import GitHub, REPO, REQUIRED, ReleaseError, SHA, require, image_packages


API = f'https://api.github.com/repos/{REPO}/'
ZIP_LIMIT = 65536
PLAN_LIMIT = 16384
FILES = {'guaji_rollout.py', 'release_gates.py', 'guaji_approval.py'}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ApprovalAPI(GitHub):
    def __init__(self, token):
        super().__init__(token)
        self.http = urllib.request.build_opener(NoRedirect())

    def api_request(self, path):
        req = urllib.request.Request(API + path, headers={'User-Agent': 'guaji-release',
                                                         'Accept': 'application/vnd.github+json'})
        req.add_unredirected_header('Authorization', 'Bearer ' + self.token)
        return req

    def get(self, path):
        with self.http.open(self.api_request(path), timeout=20) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
        require(len(raw) <= 4 * 1024 * 1024, 'github_metadata_too_large')
        return json.loads(raw)

    def download(self, artifact_id):
        req = self.api_request(f'actions/artifacts/{artifact_id}/zip')
        try:
            response = self.http.open(req, timeout=20)
        except urllib.error.HTTPError as error:
            with error:
                require(error.code == 302, 'artifact_download_failed')
                location = error.headers.get('Location', '')
            dest = urllib.parse.urlsplit(location)
            require(dest.scheme == 'https' and dest.hostname and not dest.username and not dest.password
                    and dest.port in (None, 443) and not dest.fragment, 'invalid_artifact_redirect')
            # GitHub signs its storage URL. Open a fresh request without credentials or further redirects.
            response = self.http.open(urllib.request.Request(location), timeout=20)
        with response:
            data = response.read(ZIP_LIMIT + 1)
        require(len(data) <= ZIP_LIMIT, 'artifact_too_large')
        return data


def plan_job(gh, run, attempt):
    """A deploy-only rerun inherits the most recent successful plan producer."""
    jobs = []
    page = 1
    while True:
        batch = gh.get(f"actions/runs/{run['id']}/jobs?filter=all&per_page=100&page={page}")['jobs']
        jobs.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    jobs = [j for j in jobs if j['run_id'] == run['id'] and j['head_sha'] == run['head_sha']]
    deploys = [j for j in jobs if j['name'] == 'deploy' and j['run_attempt'] == attempt]
    require(len(deploys) == 1 and deploys[0]['status'] == 'in_progress', 'deploy_job_not_active')
    plans = [j for j in jobs if j['name'] == 'plan' and 0 < j['run_attempt'] <= attempt]
    require(plans, 'plan_producer_missing')
    plans.sort(key=lambda job: job['run_attempt'], reverse=True)
    require(len({job['run_attempt'] for job in plans}) == len(plans), 'ambiguous_plan_jobs')
    # GitHub copies successful jobs into partial reruns with a new job ID and
    # attempt number, but preserves their original execution times.
    latest = plans[0]
    for job in plans:
        require(job['status'] == 'completed' and job['conclusion'] == 'success',
                'plan_producer_not_successful')
        require((job['started_at'], job['completed_at']) == (latest['started_at'], latest['completed_at']),
                'plan_execution_mismatch')
        number = job['run_attempt']
        if number == 1:
            return number
        metadata = gh.get(f"actions/runs/{run['id']}/attempts/{number}")
        require(metadata['id'] == run['id'] and metadata['head_sha'] == run['head_sha']
                and metadata['run_attempt'] == number, 'plan_attempt_mismatch')
        if (datetime.fromisoformat(job['started_at'].replace('Z', '+00:00')) >=
                datetime.fromisoformat(metadata['run_started_at'].replace('Z', '+00:00'))):
            return number
    raise ReleaseError('plan_producer_missing')


def check_active_attempt(token, run_id, attempt, artifact):
    gh = ApprovalAPI(token)
    try:
        run = gh.get(f'actions/runs/{run_id}')
        require(run['run_attempt'] == int(attempt) and run['status'] == 'in_progress',
                'deploy_attempt_no_longer_active')
        require(f'release-plan-{plan_job(gh, run, int(attempt))}' == artifact, 'plan_producer_changed')
    except (OSError, ValueError, TypeError, KeyError):
        raise ReleaseError('active_attempt_unavailable') from None


def read_plan(archive, metadata, commit, phase):
    require(len(archive) == metadata['size_in_bytes'] and
            'sha256:' + hashlib.sha256(archive).hexdigest() == metadata['digest'], 'artifact_digest_mismatch')
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        require(bundle.namelist() == ['release-plan.json'], 'unexpected_artifact_members')
        info = bundle.infolist()[0]
        require(0 < info.file_size <= PLAN_LIMIT, 'plan_too_large')
        plan = json.loads(bundle.read(info))
    require(isinstance(plan, dict) and set(plan) == {'commit', 'phase', 'gates', 'images', 'host_files'}
            and plan['commit'] == commit and plan['phase'] == phase, 'plan_identity_mismatch')
    require(set(plan['gates']) == set(REQUIRED) and
            all(isinstance(pair, list) and len(pair) == 2 and all(type(n) is int and n > 0 for n in pair)
                for pair in plan['gates'].values()), 'invalid_plan_gates')
    packages = image_packages(phase)
    require(set(plan['images']) == set(packages) and set(plan['host_files']) == FILES, 'invalid_plan_targets')
    for service, package in packages.items():
        require(re.fullmatch(re.escape(f'ghcr.io/{REPO}/{package}@sha256:') + '[a-f0-9]{64}',
                             plan['images'][service]), 'invalid_plan_image')
    require(all(re.fullmatch('[a-f0-9]{64}', value) for value in plan['host_files'].values()),
            'invalid_host_file_hash')
    return plan


def obtain_plan(token, run_id, attempt, artifact, phase):
    require(re.fullmatch('[1-9][0-9]{0,18}', run_id) and re.fullmatch('[1-9][0-9]{0,8}', attempt)
            and re.fullmatch('release-plan-[1-9][0-9]{0,8}', artifact)
            and phase in ('backend', 'client') and token, 'invalid_release_request')
    gh = ApprovalAPI(token)
    path = f'actions/runs/{run_id}'
    try:
        run = gh.get(path)
        commit = run['head_sha']
        require(run['id'] == int(run_id) and run['run_attempt'] == int(attempt) and
                run['event'] == 'workflow_dispatch' and run['path'] == '.github/workflows/deploy.yml'
                and run['head_branch'] == 'master' and run['repository']['full_name'] == REPO
                and run['head_repository']['full_name'] == REPO and SHA.fullmatch(commit)
                and run['status'] == 'in_progress' and run['display_title'].strip() == f'guaji-1 {phase}',
                'untrusted_workflow_run')
        require(gh.approval_configured(), 'production_reviewers_missing')
        reviews = gh.get(path + '/approvals')
        require(any(r.get('state') == 'approved' and r.get('user', {}).get('login')
                    and any(env.get('name') == 'production' for env in r['environments'])
                    for r in reviews), 'production_approval_missing')
        producer = plan_job(gh, run, int(attempt))
        require(artifact == f'release-plan-{producer}', 'wrong_plan_attempt')
        result = gh.get(path + '/artifacts?name=' + artifact + '&per_page=2')
        require(result['total_count'] == 1 and len(result['artifacts']) == 1, 'approval_artifact_missing')
        metadata = result['artifacts'][0]
        origin = metadata['workflow_run']
        require(metadata['name'] == artifact and metadata['expired'] is False and
                type(metadata['id']) is int and metadata['id'] > 0 and 0 < metadata['size_in_bytes'] <= ZIP_LIMIT
                and origin['id'] == run['id'] and origin['head_sha'] == commit and origin['head_branch'] == 'master'
                and origin['repository_id'] == run['repository']['id'] == origin['head_repository_id'],
                'untrusted_artifact')
        plan = read_plan(gh.download(metadata['id']), metadata, commit, phase)
        require(gh.gates(commit) == plan['gates'], 'candidate_or_checks_changed')
        actor = run['actor']['login']
        require(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9-]*(?:\[bot\])?', actor), 'invalid_actor')
        return plan, actor
    except ReleaseError:
        raise
    except (OSError, ValueError, TypeError, KeyError, AttributeError, zipfile.BadZipFile, RuntimeError):
        # Transport/ZIP exceptions can contain signed storage URLs. Surface only this fixed code.
        raise ReleaseError('approval_evidence_unavailable') from None
