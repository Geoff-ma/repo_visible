import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runShellCommand, stripTerminalEscapes } from '../src/core/commandRunner';
import { buildRepoCommand } from '../src/core/repoCommands';
import { detectGitBash } from '../src/core/environment';
import { windowsToGitBashPath } from '../src/core/paths';

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

test('stripTerminalEscapes removes SGR/OSC sequences but keeps readable text', () => {
  assert.equal(stripTerminalEscapes('\u001b[32mhello\u001b[0m\r\nworld'), 'hello\r\nworld');
  assert.equal(stripTerminalEscapes('\u001b]0;title\u0007text'), 'text');
  assert.equal(stripTerminalEscapes('plain'), 'plain');
});

test('runShellCommand streams stdout/stderr and reports exit code', async () => {
  let out = '';
  const handle = runShellCommand(process.execPath, ['-e', 'process.stdout.write("out\\n"); process.stderr.write("err\\n"); setTimeout(() => process.exit(3), 30)'], { cwd: process.cwd() }, (chunk) => { out += chunk; });
  const result = await handle.done;
  assert.equal(result.exitCode, 3);
  assert.equal(result.cancelled, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
  assert.ok(out.includes('out\n'));
  assert.ok(out.includes('err\n'));
});

test('runShellCommand truncates output beyond maxOutputBytes and flags it', async () => {
  let out = '';
  const handle = runShellCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(8000))'], { cwd: process.cwd(), maxOutputBytes: 1024 }, (chunk) => { out += chunk; });
  const result = await handle.done;
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(out) <= 1024, `forwarded ${Buffer.byteLength(out)} bytes`);
  assert.ok(out.length > 0);
});

test('runShellCommand resolves a missing executable with an error', async () => {
  const handle = runShellCommand('rw-missing-command-xyz-123', [], { cwd: process.cwd() });
  const result = await handle.done;
  assert.equal(result.exitCode, null);
  assert.ok((result.error ?? '').length > 0);
});

test('runShellCommand timeout and cancel terminate promptly', async () => {
  const started = Date.now();
  const timed = runShellCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { cwd: process.cwd(), timeoutMs: 150 });
  const tr = await timed.done;
  assert.equal(tr.timedOut, true);
  assert.ok(Date.now() - started < 4000);
  assert.equal(tr.cancelled, false);

  const started2 = Date.now();
  const cancelled = runShellCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { cwd: process.cwd() });
  await sleep(75);
  cancelled.cancel();
  const cr = await cancelled.done;
  assert.equal(cr.cancelled, true);
  assert.equal(cr.timedOut, false);
  assert.ok(Date.now() - started2 < 4000);
  // Cancelling an already-finished handle is a no-op.
  cancelled.cancel();
});

test('Git Bash executes a quoted, structured repo command against a fake repo CLI', async (t) => {
  const bash = await detectGitBash({ gitPath: 'git' });
  if (!bash.ok) { t.skip('Git Bash is not available on this host'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cmd-fake-'));
  try {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const script = [
      '#!/usr/bin/env bash',
      'printf "argc=%s\\n" "$#"',
      'for a in "$@"; do printf "arg=[%s]\\n" "$a"; done',
      'printf "pwd=%s\\n" "$PWD"',
      'exit 0',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(bin, 'repo'), script, { encoding: 'utf8' });
    try { fs.chmodSync(path.join(bin, 'repo'), 0o755); } catch { /* Windows may not need it */ }
    const posix = windowsToGitBashPath(bin);
    assert.equal(posix.ok, true);
    if (!posix.ok) return;
    const built = buildRepoCommand('init', { url: 'https://example.invalid/manifest?x=1&y=2', groups: 'default,platform -legacy', depth: '2' });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    // Prefix only PATH for the test; the repo command itself is the structured, quoted line.
    const command = `PATH='${posix.path}':"$PATH"; ${built.line}`;
    let out = '';
    const handle = runShellCommand(bash.path, ['--login', '-c', command], { cwd: root }, (chunk) => { out += chunk; });
    const result = await handle.done;
    assert.equal(result.exitCode, 0, `stderr/stdout: ${out}`);
    assert.match(out, /argc=5/);
    assert.ok(out.includes('arg=[init]\n'));
    assert.ok(out.includes('arg=[-u]\n'));
    assert.ok(out.includes('arg=[https://example.invalid/manifest?x=1&y=2]\n'), out);
    assert.ok(out.includes('arg=[--groups=default,platform -legacy]\n'), out);
    assert.ok(out.includes('arg=[--depth=2]\n'), out);
    assert.match(out, /pwd=\//);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); } catch { /* leave temp dir for OS cleanup */ }
  }
});
