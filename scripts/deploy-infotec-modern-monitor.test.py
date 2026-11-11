import hashlib
import importlib.util
import json
import pathlib
import tempfile
import types
import unittest
from unittest import mock


spec = importlib.util.spec_from_file_location('deployment', pathlib.Path(__file__).with_name('deploy-infotec-modern-monitor.py'))
deployment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deployment)


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name) / 'dist'
        self.stage = pathlib.Path(self.temp.name) / 'stage'
        self.old = {}
        files = {}
        for index, name in enumerate(deployment.FILES):
            before = None if name.endswith('monitor-access.js') else f'old {index}\n'.encode()
            after = f'new {index}\n'.encode()
            if before is not None:
                target = self.root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(before)
            staged = self.stage / 'payload' / name
            staged.parent.mkdir(parents=True, exist_ok=True)
            staged.write_bytes(after)
            self.old[name] = before
            files[name] = {'before': None if before is None else deployment.sha(before), 'after': deployment.sha(after)}
        raw = (json.dumps({'operation': 'INF-20261111-003-infotec-production-modern-monitor', 'files': files}) + '\n').encode()
        (self.stage / 'manifest.json').write_bytes(raw)
        self.pin = hashlib.sha256(raw).hexdigest()
        for patch in [mock.patch.object(deployment, 'ROOT', self.root), mock.patch.object(deployment, 'STAGE', self.stage), mock.patch.object(deployment.os, 'uname', return_value=types.SimpleNamespace(nodename='srv733293'), create=True), mock.patch.object(deployment.os, 'getuid', return_value=1003, create=True), mock.patch.object(deployment.subprocess, 'run')]:
            patch.start()
            self.addCleanup(patch.stop)

    def run_mode(self, mode):
        with mock.patch.object(deployment.sys, 'argv', ['deploy.py', mode, self.pin]):
            deployment.main()

    def assert_before(self):
        for name, expected in self.old.items():
            self.assertEqual(deployment.read(self.root / name), expected)

    def test_check_is_read_only_and_apply_rollback_preserves_baseline(self):
        self.run_mode('--check-reviewed')
        self.assert_before()
        self.assertFalse((self.stage / 'before').exists())
        self.run_mode('--apply-reviewed')
        for name in deployment.FILES:
            self.assertEqual((self.root / name).read_bytes(), (self.stage / 'payload' / name).read_bytes())
        self.assertFalse(json.loads((self.stage / 'receipt.json').read_text())['restartPerformed'])
        self.run_mode('--rollback-reviewed')
        self.assert_before()

    def test_target_drift_prevents_any_publication(self):
        (self.root / deployment.FILES[1]).write_bytes(b'concurrent hotfix')
        with self.assertRaisesRegex(RuntimeError, 'DEPLOYED_ARTIFACT_CHANGED'):
            self.run_mode('--apply-reviewed')
        self.assertFalse((self.stage / 'before').exists())
        self.assertEqual((self.root / deployment.FILES[0]).read_bytes(), self.old[deployment.FILES[0]])

    def test_partial_publication_can_be_rolled_back(self):
        original = deployment.publish
        count = 0

        def interrupted(file, data):
            nonlocal count
            count += 1
            if count == 3:
                raise RuntimeError('SIMULATED_WRITE_FAILURE')
            original(file, data)

        with mock.patch.object(deployment, 'publish', side_effect=interrupted):
            with self.assertRaisesRegex(RuntimeError, 'SIMULATED_WRITE_FAILURE'):
                self.run_mode('--apply-reviewed')
        self.run_mode('--rollback-reviewed')
        self.assert_before()

    def test_rollback_preserves_concurrent_hotfix(self):
        self.run_mode('--apply-reviewed')
        (self.root / deployment.FILES[1]).write_bytes(b'concurrent hotfix')
        with self.assertRaisesRegex(RuntimeError, 'ROLLBACK_TARGET_CHANGED'):
            self.run_mode('--rollback-reviewed')
        self.assertEqual((self.root / deployment.FILES[0]).read_bytes(), (self.stage / 'payload' / deployment.FILES[0]).read_bytes())


if __name__ == '__main__':
    unittest.main()
