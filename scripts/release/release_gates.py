"""Shared GitHub release gates and bounded HTTP requests."""
import json
import hashlib
from pathlib import Path
import re
import time
import urllib.error
import urllib.parse
import urllib.request

REPO = 'happepls/oral_app'
REQUIRED = ('ci.yml', 'docker.yml', 'security.yml', 'sdlc-checks.yml')
SHA = re.compile(r'^[0-9a-f]{40}$')
# Providers precede their realtime and HTTP callers. The gateway switches last.
BACKENDS = (
    "user-service", "history-analytics-service", "media-processing-service",
    "conversation-service", "workflow-service", "ai-omni-service",
    "ai-audio-flash-service", "comms-service", "developer-api-service", "api-gateway",
)


def image_packages(phase):
    result = {service: service for service in BACKENDS}
    result["ai-audio-flash-service"] = "ai-omni-service"
    if phase == "client":
        result["client-app"] = "client"
    return result


def host_files():
    directory = Path(__file__).resolve().parent
    return {name: hashlib.sha256((directory / name).read_bytes()).hexdigest()
            for name in ("guaji_rollout.py", "release_gates.py", "guaji_approval.py")}


class ReleaseError(RuntimeError):
    def __init__(self, reason, details=None):
        super().__init__(reason)
        self.details = details or {}


def require(condition, reason):
    if not condition:
        raise ReleaseError(reason)


def request(url, token=None, payload=None, headers=None):
    values = {'Accept': 'application/json', 'User-Agent': 'oral-app-release'}
    if token:
        values['Authorization'] = 'Bearer ' + token
    values.update(headers or {})
    if payload is not None:
        values['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=None if payload is None else json.dumps(payload).encode(), headers=values)
    # Retry reads only. A timed-out mutation may already have succeeded.
    read_only = payload is None or payload.get('query', '').lstrip().startswith('query')
    for attempt in range(3 if read_only else 1):
        try:
            with urllib.request.urlopen(req, timeout=20) as response:
                return response.read(), dict(response.headers)
        except (urllib.error.URLError, TimeoutError) as error:
            if not read_only or attempt == 2:
                raise ReleaseError('remote_request_failed') from error
            time.sleep(attempt + 1)


class GitHub:
    def __init__(self, token):
        self.token = token

    def get(self, path):
        body, _ = request('https://api.github.com/repos/' + REPO + '/' + path, self.token)
        return json.loads(body)

    def gates(self, commit):
        require(SHA.fullmatch(commit), 'invalid_commit')
        if self.get('git/ref/heads/master')['object']['sha'] != commit:
            return None
        runs = {}
        for workflow in REQUIRED:
            query = urllib.parse.urlencode({'branch': 'master', 'event': 'push', 'head_sha': commit, 'per_page': 100})
            candidates = self.get('actions/workflows/' + workflow + '/runs?' + query)['workflow_runs']
            candidates = [r for r in candidates if r['head_sha'] == commit and r['event'] == 'push'
                          and r['head_branch'] == 'master' and r['head_repository']['full_name'] == REPO]
            if not candidates:
                return None
            latest = max(candidates, key=lambda r: (r['created_at'], r['id']))
            if latest['status'] != 'completed' or latest['conclusion'] != 'success':
                return None
            runs[workflow] = [latest['id'], latest.get('run_attempt', 1)]
        return runs

    def approval_configured(self):
        rules = self.get('environments/production')['protection_rules']
        return any(r['type'] == 'required_reviewers' and r.get('reviewers') for r in rules)
