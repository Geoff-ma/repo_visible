import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildManifestFromDocuments } from '../src/core/manifest';
import { RepoStatusService, ScanProgress, type StatusRunner } from '../src/core/statusService';
import { GIT_OUTPUT_LIMITS } from '../src/core/git';

const GIT = 'git';
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT, args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function tryInitRepo(dir: string, bare = false): void {
  fs.mkdirSync(dir, { recursive: true });
  if (bare) git(dir, 'init', '--bare', '-b', 'main');
  else {
    git(dir, 'init', '-b', 'main');
    git(dir, 'config', 'user.name', 'Repo Workspace Test');
    git(dir, 'config', 'user.email', 'repo-workspace-test@example.invalid');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'config', 'core.quotepath', 'false');
    git(dir, 'config', 'advice.detachedHead', 'false');
  }
}
function write(dir: string, rel: string, text: string): void {
  const target = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}
function commitAll(dir: string, message: string): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', message);
}

test('real git integration: clean, dirty, ahead/behind, detached, unborn, missing, non-git and conflicts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-status-'));
  const cleanup: string[] = [root];
  try {
    const bare = path.join(root, 'origin.git');
    tryInitRepo(bare, true);
    const bareUrl = bare.split(path.sep).join('/');

    // Clean repo with an upstream, and also the "pusher" for a later behind commit.
    const clean = path.join(root, 'repoClean');
    tryInitRepo(clean);
    write(clean, 'a.txt', 'one\n');
    commitAll(clean, 'initial commit from clean');
    git(clean, 'remote', 'add', 'origin', bareUrl);
    git(clean, 'push', '-u', 'origin', 'main');

    // Ahead by 1: cloned before the second push, then makes a local commit.
    const ahead = path.join(root, 'repoAhead');
    git(root, 'clone', bareUrl, ahead);
    git(ahead, 'config', 'user.name', 'Repo Workspace Test');
    git(ahead, 'config', 'user.email', 'repo-workspace-test@example.invalid');
    git(ahead, 'config', 'commit.gpgsign', 'false');
    write(ahead, 'ahead.txt', 'local extra\n');
    commitAll(ahead, 'local ahead commit 中文');
    const aheadOid = git(ahead, 'rev-parse', 'HEAD');

    // Behind by 1: cloned, then remote gains a commit and we fetch.
    const behind = path.join(root, 'repoBehind');
    git(root, 'clone', bareUrl, behind);
    git(behind, 'config', 'user.name', 'Repo Workspace Test');
    git(behind, 'config', 'user.email', 'repo-workspace-test@example.invalid');

    write(clean, 'remote-extra.txt', 'remote extra\n');
    commitAll(clean, 'second commit pushed to origin');
    git(clean, 'push', 'origin', 'main');
    git(behind, 'fetch', 'origin');

    // Dirty repo with a Chinese/space directory: modified, staged-new, untracked and renamed.
    const dirty = path.join(root, '仓库 dirty 中文');
    tryInitRepo(dirty);
    write(dirty, 'a.txt', 'base\n');
    write(dirty, 'old.txt', 'rename me\n');
    commitAll(dirty, 'dirty base commit');
    write(dirty, 'a.txt', 'changed\n');
    write(dirty, 'new 文件.txt', 'untracked\n');
    write(dirty, 'staged-new.txt', 'staged\n');
    git(dirty, 'add', 'staged-new.txt');
    git(dirty, 'mv', 'old.txt', 'renamed new.txt');

    // Conflict repo.
    const conflict = path.join(root, 'repoConflict');
    tryInitRepo(conflict);
    write(conflict, 'conflict.txt', 'base\n');
    commitAll(conflict, 'conflict base');
    git(conflict, 'checkout', '-b', 'side');
    write(conflict, 'conflict.txt', 'side content\n');
    commitAll(conflict, 'side edit');
    git(conflict, 'checkout', 'main');
    write(conflict, 'conflict.txt', 'main content\n');
    commitAll(conflict, 'main edit');
    const merge = spawnSync(GIT, ['merge', '--no-edit', 'side'], { cwd: conflict, env: gitEnv, encoding: 'utf8' });
    assert.notEqual(merge.status, 0);
    assert.match(git(conflict, 'status', '--porcelain'), /^UU /m);

    // Detached and unborn repos.
    const detached = path.join(root, 'repoDetached');
    tryInitRepo(detached);
    write(detached, 'd.txt', 'd\n');
    commitAll(detached, 'detached base');
    git(detached, 'checkout', '--detach', 'HEAD');
    const unborn = path.join(root, 'repoUnborn');
    tryInitRepo(unborn);

    // Non-git directory and a missing path.
    const notGit = path.join(root, 'notGitHere');
    fs.mkdirSync(notGit);
    write(notGit, 'readme.txt', 'not a repository\n');

    const rels = {
      clean: 'repoClean', ahead: 'repoAhead', behind: 'repoBehind', dirty: '仓库 dirty 中文', conflict: 'repoConflict',
      detached: 'repoDetached', unborn: 'repoUnborn', notGit: 'notGitHere', missing: 'missingDir',
    };
    const entry = '<manifest><default revision="main"/>' + Object.entries(rels).map(([name, rel]) => `<project name="${name}" path="${rel}"/>`).join('') + '</manifest>';
    const model = buildManifestFromDocuments({ root, entryXml: entry });
    assert.equal(model.projects.length, 9);

    const service = new RepoStatusService({ gitPath: GIT, timeoutMs: 20000, maxConcurrency: 4 });
    const snapshot = await service.scan(model);
    assert.ok(snapshot);
    assert.equal(snapshot.cancelled, false);
    assert.equal(snapshot.generation, 1);
    assert.equal(snapshot.statuses[model.projects.find((p) => p.name === 'clean')!.id]!.state, 'clean');

    type St = Record<string, import('../src/core/statusService').ProjectStatus>;
    const st = snapshot.statuses as St;
    const byName = (name: string) => st[model.projects.find((p) => p.name === name)!.id]!;

    const c = byName('clean');
    assert.equal(c.state, 'clean');
    assert.equal(c.branch.head, 'main');
    assert.equal(c.branch.detached, false);
    assert.equal(c.branch.unborn, false);
    assert.equal(c.branch.upstream, 'origin/main');
    assert.equal(c.aheadBehind?.ahead, 0);
    assert.equal(c.aheadBehind?.behind, 0);
    assert.ok(c.commit);
    assert.ok(c.commit!.subject.startsWith('second commit pushed to origin'));
    assert.equal(c.commit!.author, 'Repo Workspace Test');
    assert.match(c.commit!.hash, /^[0-9a-f]{40}$/);
    assert.equal(c.changes.length, 0);

    const a = byName('ahead');
    assert.equal(a.state, 'clean');
    assert.equal(a.aheadBehind?.ahead, 1);
    assert.equal(a.aheadBehind?.behind, 0);
    assert.equal(a.commit?.hash, aheadOid);
    assert.equal(a.commit?.subject, 'local ahead commit 中文');

    const b = byName('behind');
    assert.equal(b.state, 'clean');
    assert.equal(b.aheadBehind?.ahead, 0);
    assert.equal(b.aheadBehind?.behind, 1);

    const d = byName('dirty');
    assert.equal(d.state, 'dirty');
    assert.equal(d.path, '仓库 dirty 中文');
    const findChange = (suffix: string) => d.changes.find((ch) => ch.path === suffix);
    assert.ok(d.changes.some((ch) => ch.path === 'a.txt' && ch.kind === 'normal' && ch.xy.endsWith('M')), JSON.stringify(d.changes));
    assert.ok(d.changes.some((ch) => ch.path === 'new 文件.txt' && ch.kind === 'untracked'));
    assert.ok(d.changes.some((ch) => ch.path === 'staged-new.txt' && ch.kind === 'normal' && ch.xy.startsWith('A')));
    const ren = d.changes.find((ch) => ch.kind === 'renamed');
    assert.ok(ren, JSON.stringify(d.changes));
    assert.equal(ren!.path, 'renamed new.txt');
    assert.equal(ren!.origPath, 'old.txt');
    assert.equal(findChange('a.txt')!.xy, '.M');

    const cf = byName('conflict');
    assert.equal(cf.state, 'dirty');
    assert.ok(cf.changes.some((ch) => ch.kind === 'unmerged' && ch.path === 'conflict.txt'));

    const det = byName('detached');
    assert.equal(det.state, 'clean');
    assert.equal(det.branch.detached, true);
    assert.equal(det.branch.head, '');
    assert.match(det.branch.oid, /^[0-9a-f]{40}$/);
    assert.ok(det.commit);

    const un = byName('unborn');
    assert.equal(un.state, 'clean');
    assert.equal(un.branch.unborn, true);
    assert.equal(un.branch.head, 'main');
    assert.equal(un.commit, null);
    assert.equal(un.commitError, undefined);

    const ng = byName('notGit');
    assert.equal(ng.state, 'not-git');
    assert.equal(ng.errorKind, 'not-git');

    const miss = byName('missing');
    assert.equal(miss.state, 'missing');
    assert.equal(miss.errorKind, 'not-found');

    const s = snapshot.summary;
    assert.equal(s.total, 9);
    assert.equal(s.clean + s.dirty + s.missing + s.notGit + s.errors, 9);
    assert.equal(s.missing, 1);
    assert.equal(s.notGit, 1);
    assert.equal(s.errors, 0);
    assert.equal(s.clean, 5);
    assert.equal(s.dirty, 2);
    assert.equal(s.ahead, 1);
    assert.equal(s.behind, 1);
    assert.equal(s.diverged, 0);
    assert.ok(s.conflicted >= 1);
    assert.equal(s.unborn, 1);
    assert.equal(s.detached, 1);
    assert.ok(s.untracked >= 1);
    assert.ok(s.staged >= 1);
    assert.ok(s.renamed >= 1);
    assert.ok(s.modified >= 1);
    assert.equal(Object.keys(snapshot.statuses).length, 9);
    for (const status of Object.values(snapshot.statuses)) {
      assert.equal(typeof status.durationMs, 'number');
      assert.ok(status.scannedAt.length > 0);
      assert.ok(status.state !== 'error', `${status.name}: ${status.error}`);
    }
    // absolute paths are inside the temporary root where expected
    assert.equal(d.absPath, path.join(root, ...rels.dirty.split('/')));
  } finally {
    // Best-effort cleanup; Windows may briefly hold handles after spawned git exits.
    for (const dir of cleanup) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* leave temp dir for OS cleanup */ }
    }
  }
});

test('fake runner: bounded concurrency, progress, failure classification and commit errors', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-status-fake-'));
  fs.mkdirSync(path.join(root, 'ok'));
  fs.mkdirSync(path.join(root, 'dubious'));
  fs.mkdirSync(path.join(root, 'timeout'));
  fs.mkdirSync(path.join(root, 'throw'));
  try {
    const model = buildManifestFromDocuments({
      root,
      entryXml: '<manifest><default revision="main"/><project name="ok" path="ok"/><project name="dubious" path="dubious"/><project name="timeout" path="timeout"/><project name="throw" path="throw"/></manifest>',
    });
    let active = 0;
    let peak = 0;
    const runner: StatusRunner = async (_file, args, options) => {
      active++;
      peak = Math.max(peak, active);
      const idx = args.indexOf('-C');
      const cwd = idx >= 0 ? path.basename(args[idx + 1] ?? '') : '';
      await new Promise((r) => setTimeout(r, 25));
      active--;
      if (args.includes('log')) {
        if (cwd === 'throw') throw new Error('log boom');
        if (cwd === 'timeout') return { exitCode: 0, stdout: 'should-not-be-called', stderr: '', truncated: false };
        return { exitCode: 0, stdout: `hash-${cwd}\x00short-${cwd}\x002026-01-02T03:04:05+00:00\x00Author ${cwd}\x00Subject ${cwd}\n`, stderr: '', truncated: false };
      }
      if (cwd === 'dubious') return { exitCode: 128, stdout: '', stderr: "fatal: detected dubious ownership in repository at 'x'", truncated: false };
      if (cwd === 'timeout') return { exitCode: null, stdout: '', stderr: '执行超时（1 秒）', truncated: false, signal: 'SIGTERM' };
      if (cwd === 'throw') return { exitCode: 0, stdout: '# branch.oid aaa\0# branch.head main\0? x.txt\0', stderr: '', truncated: false };
      return { exitCode: 0, stdout: '# branch.oid bbb\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +1 -0\0', stderr: '', truncated: false };
    };
    const progress: ScanProgress[] = [];
    const service = new RepoStatusService({ runner, timeoutMs: 1000, maxConcurrency: 2 });
    const snapshot = await service.scan(model, { onProgress: (p) => progress.push(p) });
    assert.ok(snapshot);
    assert.ok(peak <= 2, `peak concurrency ${peak}`);
    assert.equal(peak, 2);
    assert.ok(progress.length >= 4);
    assert.equal(progress[progress.length - 1]!.completed, 4);
    assert.equal(progress[progress.length - 1]!.total, 4);
    assert.equal(progress[progress.length - 1]!.running, 0);
    const byName = (name: string) => snapshot.statuses[model.projects.find((p) => p.name === name)!.id]!;
    assert.equal(byName('ok').state, 'clean');
    assert.equal(byName('ok').aheadBehind?.ahead, 1);
    assert.equal(byName('ok').commit?.subject, 'Subject ok');
    assert.equal(byName('ok').commit?.author, 'Author ok');
    assert.equal(byName('dubious').state, 'error');
    assert.equal(byName('dubious').errorKind, 'dubious-ownership');
    assert.match(byName('dubious').error ?? '', /safe\.directory/);
    assert.equal(byName('timeout').state, 'error');
    assert.equal(byName('timeout').errorKind, 'timeout');
    assert.equal(byName('timeout').commitError, undefined);
    assert.equal(byName('throw').state, 'dirty');
    assert.equal(byName('throw').commit, null);
    assert.match(byName('throw').commitError ?? '', /log boom/);
    assert.equal(snapshot.summary.errors, 2);
    assert.equal(snapshot.summary.clean, 1);
    assert.equal(snapshot.summary.dirty, 1);
    assert.equal(snapshot.generation, 1);
    assert.equal(service.getSnapshot(), snapshot);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
});

test('fake runner: cancellation, external abort, superseded generation and atomic snapshots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-status-cancel-'));
  fs.mkdirSync(path.join(root, 'a'));
  fs.mkdirSync(path.join(root, 'b'));
  fs.mkdirSync(path.join(root, 'slow'));
  try {
    const model = buildManifestFromDocuments({
      root,
      entryXml: '<manifest><default revision="main"/><project name="a" path="a"/><project name="b" path="b"/></manifest>',
    });
    const slowModel = buildManifestFromDocuments({
      root,
      entryXml: '<manifest><default revision="main"/><project name="a" path="a"/><project name="slow" path="slow"/></manifest>',
    });
    const cleanOut = '# branch.oid aaa\0# branch.head main\0';
    const runner: StatusRunner = (file, args, options) => new Promise((resolve) => {
      const idx = args.indexOf('-C');
      const cwd = idx >= 0 ? path.basename(args[idx + 1] ?? '') : '';
      if (args.includes('log')) { resolve({ exitCode: 0, stdout: 'h\x00s\x002026-01-01T00:00:00Z\x00A\x00Subj\n', stderr: '', truncated: false }); return; }
      if (cwd === 'slow') {
        const t = setTimeout(() => resolve({ exitCode: 0, stdout: cleanOut, stderr: '', truncated: false }), 1500);
        options.signal?.addEventListener('abort', () => { clearTimeout(t); resolve({ exitCode: null, stdout: '', stderr: '已取消', truncated: false, signal: 'SIGTERM' }); }, { once: true });
        return;
      }
      const t = setTimeout(() => resolve({ exitCode: 0, stdout: cleanOut, stderr: '', truncated: false }), 30);
      (t as unknown as { unref?: () => void }).unref?.();
    });
    const service = new RepoStatusService({ runner, timeoutMs: 5000, maxConcurrency: 2 });

    // 1) service.cancel() on first progress: scan resolves null, no snapshot committed.
    let cancelRequested = false;
    const cancelled = await service.scan(slowModel, {
      onProgress: (p) => { if (!cancelRequested && p.completed >= 1) { cancelRequested = true; service.cancel(); } },
    });
    assert.equal(cancelled, null);
    assert.equal(service.getSnapshot(), null, 'cancelled scan must not publish a partial snapshot');

    // 2) external abort signal.
    const ext = new AbortController();
    ext.abort();
    const externalCancelled = await service.scan(model, { signal: ext.signal });
    assert.equal(externalCancelled, null);
    assert.equal(service.getSnapshot(), null);

    // 3) normal success commits snapshot and increments generation.
    const first = await service.scan(model);
    assert.ok(first);
    assert.equal(first.statuses[model.projects[0]!.id]!.state, 'clean');
    assert.equal(service.getSnapshot(), first);
    const gen1 = first.generation;

    // 4) supersede an in-flight scan with a newer one: older resolves null, newer commits.
    const oldPromise = service.scan(slowModel);
    await new Promise((r) => setTimeout(r, 20));
    const newerPromise = service.scan(model);
    const [older, newer] = await Promise.all([oldPromise, newerPromise]);
    assert.equal(older, null);
    assert.ok(newer);
    assert.equal(newer.generation, gen1 + 2);
    assert.equal(service.getSnapshot(), newer);
    assert.equal(Object.keys(newer.statuses).length, 2);

    // 5) missing path handled without invoking runner; empty model yields an empty snapshot.
    fs.rmSync(path.join(root, 'b'), { recursive: true, force: true });
    const withMissing = await service.scan(model);
    assert.ok(withMissing);
    assert.equal(withMissing.summary.missing, 1);
    assert.equal(withMissing.summary.clean, 1);
    const emptyModel = buildManifestFromDocuments({ root, entryXml: '<manifest><default revision="main"/></manifest>' });
    const empty = await service.scan(emptyModel);
    assert.ok(empty);
    assert.equal(empty.summary.total, 0);
    assert.deepEqual(empty.statuses, {});
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
});

test('GIT_OUTPUT_LIMITS defaults are bounded', () => {
  assert.equal(GIT_OUTPUT_LIMITS.maxStdoutBytes, 4 * 1024 * 1024);
  assert.ok(GIT_OUTPUT_LIMITS.maxStderrBytes <= 64 * 1024);
});
