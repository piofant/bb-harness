"""Version-guarded BB active work reconnect grace; no heartbeat/lease changes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time

# bb <=0.44: DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS; bb 0.46: HOST_RECONNECT_GRACE_MS.
VARIANTS = (
    (b'DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS = LEASE_TIMEOUT_MS;',
     b'DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS = 600000;'),
    (b'HOST_RECONNECT_GRACE_MS = LEASE_TIMEOUT_MS;',
     b'HOST_RECONNECT_GRACE_MS = 600000;'),
)


def atomic_replace(path, content):
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temp = Path(handle.name)
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())
    try:
        temp.chmod(mode)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def apply(source, state):
    content = source.read_bytes()
    matches = [(b, a) for b, a in VARIANTS
               if (content.count(b), content.count(a)) in ((1, 0), (0, 1))]
    if len(matches) != 1:
        raise ValueError('unknown_or_ambiguous_bb_bundle')
    BEFORE, AFTER = matches[0]
    old = content.count(BEFORE)
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    original_hash = hashlib.sha256(content).hexdigest()
    if old:
        backup = state / ('original-' + original_hash + '.js')
        if not backup.exists():
            atomic_replace(backup, content)
        elif backup.read_bytes() != content:
            raise ValueError('backup_mismatch')
        atomic_replace(source, content.replace(BEFORE, AFTER))
    receipt = dict(state='patched' if old else 'already_patched',
                   source=str(source), sha256=hashlib.sha256(source.read_bytes()).hexdigest(),
                   active_work_grace_ms=600000, checked_at=time.time())
    atomic_replace(state / 'status.json', (json.dumps(receipt) + '\n').encode())
    return receipt


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', required=True, type=Path)
    parser.add_argument('--state-dir', required=True, type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(apply(args.source, args.state_dir)))
    except (OSError, ValueError) as exc:
        args.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        receipt = dict(state='refused', error=type(exc).__name__, checked_at=time.time())
        atomic_replace(args.state_dir / 'status.json', (json.dumps(receipt) + '\n').encode())
        print(json.dumps(receipt))
        raise SystemExit(1)


if __name__ == '__main__':
    main()
