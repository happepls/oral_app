"""Apply a reviewed digest plan on guaji-1 using its existing production Compose files."""
import base64
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile

from guaji_approval import obtain_plan, check_active_attempt
from release_gates import GitHub, ReleaseError, host_files


BACKENDS = ("workflow-service", "ai-omni-service", "user-service")
CLIENT = "client-app"
SERVICES = (*BACKENDS, CLIENT)
IMAGE_ROOT = "ghcr.io/happepls/oral_app/"
DOCKER = ["sudo", "-n", "docker"]
COMPOSE = [*DOCKER, "compose",
           "--env-file", ".env", "--env-file", "source-settings.env", "--env-file", "providers.env",
           "--env-file", "stripe-live.env", "--env-file", "notification-live.env",
           "-f", "compose.yaml", "-f", "compose.app.yaml", "-f", "compose.production.yaml", "--profile", "ai"]


def validate(plan):
    if not re.fullmatch("[0-9a-f]{40}", plan["commit"]) or set(plan["images"]) != set(SERVICES):
        raise ValueError("invalid release identity or service set")
    for service, ref in plan["images"].items():
        image = "client" if service == CLIENT else service
        if not re.fullmatch(re.escape(IMAGE_ROOT + image) + r"@sha256:[0-9a-f]{64}", ref):
            raise ValueError("expected a service-specific image digest")


def pin_images(source, refs):
    """Edit only the explicit image scalar in the existing app service stanza."""
    lines = source.splitlines(keepends=True)
    section = service = None
    seen = set()
    for index, line in enumerate(lines):
        if re.match(r"^\w", line):
            section, service = line.strip(), None
        if section != "services:":
            continue
        match = re.fullmatch(r"  ([\w-]+):\s*", line)
        if match:
            service = match[1]
        elif service in refs and re.fullmatch(r"    image: [^\s#]+\s*", line):
            if service in seen:
                raise ValueError("duplicate image entry")
            seen.add(service)
            lines[index] = f"    image: {refs[service]}\n"
    if seen != set(refs):
        raise ValueError("unexpected host Compose image layout")
    return "".join(lines)


def output(*cmd):
    return subprocess.check_output(cmd, text=True).strip()


def image_id(ref):
    return output(*DOCKER, "image", "inspect", "--format", "{{.Id}}", ref)


def running(service):
    cid = output(*COMPOSE, "ps", "--all", "-q", service)
    fields = output(*DOCKER, "inspect", "--format",
                    "{{.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", cid)
    return fields.split()


def atomic_write(path, content):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            os.fchmod(stream.fileno(), path.stat().st_mode & 0o777)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def rollout(plan, phase, actor, token, check_attempt):
    validate(plan)
    if phase != plan["phase"] or phase not in ("backend", "client"):
        raise ValueError("release phase differs from the approved plan")
    refs = plan["images"]
    gh = GitHub(token)
    def check_candidate():
        if not plan.get("gates") or gh.gates(plan["commit"]) != plan["gates"]:
            raise RuntimeError("master or required check attempts changed during release")
        check_attempt()
    selected = BACKENDS if phase == "backend" else (CLIENT,)
    app = Path("compose.app.yaml")
    original = app.read_text()
    candidate = pin_images(original, {s: refs[s] for s in selected})
    config = json.loads(output(*COMPOSE, "config", "--format", "json"))["services"]
    if phase == "client":
        for service in BACKENDS:
            if config[service]["image"] != refs[service] or running(service) != [image_id(refs[service]), "running", "healthy"]:
                raise RuntimeError("client requires verified running backend digests")

    previous = {}
    for service in selected:
        ref = config[service]["image"]
        actual = running(service)[0]
        if image_id(ref) != actual:
            raise RuntimeError("configured rollback image differs from running image")
        previous[service] = {"image": ref, "id": actual}
    archive = Path("release-history")
    archive.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=archive, prefix=f"{plan['commit']}-{phase}-",
                                     suffix=".json", mode="w", delete=False) as receipt:
        json.dump(previous, receipt, sort_keys=True)
    print("Rollback images", json.dumps(previous, sort_keys=True), flush=True)

    with tempfile.TemporaryDirectory() as credentials:
        auth = base64.b64encode(f"{actor}:{token}".encode()).decode()
        Path(credentials, "config.json").write_text(json.dumps({"auths": {"ghcr.io": {"auth": auth}}}))
        for service in selected:
            ref = refs[service]
            subprocess.run([*DOCKER, "--config", credentials, "pull", "--quiet", ref], check=True)
            label = output(*DOCKER, "image", "inspect", "--format",
                           '{{index .Config.Labels "org.opencontainers.image.revision"}}', ref)
            if label != plan["commit"]:
                raise RuntimeError("pulled image revision differs from the approved commit")
    if phase == "client":
        google_id = config["user-service"]["environment"].get("GOOGLE_CLIENT_ID")
        if google_id:
            subprocess.run([*DOCKER, "run", "--rm", "--network", "none", "--entrypoint", "sh",
                            refs[CLIENT], "-ec", 'grep -Fql -- "$1" /usr/share/nginx/html/static/js/main.*.js',
                            "check-client-id", google_id], check=True)
    up = [*COMPOSE, "up", "-d", "--no-build", "--no-deps", "--pull", "never", "--wait", "--wait-timeout", "150"]
    if app.read_text() != original:
        raise RuntimeError("Compose changed while pulling images")
    check_candidate()
    atomic_write(app, candidate)
    started = []
    try:
        effective = json.loads(output(*COMPOSE, "config", "--format", "json"))["services"]
        for service in selected:
            if effective[service]["image"] != refs[service]:
                raise RuntimeError("production Compose overrides approved image")
        for service in selected:
            check_candidate()
            started.append(service)
            subprocess.run([*up, service], check=True)
            if running(service) != [image_id(refs[service]), "running", "healthy"]:
                raise RuntimeError("candidate is unhealthy or has unexpected image")
        subprocess.run(["curl", "--fail", "--silent", "--show-error", "--output", "/dev/null",
                        "--max-time", "15", "https://guajiguaji.top/api/users/health"], check=True)
        check_candidate()
    except BaseException:
        atomic_write(app, original)
        if started:
            subprocess.run([*up, *started], check=True)
            for service in started:
                if running(service) != [previous[service]["id"], "running", "healthy"]:
                    raise RuntimeError("rollback requires operator verification")
        raise
    print("Healthy approved images", json.dumps({s: refs[s] for s in selected}, sort_keys=True))


def main():
    command = re.fullmatch(r"guaji-release ([1-9][0-9]{0,17}) ([1-9][0-9]{0,6}) (release-plan-[1-9][0-9]{0,6}) (backend|client)",
                           os.environ.get("SSH_ORIGINAL_COMMAND", ""))
    if not command:
        raise SystemExit("only the approved guaji-release command is permitted")
    run_id, attempt, artifact, phase = command.groups()
    token = sys.stdin.buffer.readline(1025).strip()
    if not token or len(token) > 1024:
        raise SystemExit("ephemeral release credential required")
    token = token.decode("ascii")
    os.umask(0o077)
    os.chdir(Path.home() / "oral-app-migration")
    def interrupt(signum, frame):
        raise InterruptedError("release interrupted")
    signal.signal(signal.SIGHUP, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    plan, actor = obtain_plan(token, run_id, attempt, artifact, phase)
    if plan.get("host_files") != host_files():
        raise SystemExit("install the reviewed host release scripts before deploying")
    with open(".release.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rollout(plan, phase, actor, token, lambda: check_active_attempt(token, run_id, attempt, artifact))


if __name__ == "__main__":
    try:
        main()
    except ReleaseError as error:
        raise SystemExit(str(error)) from None
