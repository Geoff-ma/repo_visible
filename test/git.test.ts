import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyChange,
  parsePorcelainV2,
  runProcess,
  splitNul,
} from '../src/core/git';

const z = (...records: string[]): string => records.join('\0') + '\0';

test('splitNul handles empty input, trailing empty records and embedded newlines', () => {
  assert.deepEqual(splitNul(''), []);
  assert.deepEqual(splitNul('a\0b\0'), ['a', 'b']);
  assert.deepEqual(splitNul('a\nb\0\0c'), ['a\nb', '', 'c']);
  assert.deepEqual(splitNul('\0'), ['']);
});

test('parsePorcelainV2 parses branch headers, multi-word paths, rename originals, unmerged and untracked entries', () => {
  const out = z(
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head feature/x',
    '# branch.upstream origin/feature/x',
    '# branch.ab +2 -3',
    '1 .M N... 100644 100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 src/a b.txt',
    '2 R. N... 100644 100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb R100 new name.txt',
    'old name.txt',
    'u UU N... 100644 100644 100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc conflict file.txt',
    '? untracked 中文.txt',
    '! ignored.txt',
  );
  const p = parsePorcelainV2(out);
  assert.equal(p.isGitRepository, true);
  assert.deepEqual(p.branch, { oid: '0123456789abcdef0123456789abcdef01234567', head: 'feature/x', detached: false, unborn: false, upstream: 'origin/feature/x' });
  assert.deepEqual(p.aheadBehind, { ahead: 2, behind: 3 });
  assert.deepEqual(p.changes, [
    { kind: 'normal', xy: '.M', path: 'src/a b.txt' },
    { kind: 'renamed', xy: 'R.', path: 'new name.txt', origPath: 'old name.txt' },
    { kind: 'unmerged', xy: 'UU', path: 'conflict file.txt' },
    { kind: 'untracked', xy: '??', path: 'untracked 中文.txt' },
  ]);
  assert.equal(classifyChange(p.changes[0]!), 'modified');
  assert.equal(classifyChange(p.changes[1]!), 'renamed');
  assert.equal(classifyChange(p.changes[2]!), 'conflicted');
  assert.equal(classifyChange(p.changes[3]!), 'untracked');
  assert.equal(classifyChange({ kind: 'normal', xy: 'M.', path: 'x' }), 'staged');
});

test('parsePorcelainV2 handles unborn, detached, empty and arbitrary input', () => {
  const unborn = parsePorcelainV2(z('# branch.oid (initial)', '# branch.head main', '? new.txt'));
  assert.equal(unborn.isGitRepository, true);
  assert.equal(unborn.branch.unborn, true);
  assert.equal(unborn.branch.head, 'main');
  assert.equal(unborn.branch.oid, '');
  assert.deepEqual(unborn.changes, [{ kind: 'untracked', xy: '??', path: 'new.txt' }]);

  const detached = parsePorcelainV2(z('# branch.oid deadbeef', '# branch.head (detached)'));
  assert.equal(detached.branch.detached, true);
  assert.equal(detached.branch.oid, 'deadbeef');
  assert.equal(detached.branch.head, '');
  assert.equal(detached.aheadBehind, null);

  assert.equal(parsePorcelainV2('').isGitRepository, false);
  assert.equal(parsePorcelainV2('garbage').isGitRepository, true); // tolerated but yields no branch
  assert.deepEqual(parsePorcelainV2(z('# branch.head main')).branch.head, 'main');
});

test('parsePorcelainV2 does not lose data when a path starts with # or contains newlines, and tolerates CRLF headers', () => {
  const p = parsePorcelainV2(z('# branch.oid abc\r\n', '# branch.head main\r\n', '1 .M N... 100644 100644 100644 a b #hash path', '? line\nbreak.txt'));
  assert.equal(p.branch.oid, 'abc');
  assert.equal(p.changes[0]!.path, '#hash path');
  assert.equal(p.changes[1]!.path, 'line\nbreak.txt');
  assert.equal(p.isGitRepository, true);
});

test('runProcess runs a real process, propagates stdout/stderr/exit code and env', async () => {
  const ok = await runProcess(process.execPath, ['-e', 'process.stdout.write(process.env.RW_TEST_VALUE || "")'], { timeoutMs: 5000, env: { RW_TEST_VALUE: 'hello-env' } });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, 'hello-env');
  assert.equal(ok.truncated, false);
  const fail = await runProcess(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(3)'], { timeoutMs: 5000 });
  assert.equal(fail.exitCode, 3);
  assert.equal(fail.stderr, 'bad');
  const missing = await runProcess('rw-definitely-missing-executable-xyz', [], { timeoutMs: 5000 });
  assert.equal(missing.exitCode, null);
  assert.ok(missing.stderr.length > 0);
});

test('runProcess enforces stdout limits and flags truncation', async () => {
  const res = await runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000))'], { timeoutMs: 5000, maxStdoutBytes: 100 });
  assert.equal(res.exitCode, 0);
  assert.equal(res.truncated, true);
  assert.equal(res.stdout.length, 100);
  const err = await runProcess(process.execPath, ['-e', 'process.stderr.write("y".repeat(500))'], { timeoutMs: 5000, maxStderrBytes: 20 });
  assert.equal(err.truncated, true);
  assert.equal(err.stderr.length, 20);
});

test('runProcess timeout and abort terminate and resolve promptly', async () => {
  const started = Date.now();
  const timedOut = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 150 });
  assert.ok(Date.now() - started < 3000);
  assert.equal(timedOut.exitCode, null);
  assert.equal(timedOut.signal, 'SIGTERM');
  assert.match(timedOut.stderr, /超时/);

  const ac = new AbortController();
  const p = runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 5000, signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  const aborted = await p;
  assert.equal(aborted.exitCode, null);
  assert.match(aborted.stderr, /取消/);

  const pre = new AbortController();
  pre.abort();
  const already = await runProcess(process.execPath, ['-e', 'process.exit(9)'], { timeoutMs: 5000, signal: pre.signal });
  assert.match(already.stderr, /取消/);
});
