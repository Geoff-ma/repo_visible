import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import {
  resolveProjectPath,
  normalizeIncludePath,
  isPathInside,
  windowsToGitBashPath,
  shQuote,
  formatPosixCommand,
} from '../src/core/paths';

test('resolveProjectPath accepts and normalizes safe relative paths', () => {
  const r = resolveProjectPath('C:/root', './packages//app/./main');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.rel, 'packages/app/main');
    assert.equal(r.abs, path.join('C:/root', 'packages', 'app', 'main'));
  }
});

test('resolveProjectPath rejects traversal, absolute, option-like, UNC and control characters', () => {
  const bad = [
    '', '   ', '/etc/passwd', '~/x', 'C:/x', 'F:foo', '\\\\server\\share', 'a\\b', 'a/../b', '..', '../x',
    '-rf', 'a/-b', '.repo', '.repo/manifest.xml', 'a/\u0000b', 'a\nb', '//server/share',
  ];
  for (const p of bad) {
    const r = resolveProjectPath('C:/root', p);
    assert.equal(r.ok, false, `expected rejection: ${JSON.stringify(p)}`);
  }
});

test('resolveProjectPath allows names containing dots and spaces', () => {
  const r = resolveProjectPath('/root', 'vendor/foo.bar/中文 目录');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.rel, 'vendor/foo.bar/中文 目录');
});

test('normalizeIncludePath blocks escaping the manifest root but allows internal ..', () => {
  const ok = normalizeIncludePath('sub/../a.xml');
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.rel, 'a.xml');
  for (const p of ['../a.xml', 'a/../../b.xml', '/abs.xml', 'C:/x.xml', 'a\\b.xml', '~/.ssh/x.xml', '']) {
    assert.equal(normalizeIncludePath(p).ok, false, `expected rejection: ${JSON.stringify(p)}`);
  }
});

test('isPathInside is lexical and rejects prefix confusion and ..', () => {
  assert.equal(isPathInside('/root/a', '/root/a/b'), true);
  assert.equal(isPathInside('/root/a', '/root/ab/c'), false);
  assert.equal(isPathInside('/root/a', '/root/a/../b'), false);
  assert.equal(isPathInside('/root/a', '/root/a'), true);
});

test('windowsToGitBashPath converts drive paths and rejects ambiguous forms', () => {
  const cases: Array<[string, string]> = [
    ['D:\\Git\\bin\\bash.exe', '/d/Git/bin/bash.exe'],
    ['c:/Work/Repo/', '/c/Work/Repo'],
    ['C:\\a\\.\\b\\..\\c', '/c/a/c'],
    ['C:\\..\\..\\x', '/c/x'],
  ];
  for (const [input, expected] of cases) {
    const r = windowsToGitBashPath(input);
    assert.equal(r.ok, true, input);
    if (r.ok) assert.equal(r.path, expected);
  }
  assert.equal(windowsToGitBashPath('C:foo').ok, false);
  assert.equal(windowsToGitBashPath('\\\\server\\share\\x').ok, false);
  assert.equal(windowsToGitBashPath('\\\\?\\C:\\x').ok, false);
  const posix = windowsToGitBashPath('/usr/bin//env');
  assert.equal(posix.ok, true);
  if (posix.ok) assert.equal(posix.path, '/usr/bin/env');
});

test('shQuote makes shell metacharacters inert', () => {
  assert.equal(shQuote('a b'), "'a b'");
  assert.equal(shQuote("it's"), "'it'\\''s'");
  assert.equal(formatPosixCommand(['a b', '$HOME', '`x`', 'a;b']), "'a b' '$HOME' '`x`' 'a;b'");
  assert.throws(() => shQuote('a\u0000b'));
});
