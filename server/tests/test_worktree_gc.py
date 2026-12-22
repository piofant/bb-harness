import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'automations'))
import worktree_gc as gc  # noqa: E402


def sh(cwd, *cmd):
    subprocess.run(cmd, cwd=cwd, check=True, capture_output=True)


class GcTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.origin, self.repo = root / 'origin.git', root / 'repo'
        sh(root, 'git', 'init', '-q', '--bare', '-b', 'main', str(self.origin))
        sh(root, 'git', 'clone', '-q', str(self.origin), str(self.repo))
        for k, v in (('user.email', 't@t'), ('user.name', 't')):
            sh(self.repo, 'git', 'config', k, v)
        (self.repo / 'a.txt').write_text('a')
        sh(self.repo, 'git', 'add', '.'); sh(self.repo, 'git', 'commit', '-qm', 'a')
        sh(self.repo, 'git', 'push', '-q', 'origin', 'main')
        self.wts = root / 'wts'

    def tearDown(self):
        self.tmp.cleanup()

    def add(self, name, merged=True):
        p = self.wts / name
        sh(self.repo, 'git', 'worktree', 'add', '-q', str(p), '-b', name)
        if not merged:
            (p / f'{name}.txt').write_text('x')
            sh(p, 'git', 'add', '.'); sh(p, 'git', 'commit', '-qm', name)
        return str(p)

    def later(self):
        return time.time() + 2 * 86400

    def test_removes_only_clean_merged_idle_unused(self):
        clean = self.add('clean')
        dirty = self.add('dirty'); (Path(dirty) / 'a.txt').write_text('changed')
        untracked = self.add('untracked'); (Path(untracked) / 'new.txt').write_text('n')
        unmerged = self.add('unmerged', merged=False)
        used = self.add('used')
        res = gc.run(self.repo, now=self.later(), bb_paths=[used])
        self.assertEqual(res['removed'], [clean])
        reasons = {Path(k['path']).name: k['reason'] for k in res['kept']}
        self.assertEqual(reasons, {'dirty': 'uncommitted changes', 'untracked': 'untracked files',
                                   'unmerged': 'not merged', 'used': 'used by bb'})
        self.assertFalse(os.path.exists(clean))
        branches = subprocess.run(['git', '-C', str(self.repo), 'branch', '--list', 'clean'],
                                  capture_output=True, text=True).stdout
        self.assertIn('clean', branches)                                   # branch kept for restore

    def test_recently_touched_is_kept(self):
        self.add('fresh')
        res = gc.run(self.repo, now=time.time(), bb_paths=[])
        self.assertEqual(res['removed'], [])
        self.assertEqual(res['kept'][0]['reason'], 'recently touched')

    def test_dry_run_removes_nothing(self):
        p = self.add('clean')
        res = gc.run(self.repo, dry=True, now=self.later(), bb_paths=[])
        self.assertEqual(res['removed'], [p])
        self.assertTrue(os.path.exists(p))

    def test_unknown_bb_state_removes_nothing(self):
        p = self.add('clean')
        orig = gc.bb_env_paths
        gc.bb_env_paths = lambda: None
        try:
            res = gc.run(self.repo, now=self.later())
        finally:
            gc.bb_env_paths = orig
        self.assertEqual(res['removed'], [])
        self.assertTrue(os.path.exists(p))

    def test_custom_base_branch(self):
        p = self.add('feature', merged=False)
        res = gc.run(self.repo, now=self.later(), bb_paths=[])
        self.assertEqual(res['kept'][0]['reason'], 'not merged')
        sh(self.repo, 'git', 'branch', 'release', 'feature')            # влито в локальную release
        res = gc.run(self.repo, now=self.later(), bb_paths=[], base='release')
        self.assertEqual(res['removed'], [p])

    def test_ignored_files_are_kept_but_build_dirs_are_not(self):
        (self.repo / '.gitignore').write_text('.env\nnode_modules/\n')
        sh(self.repo, 'git', 'add', '.'); sh(self.repo, 'git', 'commit', '-qm', 'ignore')
        sh(self.repo, 'git', 'push', '-q', 'origin', 'main')
        secret = self.add('secret'); (Path(secret) / '.env').write_text('KEY=1')
        build = self.add('build'); (Path(build) / 'node_modules').mkdir(); (Path(build) / 'node_modules/x.js').write_text('x')
        res = gc.run(self.repo, now=self.later(), bb_paths=[])
        self.assertEqual(res['removed'], [build])
        self.assertEqual(res['kept'], [{'path': secret, 'reason': 'ignored files'}])
        self.assertTrue((Path(secret) / '.env').exists())

    def test_bb_path_through_symlink_counts_as_used(self):
        p = self.add('linked')
        link = Path(self.tmp.name) / 'link'
        link.symlink_to(p)
        res = gc.run(self.repo, now=self.later(), bb_paths=[str(link)])
        self.assertEqual(res['kept'], [{'path': p, 'reason': 'used by bb'}])

    def test_untracked_files_seen_even_when_status_hides_them(self):
        sh(self.repo, 'git', 'config', 'status.showUntrackedFiles', 'no')
        p = self.add('hidden'); (Path(p) / 'new.txt').write_text('n')
        res = gc.run(self.repo, now=self.later(), bb_paths=[])
        self.assertEqual(res['kept'], [{'path': p, 'reason': 'untracked files'}])

    def test_ignored_file_inside_build_named_dir_is_kept(self):
        (self.repo / '.gitignore').write_text('*.env\n')
        sh(self.repo, 'git', 'add', '.'); sh(self.repo, 'git', 'commit', '-qm', 'ignore')
        sh(self.repo, 'git', 'push', '-q', 'origin', 'main')
        p = self.add('nested')
        (Path(p) / 'src/build').mkdir(parents=True); (Path(p) / 'src/build/keep.txt').write_text('k')
        sh(p, 'git', 'add', '.'); sh(p, 'git', 'commit', '-qm', 'k'); sh(p, 'git', 'push', '-q', 'origin', 'nested:main')
        (Path(p) / 'src/build/local.env').write_text('KEY=1')
        res = gc.run(self.repo, now=self.later(), bb_paths=[])
        self.assertEqual(res['kept'], [{'path': p, 'reason': 'ignored files'}])


if __name__ == '__main__':
    unittest.main()
