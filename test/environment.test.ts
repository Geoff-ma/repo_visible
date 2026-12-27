import test from 'node:test';
import assert from 'node:assert/strict';
import { detectGit, detectGitBash, homeDirectory } from '../src/core/environment';

test('detectGit discovers the host git (or reports an actionable error)', async () => {
  const info = await detectGit('git');
  if (info.ok) {
    assert.ok(info.path.toLowerCase().endsWith('git.exe') || info.path.toLowerCase().endsWith('git') || /git/i.test(info.path), info.path);
    assert.match(info.version ?? '', /git version \d+/i);
    assert.ok(['path', 'common', 'configured', 'git-sibling'].includes(info.source));
  } else {
    // A machine without Git is allowed to fail cleanly instead of throwing.
    assert.equal(info.source, 'not-found');
    assert.ok((info.error ?? '').length > 0);
  }
});

test('detectGit uses an explicit configured executable and rejects a missing absolute path', async () => {
  const configured = await detectGit(process.execPath);
  assert.equal(configured.ok, true);
  assert.equal(configured.source, 'configured');
  assert.equal(configured.path, process.execPath);
  const missing = await detectGit('Z:\\rw-missing-dir-xyz\\git.exe');
  assert.equal(missing.ok, false);
  assert.ok((missing.error ?? '').length > 0);
});

test('detectGitBash discovers Git Bash on this Windows host or fails cleanly', async () => {
  const info = await detectGitBash({ gitPath: 'git' });
  if (process.platform === 'win32') {
    if (info.ok) {
      assert.match(info.version ?? '', /^GNU bash /);
      assert.match(info.path.toLowerCase(), /bash\.exe$/);
      assert.ok(['git-sibling', 'path', 'common', 'configured'].includes(info.source));
    } else {
      assert.equal(info.source, 'not-found');
      assert.ok((info.error ?? '').length > 0);
    }
  } else {
    assert.equal(typeof info.ok, 'boolean');
  }
});

test('detectGitBash rejects an explicit bad configured path with the path in the error', async () => {
  const bad = 'Z:\\rw-missing-dir-xyz\\bash.exe';
  const info = await detectGitBash({ configured: bad, gitPath: 'Z:\\rw-missing-dir-xyz\\git.exe' });
  assert.equal(info.ok, false);
  assert.equal(info.source, 'not-found');
  assert.ok((info.error ?? '').includes(bad));
});

test('homeDirectory reads environment overrides', () => {
  assert.equal(homeDirectory({ USERPROFILE: 'C:\\Users\\Tester', HOME: '/home/t' }), 'C:\\Users\\Tester');
  assert.equal(homeDirectory({ HOME: '/home/t' }), '/home/t');
});

test('detected Git can run a trivial read-only command', async () => {
  const git = await detectGit('git');
  if (!git.ok) return;
  const { runProcess } = await import('../src/core/git');
  const res = await runProcess(git.path, ['--version'], { timeoutMs: 5000 });
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /git version/i);
});
