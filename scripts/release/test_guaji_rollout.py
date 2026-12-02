import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import guaji_rollout as host


class GuajiRolloutTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(directory.name)
        self.app = Path("compose.app.yaml")
        self.original = "services:\n" + "".join(
            f"  {s}:\n    image: old/{s}:pinned\n    mem_limit: 128m\n" for s in host.SERVICES)
        self.app.write_text(self.original)
        self.refs = {s: host.IMAGE_ROOT + package + "@sha256:" + "a" * 64
                     for s, package in host.image_packages("backend").items()}
        self.plan = {"commit": "b" * 40, "phase": "backend", "images": self.refs, "gates": {"ci.yml": [11, 1]}}
        self.up = []
        self.reloads = []
        self.stale_nginx = None
        self.started = {s: f"old/{s}:pinned" for s in host.SERVICES}

    def config(self):
        lines = self.app.read_text().splitlines()
        specs = {line.strip()[:-1]: {"image": lines[i + 1].split("image: ")[1], "environment": {}}
                for i, line in enumerate(lines) if line.startswith("  ") and not line.startswith("   ")
                and line.strip().endswith(":")}
        specs["ai-omni-service"]["environment"] = {"DASHSCOPE_API_KEY": "fixture", "DASHSCOPE_WS_URL": host.SG_WS,
                                                   "DASHSCOPE_HTTP_BASE": "https://" + host.SG_HOST}
        if host.AUDIO in specs:
            specs[host.AUDIO]["environment"] = {"AUDIO_FLASH_ADAPTER": "true", "DASHSCOPE_API_KEY": "fixture",
                                                "AUDIO_FLASH_PROVIDER_WS_URL": host.SG_WS}
            specs["comms-service"]["environment"] = {"AUDIO_FLASH_WS_URL": "ws://ai-audio-flash-service:8082/stream",
                                                     "AUDIO_FLASH_ALLOW_OVERRIDE": "false", "AUDIO_FLASH_PERCENT": "10"}
        return specs

    def output(self, *cmd):
        if "sha256sum" in cmd:
            stale = self.stale_nginx in cmd and "exec" in cmd
            return ("c" if stale else "d") * 64 + "  " + host.NGINX_CONFIG
        if "config" in cmd:
            return json.dumps({"services": self.config()})
        if "inspect" in cmd:
            return self.plan["commit"]
        self.fail("unexpected command")

    def invoke(self, fail_service=None, gate_responses=None, check_attempt=lambda: None):
        def run(cmd, **opts):
            if "reload" in cmd:
                self.reloads.append(cmd)
            if "rm" in cmd:
                del self.started[cmd[-1]]
            if "up" in cmd:
                services = cmd[cmd.index("150") + 1:]
                self.up.append(services)
                for service in services:
                    self.started[service] = self.config()[service]["image"]
                    if service == fail_service and self.started[service] == self.refs[service]:
                        raise subprocess.CalledProcessError(1, cmd)

        with patch.object(host, "output", self.output), patch.object(host, "image_id", lambda ref: ref), \
             patch.object(host, "running", lambda s: [self.started[s], "running", "healthy"]), \
             patch.object(subprocess, "run", run), contextlib.redirect_stdout(io.StringIO()), \
             patch.object(host.GitHub, "gates", side_effect=gate_responses, return_value=self.plan["gates"]):
            host.rollout(self.plan, self.plan["phase"], "runner", "synthetic-token", check_attempt)

    def test_backend_preserves_client_and_previous_image_identifiers(self):
        self.invoke()
        self.assertEqual([[s] for s in host.BACKENDS], self.up)
        self.assertEqual(set(host.BACKENDS), {
            "workflow-service", "ai-omni-service", "user-service", "history-analytics-service",
            "conversation-service", "media-processing-service", "comms-service",
            "developer-api-service", "api-gateway", host.AUDIO,
        })
        self.assertEqual(1, len(self.reloads))
        self.assertEqual("old/client-app:pinned", self.config()[host.CLIENT]["image"])
        receipt, = Path("release-history").glob("*.json")
        self.assertEqual("old/user-service:pinned", json.loads(receipt.read_text())["user-service"]["id"])
        self.assertEqual(self.original, receipt.with_suffix(".yaml").read_text())
        self.assertEqual(0o600, receipt.with_suffix(".yaml").stat().st_mode & 0o777)

    def test_failure_mid_release_restores_only_attempted_services(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.invoke(host.BACKENDS[1])
        self.assertEqual(self.original, self.app.read_text())
        self.assertEqual(list(host.BACKENDS[:2]), self.up[-1])
        self.assertTrue(all(ref.startswith("old/") for ref in self.started.values()))

    def test_first_rollout_removes_only_new_companion_on_rollback(self):
        self.original = self.original.replace(
            f"  {host.AUDIO}:\n    image: old/{host.AUDIO}:pinned\n    mem_limit: 128m\n", ""
        ).replace("    image: old/comms-service:pinned\n",
                  "    image: old/comms-service:pinned\n    environment:\n      PORT: '8080'\n")
        self.app.write_text(self.original)
        del self.started[host.AUDIO]
        with self.assertRaises(subprocess.CalledProcessError):
            self.invoke("comms-service")
        self.assertEqual(self.original, self.app.read_text())
        self.assertNotIn(host.AUDIO, self.started)
        self.assertNotIn(host.AUDIO, self.up[-1])
        self.invoke()
        self.assertIn("extends: ai-omni-service", self.app.read_text())
        self.assertEqual(self.refs[host.AUDIO], self.started[host.AUDIO])

    def test_wrong_region_and_manual_overrides_block_rollout(self):
        for service, field, value in [(host.AUDIO, "AUDIO_FLASH_PROVIDER_WS_URL", "wss://dashscope.aliyuncs.com"),
                                     ("comms-service", "AUDIO_FLASH_ALLOW_OVERRIDE", "true"),
                                     ("comms-service", "AUDIO_FLASH_PERCENT", "101")]:
            specs = self.config()
            specs[service]["environment"][field] = value
            with self.assertRaisesRegex(RuntimeError, "Singapore"):
                host.check_audio_config(specs)

    def test_client_blocked_until_running_backends_match_approved_digests(self):
        self.plan["phase"] = "client"
        self.refs[host.CLIENT] = host.IMAGE_ROOT + "client@sha256:" + "a" * 64
        with self.assertRaisesRegex(RuntimeError, "running backend"):
            self.invoke()
        self.assertFalse(self.up)
        self.assertEqual(self.original, self.app.read_text())

    def test_changed_check_between_services_restores_the_first_backend(self):
        gates = self.plan["gates"]
        with self.assertRaisesRegex(RuntimeError, "check attempts changed"):
            self.invoke(gate_responses=[gates, gates, {"ci.yml": [11, 2]}])
        self.assertEqual(self.up, [[host.BACKENDS[0]], [host.BACKENDS[0]]])
        self.assertEqual(self.original, self.app.read_text())

    def test_cancelled_attempt_after_service_start_rolls_back(self):
        check = Mock(side_effect=[None, None, RuntimeError("deploy job cancelled")])
        with self.assertRaisesRegex(RuntimeError, "cancelled"):
            self.invoke(check_attempt=check)
        self.assertEqual(self.up, [[host.BACKENDS[0]], [host.BACKENDS[0]]])
        self.assertEqual(self.original, self.app.read_text())

    def test_rejects_image_from_another_package_and_unknown_compose_layout(self):
        self.refs["workflow-service"] = self.refs["ai-omni-service"]
        with self.assertRaises(ValueError):
            host.validate(self.plan)
        with self.assertRaises(ValueError):
            host.pin_images("services:\n  workflow-service:\n    extends: base\n",
                            {"workflow-service": self.refs["workflow-service"]})

    def test_client_retires_exact_legacy_bind_and_keeps_other_mounts(self):
        ref = {host.CLIENT: "candidate"}
        source = "services:\n  client-app:\n    image: old\n    volumes:\n      - " + host.CLIENT_LEGACY_MOUNT + "\n"
        updated = "services:\n  client-app:\n    image: candidate\n"
        self.assertEqual(updated, host.pin_images(source, ref))
        extra = "      - ./guaji-public-assets.sh:/docker-entrypoint.d/05-guaji-public-assets.sh:ro\n"
        self.assertEqual(updated + "    volumes:\n" + extra, host.pin_images(source + extra, ref))
        self.assertEqual(updated, host.pin_images(updated, ref))

    def test_rejects_effective_mounts_hiding_candidate_program_or_config(self):
        for service, target in ((host.CLIENT, "/etc/nginx/nginx.conf"), (host.CLIENT, "/usr/share/nginx"),
                                ("ai-omni-service", "/app/app"), ("user-service", "/usr/src/app")):
            with self.subTest(target=target), self.assertRaisesRegex(RuntimeError, "masks released"):
                host.check_mounts(service, {"volumes": [{"target": target}]})
        host.check_mounts(host.CLIENT, {"volumes": [{"target": "/docker-entrypoint.d/05-guaji-public-assets.sh"}]})

    def test_wrong_running_gateway_config_restores_images_and_reloads_client(self):
        self.stale_nginx = "api-gateway"
        with self.assertRaisesRegex(RuntimeError, "nginx configuration differs"):
            self.invoke()
        self.assertEqual(list(host.BACKENDS), self.up[-1])
        self.assertEqual(self.original, self.app.read_text())
        self.assertEqual(1, len(self.reloads))

    def test_client_hash_failure_restores_previously_mounted_nginx_and_old_image(self):
        self.original = host.pin_images(self.original, self.refs).replace(
            "    image: old/client-app:pinned\n",
            "    image: old/client-app:pinned\n    volumes:\n      - " + host.CLIENT_LEGACY_MOUNT + "\n")
        self.app.write_text(self.original)
        self.started.update(self.refs)
        self.plan["phase"] = "client"
        self.refs[host.CLIENT] = host.IMAGE_ROOT + "client@sha256:" + "a" * 64
        self.stale_nginx = host.CLIENT
        with self.assertRaisesRegex(RuntimeError, "nginx configuration differs"):
            self.invoke()
        self.assertEqual(self.up, [[host.CLIENT], [host.CLIENT]])
        self.assertEqual(self.original, self.app.read_text())
        self.assertEqual("old/client-app:pinned", self.started[host.CLIENT])
