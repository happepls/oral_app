"""Apply a reviewed digest plan on guaji-1 using its existing production Compose files."""
import base64
import fcntl
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import subprocess
import sys
import tempfile

from guaji_approval import obtain_plan, check_active_attempt
from release_gates import BACKENDS, GitHub, ReleaseError, host_files, image_packages


CLIENT = "client-app"
SERVICES = (*BACKENDS, CLIENT)
IMAGE_ROOT = "ghcr.io/happepls/oral_app/"
AUDIO = "ai-audio-flash-service"
SG_HOST = "ws-apadg96g31j9nnwh.ap-southeast-1.maas.aliyuncs.com"
SG_WS = f"wss://{SG_HOST}/api-ws/v1/realtime"
DOCKER = ["sudo", "-n", "docker"]
NGINX_CONFIG = "/etc/nginx/nginx.conf"
CLIENT_LEGACY_MOUNT = "./source/client/client.nginx.conf:/etc/nginx/nginx.conf:ro"
COMPOSE = [*DOCKER, "compose",
           "--env-file", ".env", "--env-file", "source-settings.env", "--env-file", "providers.env",
           "--env-file", "stripe-live.env", "--env-file", "notification-live.env",
           "-f", "compose.yaml", "-f", "compose.app.yaml", "-f", "compose.production.yaml", "--profile", "ai"]


def validate(plan):
    if not re.fullmatch("[0-9a-f]{40}", plan["commit"]) or set(plan["images"]) != set(image_packages(plan["phase"])):
        raise ValueError("invalid release identity or service set")
    for service, ref in plan["images"].items():
        image = image_packages(plan["phase"])[service]
        if not re.fullmatch(re.escape(IMAGE_ROOT + image) + r"@sha256:[0-9a-f]{64}", ref):
            raise ValueError("expected a service-specific image digest")
    if plan["images"][AUDIO] != plan["images"]["ai-omni-service"]:
        raise ValueError("Audio and Omni must share the approved adapter image")


def add_audio_service(source, ref):
    """Bootstrap the companion in the private host file only within an approved rollout."""
    if source.count("\nservices:\n") + int(source.startswith("services:\n")) != 1:
        raise ValueError("unexpected Compose services layout")
    service = (f"  {AUDIO}:\n    image: {ref}\n    extends: ai-omni-service\n"
               f'    environment:\n      AUDIO_FLASH_ADAPTER: "true"\n      AUDIO_FLASH_PROVIDER_WS_URL: "{SG_WS}"\n')
    updated = re.sub(r"^services:\n", lambda m: m.group() + service, source, count=1, flags=re.M)
    pattern = r"(^  comms-service:\n(?:    [^\n]*\n|\s*\n)*?    environment:\n)"
    env = ('      AUDIO_FLASH_WS_URL: "ws://ai-audio-flash-service:8082/stream"\n'
           '      AUDIO_FLASH_ALLOW_OVERRIDE: "false"\n'
           '      AUDIO_FLASH_PERCENT: "${GUAJI_AUDIO_PERCENT:-10}"\n')
    updated, count = re.subn(pattern, lambda m: m.group() + env, updated, count=1, flags=re.M)
    if count != 1:
        raise ValueError("unexpected comms environment layout")
    return updated


def check_audio_config(services):
    env = services[AUDIO]["environment"]
    omni = services["ai-omni-service"]["environment"]
    comms = services["comms-service"]["environment"]
    if (env.get("AUDIO_FLASH_ADAPTER") != "true" or env.get("AUDIO_FLASH_PROVIDER_WS_URL") != SG_WS
            or not env.get("DASHSCOPE_API_KEY") or services[AUDIO].get("ports")
            or omni.get("AUDIO_FLASH_ADAPTER", "false") != "false" or omni.get("DASHSCOPE_WS_URL") != SG_WS
            or omni.get("DASHSCOPE_HTTP_BASE", "").rstrip("/") != f"https://{SG_HOST}"
            or env["DASHSCOPE_API_KEY"] != omni.get("DASHSCOPE_API_KEY")
            or comms.get("AUDIO_FLASH_WS_URL") != "ws://ai-audio-flash-service:8082/stream"
            or comms.get("AUDIO_FLASH_ALLOW_OVERRIDE") != "false"
            or not re.fullmatch(r"100|[1-9]?[0-9]", comms.get("AUDIO_FLASH_PERCENT", ""))):
        raise RuntimeError("invalid Singapore Audio rollout configuration")


def pin_images(source, refs):
    """Pin service images and retire the old client's nginx bind on its first update."""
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
        elif service == CLIENT and CLIENT in refs and line.rstrip() == "      - " + CLIENT_LEGACY_MOUNT:
            # Keep any adjacent mounts. Remove the volumes key only if this
            # was its sole list entry; leave unrelated stanzas byte-for-byte.
            before = next(i for i in range(index - 1, -1, -1)
                          if lines[i].strip() and not lines[i].lstrip().startswith("#"))
            after = next((item for item in lines[index + 1:]
                          if item.strip() and not item.lstrip().startswith("#")), "")
            if lines[before].rstrip() == "    volumes:" and not after.startswith("      "):
                lines[before] = ""
            lines[index] = ""
        elif service in refs and re.fullmatch(r"    image: [^\s#]+\s*", line):
            if service in seen:
                raise ValueError("duplicate image entry")
            seen.add(service)
            lines[index] = f"    image: {refs[service]}\n"
    if seen != set(refs):
        raise ValueError("unexpected host Compose image layout")
    return "".join(lines)


def check_mounts(service, spec):
    # A healthy container can still serve an old bundle or process mounted JS.
    # The host-managed public asset permissions hook is outside these paths.
    if service in ("api-gateway", CLIENT):
        protected = ("/etc/nginx", "/usr/share/nginx/html")
    else:
        protected = ("/usr/src/app", "/app")
    for mount in spec.get("volumes", []):
        target = PurePosixPath(mount["target"])
        for item in protected:
            path = PurePosixPath(item)
            if target == path or target in path.parents or path in target.parents:
                raise RuntimeError(f"{service} mount masks released application files")


def nginx_hash(command):
    checksum = output(*command, "sha256sum", NGINX_CONFIG).split()
    if len(checksum) != 2 or not re.fullmatch("[0-9a-f]{64}", checksum[0]) or checksum[1] != NGINX_CONFIG:
        raise RuntimeError("could not verify nginx configuration")
    return checksum[0]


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
    config = json.loads(output(*COMPOSE, "config", "--format", "json"))["services"]
    bootstrap = phase == "backend" and AUDIO not in config
    source = add_audio_service(original, refs[AUDIO]) if bootstrap else original
    candidate = pin_images(source, {s: refs[s] for s in selected})
    if phase == "client":
        for service in BACKENDS:
            if config[service]["image"] != refs[service] or running(service) != [image_id(refs[service]), "running", "healthy"]:
                raise RuntimeError("client requires verified running backend digests")

    previous = {}
    for service in selected:
        if bootstrap and service == AUDIO:
            previous[service] = None
            continue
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
        # The original client image may need its host-mounted nginx config.
        # Keep the exact pre-rollout source privately beside its image receipt.
        original_path = Path(receipt.name).with_suffix(".yaml")
        with os.fdopen(os.open(original_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as backup:
            backup.write(original)
    print("Rollback images", json.dumps(previous, sort_keys=True), flush=True)

    nginx_images = {}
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
            if service in ("api-gateway", CLIENT):
                nginx_images[service] = nginx_hash([
                    *DOCKER, "run", "--rm", "--network", "none", "--entrypoint", "", ref,
                ])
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
        check_audio_config(effective)
        for service in selected:
            if effective[service]["image"] != refs[service]:
                raise RuntimeError("production Compose overrides approved image")
            check_mounts(service, effective[service])
        for service in selected:
            check_candidate()
            started.append(service)
            subprocess.run([*up, service], check=True)
            if running(service) != [image_id(refs[service]), "running", "healthy"]:
                raise RuntimeError("candidate is unhealthy or has unexpected image")
            if service in nginx_images:
                if nginx_hash([*COMPOSE, "exec", "-T", service]) != nginx_images[service]:
                    raise RuntimeError(f"{service} nginx configuration differs from the approved image")
        if "api-gateway" in started:
            # nginx resolves the client's literal api-gateway upstream on reload.
            check_candidate()
            subprocess.run([*COMPOSE, "exec", "-T", CLIENT, "nginx", "-s", "reload"], check=True)
        subprocess.run(["curl", "--fail", "--silent", "--show-error", "--output", "/dev/null",
                        "--retry", "3", "--retry-connrefused", "--max-time", "15",
                        "https://guajiguaji.top/api/users/health"], check=True)
        check_candidate()
    except BaseException:
        try:
            if bootstrap and AUDIO in started:
                started.remove(AUDIO)
                subprocess.run([*COMPOSE, "rm", "--stop", "--force", AUDIO], check=True)
        finally:
            atomic_write(app, original)
            if started:
                subprocess.run([*up, *started], check=True)
        if started:
            for service in started:
                if running(service) != [previous[service]["id"], "running", "healthy"]:
                    raise RuntimeError("rollback requires operator verification")
            if "api-gateway" in started:
                subprocess.run([*COMPOSE, "exec", "-T", CLIENT, "nginx", "-s", "reload"], check=True)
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
