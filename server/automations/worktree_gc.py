#!/usr/bin/env python3
"""Уборка забытых git worktree: агенты bb заводят рабочие копии под задачи и не всегда их убирают.

  worktree_gc.py <репозиторий>... [--base origin/main] [--dry-run]

Копия удаляется, только когда выполнено всё: нет правок, неотслеживаемых и игнорируемых файлов (кроме
пересобираемых: node_modules, .venv, __pycache__, dist, build и т. п.), HEAD уже влит в
--base, путь не занят живым окружением bb (`bb environment list`), и копию не трогали MIN_IDLE_HOURS
(WORKTREE_GC_MIN_IDLE_HOURS, по умолчанию 24). Список окружений bb не получен — не удаляется ничего.
Ветки не удаляются: копию всегда можно вернуть `git worktree add <путь> <ветка>`.
Каждый запуск — строка JSON в ~/.local/state/worktree-gc/log.jsonl (пути и причины, без содержимого).
"""
import argparse
import datetime
import json
import os
import subprocess
import time
from pathlib import Path

STATE = Path(os.environ.get('WORKTREE_GC_STATE', Path.home() / '.local/state/worktree-gc'))
MIN_IDLE_HOURS = float(os.environ.get('WORKTREE_GC_MIN_IDLE_HOURS', 24))
# игнорируемое, что пересобирается само; остальное игнорируемое (.env, локальные данные) — повод оставить копию
REGENERABLE = {'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
               '.cache', 'dist', 'build', '.next', 'target', '.tox', 'coverage', '.turbo'}


def regenerable(path):
    """git сворачивает целиком игнорируемый каталог в одну строку «!! build/» — смотрим только на имя."""
    name = path.rstrip('/').rsplit('/', 1)[-1]
    return name in REGENERABLE or name.endswith(('.pyc', '.pyo'))


def git(repo, *args, check=True):
    return subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True, check=check, timeout=120)


def worktrees(repo):
    """→ [{'path', 'head', 'prunable'}] for every worktree except the main checkout."""
    out, cur = [], {}
    for line in git(repo, 'worktree', 'list', '--porcelain').stdout.splitlines() + ['']:
        if not line:
            if cur:
                out.append(cur)
            cur = {}
        elif line.startswith('worktree '):
            cur = {'path': line[9:], 'head': '', 'prunable': False}
        elif line.startswith('HEAD '):
            cur['head'] = line[5:]
        elif line.startswith('prunable'):
            cur['prunable'] = True
    main = str(Path(repo).resolve())
    return [w for w in out if str(Path(w['path']).resolve()) != main]


def last_touch(path):
    newest = 0.0
    for root, dirs, files in os.walk(path):
        dirs[:] = [d for d in dirs if d not in ('.git', 'node_modules', '.venv', '__pycache__')]
        for f in files:
            try:
                newest = max(newest, os.stat(os.path.join(root, f)).st_mtime)
            except OSError:
                pass
    return newest


def decide(repo, w, bb_paths, now, base='origin/main'):
    """→ None (remove) or a reason to keep."""
    p = w['path']
    if w['prunable'] or not os.path.isdir(p):
        return 'prunable'
    real = os.path.realpath(p)
    for bp in bb_paths:
        used = os.path.realpath(bp)
        if used == real or used.startswith(real.rstrip('/') + '/'):
            return 'used by bb'
    # --untracked-files=normal: настройка status.showUntrackedFiles=no не должна прятать файлы от уборки
    st = git(p, 'status', '--porcelain', '--ignored', '--untracked-files=normal', check=False)
    if st.returncode != 0:
        return 'git status failed'
    status = st.stdout.splitlines()
    if any(not s.startswith(('??', '!!')) for s in status):
        return 'uncommitted changes'
    if any(s.startswith('??') for s in status):
        return 'untracked files'
    if any(s.startswith('!!') and not regenerable(s[3:]) for s in status):
        return 'ignored files'
    if git(repo, 'merge-base', '--is-ancestor', w['head'], base, check=False).returncode != 0:
        return 'not merged'
    if now - last_touch(p) < MIN_IDLE_HOURS * 3600:
        return 'recently touched'
    return None


def bb_env_paths():
    try:
        d = json.loads(subprocess.run([os.environ.get('BB_CLI') or 'bb', 'environment', 'list', '--json'], capture_output=True, text=True,
                                      timeout=60, check=True).stdout)
    except Exception:
        return None                     # unknown → keep everything (fail safe)
    d = d if isinstance(d, list) else d.get('environments', [])
    return [e.get('path') for e in d if e.get('path') and (e.get('status') or e.get('state')) != 'destroyed']


def run(repo, dry=False, now=None, bb_paths=None, base='origin/main'):
    now = now or time.time()
    if '/' in base:  # удалённая ветка — сначала свежий fetch
        remote, branch = base.split('/', 1)
        git(repo, 'fetch', '-q', remote, branch, check=False)
    bb_paths = bb_env_paths() if bb_paths is None else bb_paths
    removed, kept, errors = [], [], []
    if bb_paths is None:
        return {'removed': [], 'kept': [], 'errors': [{'error': 'bb environment list failed — nothing removed'}]}
    for w in worktrees(repo):
        why = decide(repo, w, bb_paths, now, base)
        if why == 'prunable':
            continue
        if why:
            kept.append({'path': w['path'], 'reason': why})
            continue
        if dry:
            removed.append(w['path'])
            continue
        r = git(repo, 'worktree', 'remove', w['path'], check=False)
        (removed.append(w['path']) if r.returncode == 0
         else errors.append({'path': w['path'], 'error': r.stderr.strip()[:200]}))
    if not dry:
        git(repo, 'worktree', 'prune', check=False)
    return {'removed': removed, 'kept': kept, 'errors': errors}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('repos', nargs='+', help='репозитории, чьи worktree убирать')
    ap.add_argument('--base', default='origin/main', help='ветка, в которую копия должна быть влита')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()
    STATE.mkdir(parents=True, exist_ok=True)
    total = {}
    for repo in a.repos:
        t = time.time()
        res = run(repo, a.dry_run, base=a.base)
        res.update(repo=repo, dry_run=a.dry_run, duration_s=round(time.time() - t, 1),
                   at=datetime.datetime.now(datetime.timezone.utc).isoformat())
        with open(STATE / 'log.jsonl', 'a') as f:
            f.write(json.dumps(res, ensure_ascii=False) + '\n')
        total[repo] = {'removed': len(res['removed']), 'kept': len(res['kept']), 'errors': len(res['errors'])}
    print(json.dumps(total, ensure_ascii=False))


if __name__ == '__main__':
    main()
