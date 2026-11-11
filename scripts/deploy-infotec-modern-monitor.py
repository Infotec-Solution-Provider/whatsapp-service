"""Reviewed six-file publication only; the coordinator controls the PM2 restart."""
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path('/home/inpulse/htdocs/inpulse.infotecrs.inf.br/whatsapp/dist')
STAGE = pathlib.Path('/home/inpulse/infotec-production-20261111/backend-modern-monitor')
NODE = '/home/inpulse/.nvm/versions/node/v22.14.0/bin/node'
FILES = (
    'controllers/monitor.controller.js',
    'controllers/parameters.controller.js',
    'services/odim-modern-monitor.service.js',
    'services/odim-modern-monitor/monitor-search.js',
    'services/odim-modern-monitor/monitor-summary.js',
    'services/odim-modern-monitor/monitor-access.js',
)


def gate(ok, code):
    if not ok:
        raise RuntimeError(code)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def no_links(file):
    for component in [*reversed(file.parents), file]:
        gate(not component.is_symlink(), 'SYMLINK_REJECTED')


def read(file):
    no_links(file)
    return file.read_bytes() if file.exists() else None


def exclusive(file, data):
    no_links(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def digest(file):
    data = read(file)
    return None if data is None else sha(data)


def publish(file, data):
    pending = file.with_name(file.name + '.infotec-next')
    exclusive(pending, data)
    os.chmod(pending, 0o640)
    os.replace(pending, file)


def main():
    gate(os.uname().nodename == 'srv733293' and os.getuid() == 1003, 'HOST_OWNER_REQUIRED')
    gate(len(sys.argv) == 3 and sys.argv[1] in ('--check-reviewed', '--apply-reviewed', '--rollback-reviewed'), 'REVIEWED_MODE_REQUIRED')
    raw = read(STAGE / 'manifest.json')
    gate(raw is not None and sha(raw) == sys.argv[2], 'MANIFEST_PIN_FAILED')
    manifest = json.loads(raw)
    gate(manifest['operation'] == 'INF-20261111-003-infotec-production-modern-monitor', 'OPERATION_MISMATCH')
    gate(set(manifest['files']) == set(FILES), 'ARTIFACT_ALLOWLIST_CHANGED')
    for entry in manifest['files'].values():
        gate(set(entry) == {'before', 'after'}, 'INVALID_FILE_ENTRY')
        gate(re.fullmatch('[a-f0-9]{64}', entry['after']) is not None, 'INVALID_AFTER_HASH')
        gate(entry['before'] is None or re.fullmatch('[a-f0-9]{64}', entry['before']) is not None, 'INVALID_BEFORE_HASH')
    mode = sys.argv[1]
    backup = STAGE / 'before'
    source = {}
    prior = {}
    for name in FILES:
        entry = manifest['files'][name]
        if mode == '--rollback-reviewed':
            gate(backup.is_dir(), 'BACKUP_REQUIRED')
            prior[name] = read(backup / name)
            gate((None if prior[name] is None else sha(prior[name])) == entry['before'], 'BACKUP_CHANGED')
            gate(digest(ROOT / name) in (entry['before'], entry['after']), 'ROLLBACK_TARGET_CHANGED')
        else:
            source[name] = read(STAGE / 'payload' / name)
            gate(source[name] is not None and sha(source[name]) == entry['after'], 'STAGED_ARTIFACT_CHANGED')
            prior[name] = read(ROOT / name)
            gate((None if prior[name] is None else sha(prior[name])) == entry['before'], 'DEPLOYED_ARTIFACT_CHANGED')
            subprocess.run([NODE, '--check', str(STAGE / 'payload' / name)], check=True, capture_output=True)
    if mode == '--check-reviewed':
        print(json.dumps({'state': 'PREFLIGHT_VERIFIED', 'files': len(FILES), 'restartPerformed': False}))
        return
    lock = STAGE / 'publication-lock'
    lock.mkdir(mode=0o700)
    try:
        if mode == '--apply-reviewed':
            gate(not backup.exists(), 'PRESERVE_EXISTING_BACKUP')
            backup.mkdir(mode=0o700)
            exclusive(STAGE / 'intent.json', (json.dumps(manifest) + '\n').encode())
            for name, data in prior.items():
                if data is not None:
                    exclusive(backup / name, data)
            for name in FILES:
                gate(digest(ROOT / name) == manifest['files'][name]['before'], 'DEPLOYED_ARTIFACT_CHANGED_DURING_APPLY')
                publish(ROOT / name, source[name])
            gate(all(digest(ROOT / name) == manifest['files'][name]['after'] for name in FILES), 'PUBLISHED_HASH_MISMATCH')
            state = 'PUBLISHED_VERIFIED_RESTART_PENDING'
            receipt = 'receipt.json'
        else:
            for name in FILES:
                current = digest(ROOT / name)
                entry = manifest['files'][name]
                gate(current in (entry['before'], entry['after']), 'ROLLBACK_TARGET_CHANGED_DURING_APPLY')
                if current == entry['before']:
                    continue
                if prior[name] is None:
                    (ROOT / name).unlink()
                else:
                    publish(ROOT / name, prior[name])
            gate(all(digest(ROOT / name) == manifest['files'][name]['before'] for name in FILES), 'ROLLBACK_HASH_MISMATCH')
            state = 'ROLLED_BACK_VERIFIED_RESTART_PENDING'
            receipt = 'rollback-receipt.json'
        result = {'state': state, 'manifestSha256': sys.argv[2], 'files': len(FILES), 'restartPerformed': False, 'restartRequired': 'whatsapp', 'databaseWritten': False}
        exclusive(STAGE / receipt, (json.dumps(result) + '\n').encode())
        print(json.dumps(result))
    finally:
        lock.rmdir()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'ok': False, 'code': str(error) if isinstance(error, RuntimeError) else 'INFOTEC_BACKEND_PUBLICATION_FAILED', 'automaticRetry': False, 'restartPerformed': False}))
        sys.exit(1)
