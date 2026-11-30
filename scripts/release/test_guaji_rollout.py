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
        self.refs = {s: host.IMAGE_ROOT + ("client" if s == host.CLIENT else s)
                     + "@sha256:" + "a" * 64 for s in host.BACKENDS}
        self.plan = {"commit": "b" * 40, "phase": "backend", "images": self.refs, "gates": {"ci.yml": [11, 1]}}
        self.up = []
        self.started = {s: f"old/{s}:pinned" for s in host.SERVICES}

    def config(self):
        lines = self.app.read_text().splitlines()
        return {line.strip()[:-1]: {"image": lines[i + 1].split("image: ")[1], "environment": {}}
                for i, line in enumerate(lines) if line.startswith("  ") and line.strip().endswith(":")}

    def output(self, *cmd):
        if "config" in cmd:
            return json.dumps({"services": self.config()})
        if "inspect" in cmd:
            return self.plan["commit"]
        self.fail("unexpected command")

    def invoke(self, fail_service=None, gate_responses=None, check_attempt=lambda: None):
        def run(cmd, **opts):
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
        self.assertEqual("old/client-app:pinned", self.config()[host.CLIENT]["image"])
        receipt, = Path("release-history").glob("*.json")
        self.assertEqual("old/user-service:pinned", json.loads(receipt.read_text())["user-service"]["id"])

    def test_failure_mid_release_restores_only_attempted_services(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.invoke("ai-omni-service")
        self.assertEqual(self.original, self.app.read_text())
        self.assertEqual(list(host.BACKENDS[:2]), self.up[-1])
        self.assertTrue(all(ref.startswith("old/") for ref in self.started.values()))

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
        self.assertEqual(self.up, [["workflow-service"], ["workflow-service"]])
        self.assertEqual(self.original, self.app.read_text())

    def test_cancelled_attempt_after_service_start_rolls_back(self):
        check = Mock(side_effect=[None, None, RuntimeError("deploy job cancelled")])
        with self.assertRaisesRegex(RuntimeError, "cancelled"):
            self.invoke(check_attempt=check)
        self.assertEqual(self.up, [["workflow-service"], ["workflow-service"]])
        self.assertEqual(self.original, self.app.read_text())

    def test_rejects_image_from_another_package_and_unknown_compose_layout(self):
        self.refs["workflow-service"] = self.refs["ai-omni-service"]
        with self.assertRaises(ValueError):
            host.validate(self.plan)
        with self.assertRaises(ValueError):
            host.pin_images("services:\n  workflow-service:\n    extends: base\n",
                            {"workflow-service": self.refs["workflow-service"]})
