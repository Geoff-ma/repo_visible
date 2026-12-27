import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRepoCommand,
  formatCommandLine,
  isRepoCommandName,
  validateGitBranchName,
  type RepoCommandBuildResult,
} from '../src/core/repoCommands';

const ok = (result: RepoCommandBuildResult) => {
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  if (!result.ok) throw new Error('unreachable');
  return result;
};
const fail = (result: RepoCommandBuildResult) => {
  assert.equal(result.ok, false, 'expected a validation error');
  if (result.ok) throw new Error('unreachable');
  return result.error;
};
const ctx = { projects: ['frameworks/base', 'packages/apps/Settings', 'vendor/extra'] };

test('command name guard only accepts the five supported commands', () => {
  for (const name of ['init', 'sync', 'upload', 'status', 'start']) assert.equal(isRepoCommandName(name), true);
  for (const name of ['sync&&calc', '--help', '', 'Sync', null, 42, '__proto__']) assert.equal(isRepoCommandName(name), false);
});

test('formatCommandLine quotes only when needed and keeps shell metacharacters inert', () => {
  assert.equal(formatCommandLine(['repo', 'sync', '-c', '--jobs=8', 'frameworks/base']), 'repo sync -c --jobs=8 frameworks/base');
  assert.equal(formatCommandLine(['repo', 'init', '-u', 'https://example.invalid/a?x=1&y=2']), "repo init -u 'https://example.invalid/a?x=1&y=2'");
  assert.equal(formatCommandLine(['repo', 'init', '--groups=default,platform -legacy']), "repo init '--groups=default,platform -legacy'");
  assert.equal(formatCommandLine(['echo', "it's", 'a;b', '$(id)', '`x`', '']), "echo 'it'\\''s' 'a;b' '$(id)' '`x`' ''");
  assert.equal(formatCommandLine(['repo', 'sync', 'evil $(touch pwn)']), "repo sync 'evil $(touch pwn)'");
});

test('repo init builds a structured argv and keeps values with special characters quoted', () => {
  const r = ok(buildRepoCommand('init', {
    dir: 'C:\\repo\\workspace',
    url: 'https://example.invalid/manifest?x=1&y=2',
    branch: 'main',
    manifest: 'default.xml',
    groups: 'default,platform -legacy',
    depth: '2',
    repoUrl: 'https://example.invalid/git-repo',
  }));
  assert.deepEqual(r.args, [
    'init', '-u', 'https://example.invalid/manifest?x=1&y=2', '-b', 'main', '-m', 'default.xml',
    '--groups=default,platform -legacy', '--depth=2', '--repo-url=https://example.invalid/git-repo',
  ]);
  assert.equal(r.line, "repo init -u 'https://example.invalid/manifest?x=1&y=2' -b main -m default.xml '--groups=default,platform -legacy' --depth=2 --repo-url=https://example.invalid/git-repo");
  // Minimal init
  assert.deepEqual(ok(buildRepoCommand('init', { url: 'https://example.invalid/manifest' })).args, ['init', '-u', 'https://example.invalid/manifest']);
  // Negative groups are attached with `=` so they are not misinterpreted as options.
  assert.deepEqual(ok(buildRepoCommand('init', { url: 'https://x.invalid/m', groups: '-notdefault' })).args, ['init', '-u', 'https://x.invalid/m', '--groups=-notdefault']);
  // Groups that look like shell command substitutions are quoted in the rendered line.
  const quoted = ok(buildRepoCommand('init', { url: 'https://x.invalid/m', groups: '$(id)' }));
  assert.ok(quoted.line.includes("'--groups=$(id)'"), quoted.line);
  assert.ok(!quoted.line.includes(' --groups=$(id)'), quoted.line);
});

test('repo init rejects missing/invalid fields and unknown options', () => {
  assert.match(fail(buildRepoCommand('init', {})), /Manifest URL/);
  assert.match(fail(buildRepoCommand('init', { url: '   ' })), /Manifest URL/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m\nid' })), /控制字符|换行/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m extra' })), /空白/);
  assert.match(fail(buildRepoCommand('init', { url: '-u' })), /不能以 - 开头/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', branch: '-bad' })), /分支/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', branch: 'bad name' })), /分支/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', depth: '0' })), /1–1000/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', depth: 'abc' })), /整数/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', depth: 1001 })), /1–1000/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', manifest: 'm\nx' })), /控制字符|换行/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', groups: 'a\nb' })), /控制字符|换行/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', repoUrl: '-x' })), /Repo URL/);
  assert.match(fail(buildRepoCommand('init', { url: 'https://x.invalid/m', extra: '1' })), /不支持的参数/);
  assert.match(fail(buildRepoCommand('init', null)), /格式无效/);
  assert.match(fail(buildRepoCommand('init', [])), /格式无效/);
  assert.match(fail(buildRepoCommand('sync', null, ctx)), /格式无效/);
  assert.match(fail(buildRepoCommand('rm -rf /', {}, ctx)), /未知的 repo 命令/);
});

test('repo sync maps common options, jobs and project scope', () => {
  assert.deepEqual(ok(buildRepoCommand('sync', { currentBranch: true, noTags: true }, ctx)).args, ['sync', '-c', '--no-tags']);
  assert.deepEqual(ok(buildRepoCommand('sync', {
    jobs: '8', currentBranch: true, noTags: true, optimizedFetch: true, detach: true, forceSync: true, prune: true, project: 'frameworks/base',
  }, ctx)).args, ['sync', '--jobs=8', '-c', '--no-tags', '--optimized-fetch', '-d', '--force-sync', '--prune', 'frameworks/base']);
  assert.deepEqual(ok(buildRepoCommand('sync', { jobs: 4, project: 'vendor/extra' }, ctx)).args, ['sync', '--jobs=4', 'vendor/extra']);
  assert.deepEqual(ok(buildRepoCommand('sync', {}, ctx)).args, ['sync']);
  assert.match(fail(buildRepoCommand('sync', { project: 'not/in/manifest' }, ctx)), /未知仓库/);
  assert.match(fail(buildRepoCommand('sync', { project: '-c' }, ctx)), /仓库名不能以 -/);
  assert.match(fail(buildRepoCommand('sync', { jobs: '0' }, ctx)), /1–128/);
  assert.match(fail(buildRepoCommand('sync', { jobs: '1.5' }, ctx)), /整数/);
  assert.match(fail(buildRepoCommand('sync', { jobs: '-1' }, ctx)), /整数/);
  assert.match(fail(buildRepoCommand('sync', { forceSync: 'yes' }, ctx)), /布尔值/);
  assert.match(fail(buildRepoCommand('sync', { argv: ['--force-sync'] }, ctx)), /不支持的参数/);
  // A project name coming from a hostile manifest is still a single, quoted argument.
  const hostile = { projects: ['evil $(touch pwn)'] };
  const built = ok(buildRepoCommand('sync', { project: 'evil $(touch pwn)' }, hostile));
  assert.ok(built.line.includes("'evil $(touch pwn)'"), built.line);
});

test('repo upload builds interactive options and only allows a specific branch with --br', () => {
  assert.deepEqual(ok(buildRepoCommand('upload', {}, ctx)).args, ['upload']);
  assert.deepEqual(ok(buildRepoCommand('upload', { branchMode: 'current', reviewers: 'alice@example.invalid', cc: 'bob@example.invalid', project: 'vendor/extra' }, ctx)).args, ['upload', '-c', '--re=alice@example.invalid', '--cc=bob@example.invalid', 'vendor/extra']);
  assert.deepEqual(ok(buildRepoCommand('upload', { branchMode: 'specific', branch: 'feature/demo' }, ctx)).args, ['upload', '--br=feature/demo']);
  assert.deepEqual(ok(buildRepoCommand('upload', { branchMode: 'default', branch: 'ignored-when-not-specific' }, ctx)).args, ['upload']);
  assert.match(fail(buildRepoCommand('upload', { branchMode: 'specific' }, ctx)), /分支/);
  assert.match(fail(buildRepoCommand('upload', { branchMode: 'specific', branch: 'bad;rm -rf' }, ctx)), /分支/);
  assert.match(fail(buildRepoCommand('upload', { branchMode: 'other' }, ctx)), /分支上传模式/);
  assert.match(fail(buildRepoCommand('upload', { project: 'unknown' }, ctx)), /未知仓库/);
  assert.match(fail(buildRepoCommand('upload', { reviewers: 'a\nb' }, ctx)), /控制字符|换行/);
  assert.match(fail(buildRepoCommand('upload', { flags: '--force' }, ctx)), /不支持的参数/);
});

test('repo status and repo start build validated arguments', () => {
  assert.deepEqual(ok(buildRepoCommand('status', {}, ctx)).args, ['status']);
  assert.deepEqual(ok(buildRepoCommand('status', { jobs: '4', project: 'packages/apps/Settings' }, ctx)).args, ['status', '-j4', 'packages/apps/Settings']);
  assert.match(fail(buildRepoCommand('status', { jobs: 'x' }, ctx)), /整数/);
  assert.match(fail(buildRepoCommand('status', { project: 'missing' }, ctx)), /未知仓库/);

  assert.deepEqual(ok(buildRepoCommand('start', { branch: 'feature/x' }, ctx)).args, ['start', 'feature/x', '--all']);
  assert.deepEqual(ok(buildRepoCommand('start', { branch: 'feature/x', scope: 'project', project: 'frameworks/base' }, ctx)).args, ['start', 'feature/x', 'frameworks/base']);
  assert.match(fail(buildRepoCommand('start', { branch: 'feature/x', scope: 'project' }, ctx)), /请选择/);
  assert.match(fail(buildRepoCommand('start', { branch: 'feature/x', scope: 'project', project: 'unknown' }, ctx)), /未知仓库/);
  assert.match(fail(buildRepoCommand('start', { branch: 'feature/x', scope: 'weird' }, ctx)), /范围/);
  assert.match(fail(buildRepoCommand('start', {}, ctx)), /分支/);
  assert.match(fail(buildRepoCommand('start', { branch: 'a b' }, ctx)), /分支/);
  // A branch that is valid as a simple ref is accepted; invalid ref shapes are rejected.
  assert.equal(validateGitBranchName('feature/le-audio'), null);
  assert.equal(validateGitBranchName('refs/tags/v1.0'), null);
  for (const bad of ['', '-x', '@', '..', 'a..b', 'a b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{b', 'a//b', '/a', 'a/', 'a.', '.hidden', 'x/.hidden']) {
    assert.notEqual(validateGitBranchName(bad), null, 'bad branch should be rejected: ' + bad);
  }
});
