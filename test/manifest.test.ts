import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildManifestFromDocuments,
  containsForbiddenXmlConstruct,
  loadManifestFromDisk,
} from '../src/core/manifest';

const ENTRY = '<manifest></manifest>';

test('basic manifest: defaults, remotes, revisions and groups', () => {
  const entry = `<manifest>
    <remote name="aosp" fetch="https://example.invalid/" review="https://review.invalid/" revision="refs/tags/remote-default" groups="rg"/>
    <default revision="main" remote="aosp" groups="dg -removed"/>
    <project name="P1" path="src/p1" groups="g1 -g2 default notdefault?"/>
    <project name="P2" path="src/p2"/>
    <project name="P3" path="src/p3" revision="refs/tags/v1.0" remote="other" groups="notdefault extra"/>
  </manifest>`;
  const m = buildManifestFromDocuments({ entryXml: entry });
  assert.equal(m.projects.length, 3);
  const [p1, p2, p3] = m.projects;
  assert.equal(p1!.revision, 'main');
  assert.equal(p1!.revisionKind, 'name');
  assert.equal(p1!.remoteName, 'aosp');
  assert.equal(p1!.remoteUrl, 'https://example.invalid/');
  assert.equal(p1!.review, 'https://review.invalid/');
  assert.deepEqual(p1!.groupInfo.declared, ['g1', 'notdefault?']);
  assert.ok(p1!.groups.includes('all'));
  assert.ok(p1!.groups.includes('name:P1'));
  assert.ok(p1!.groups.includes('path:src/p1'));
  assert.ok(p1!.groups.includes('default'));
  assert.ok(!p1!.groups.includes('g2'));
  assert.ok(p1!.groups.includes('g1'));

  assert.equal(p2!.revision, 'main');
  assert.deepEqual(p2!.groupInfo.declared, ['dg']);
  assert.deepEqual(p2!.groupInfo.fromDefault, ['dg', '-removed']);
  assert.ok(p2!.groups.includes('default'));

  assert.equal(p3!.revision, 'refs/tags/v1.0');
  assert.equal(p3!.revisionKind, 'tag');
  assert.deepEqual(p3!.groups, ['all', 'name:P3', 'path:src/p3', 'notdefault', 'extra']);
  assert.ok(!p3!.groups.includes('default'));
  assert.ok(m.warnings.some((w) => w.code === 'unknown-remote'));
  assert.equal(m.remotes.length, 1);
  assert.equal(m.defaults.revision, 'main');
  assert.equal(m.defaults.hasGroups, true);
  assert.deepEqual(m.projects.map((p) => p.history[0]!.kind), ['declare', 'declare', 'declare']);
});

test('groups inherit from remote when default has no groups, and implicit defaults can be removed', () => {
  const entry = `<manifest>
    <remote name="r" fetch="https://example.invalid/" groups="remoteG"/>
    <default revision="main" remote="r"/>
    <project name="A" path="a"/>
    <project name="B" path="b" groups="notdefault"/>
  </manifest>`;
  const m = buildManifestFromDocuments({ entryXml: entry });
  assert.deepEqual(m.projects[0]!.groups, ['all', 'name:A', 'path:a', 'default', 'remoteG']);
  assert.deepEqual(m.projects[1]!.groups, ['all', 'name:B', 'path:b', 'notdefault']);
  assert.equal(m.defaults.hasGroups, false);
});

test('local manifest overrides a project by name/path, records provenance and history', () => {
  const m = buildManifestFromDocuments({
    entryXml: '<manifest><default revision="main" remote="r"/><remote name="r" fetch="u"/><project name="P" path="src/p" groups="a"/><project name="Q" path="src/q"/></manifest>',
    files: { '.repo/local_manifests/local.xml': '<manifest><project name="P" path="src/p-new" revision="v2" groups="local"/></manifest>' },
    locals: ['.repo/local_manifests/local.xml'],
  });
  assert.equal(m.projects.length, 2);
  const p = m.projects.find((x) => x.name === 'P')!;
  assert.equal(p.path, 'src/p-new');
  assert.equal(p.revision, 'v2');
  assert.equal(p.overridden, true);
  assert.deepEqual(p.groups, ['all', 'name:P', 'path:src/p-new', 'default', 'local']);
  assert.deepEqual(p.provenance.map((e) => e.via), ['entry', 'local']);
  assert.deepEqual(p.history.map((h) => h.kind), ['declare', 'override']);
  assert.ok(m.events.some((e) => e.kind === 'override' && e.target === 'P'));
  // original order slot is kept, Q untouched
  assert.equal(m.projects[0]!.name, 'P');
  assert.equal(m.projects[1]!.name, 'Q');
  assert.ok(!m.warnings.some((w) => w.code === 'unsafe-project-path'));
});

test('ambiguous local override is rejected with a warning', () => {
  const m = buildManifestFromDocuments({
    entryXml: '<manifest><default revision="main"/><project name="Dup" path="a"/><project name="Other" path="c"/></manifest>',
    files: { '.repo/local_manifests/l.xml': '<manifest><project name="Dup" path="c"/></manifest>' },
    locals: ['.repo/local_manifests/l.xml'],
  });
  assert.ok(m.warnings.some((w) => w.code === 'ambiguous-override'));
  assert.equal(m.projects.length, 2);
  assert.ok(!m.projects.some((x) => x.path === 'c' && x.name === 'Dup'));
});

test('main-tree duplicates are ignored (first wins) and history/event seq stays consistent', () => {
  const m = buildManifestFromDocuments({
    entryXml: '<manifest><default revision="main"/><project name="A" path="a"/><project name="B" path="a"/><project name="A" path="c"/></manifest>',
  });
  assert.equal(m.projects.length, 1);
  assert.equal(m.projects[0]!.name, 'A');
  assert.ok(m.warnings.some((w) => w.code === 'duplicate-project-path'));
  assert.ok(m.warnings.some((w) => w.code === 'duplicate-project-name'));
  assert.equal(m.projects[0]!.history.filter((h) => h.kind === 'duplicate-kept').length, 2);
  const eventSeqs = m.events.map((e) => e.seq);
  assert.deepEqual(eventSeqs, [...eventSeqs].sort((a, b) => a - b));
  assert.equal(new Set(eventSeqs).size, eventSeqs.length);
  for (const h of m.projects[0]!.history) assert.ok(eventSeqs.includes(h.seq), `history seq ${h.seq} must reference an emitted event`);
  assert.equal(m.events.find((e) => e.kind === 'default')!.seq, 1);
  assert.equal(m.events.find((e) => e.kind === 'project')!.seq, 2);
});

test('remove-project creates tombstone and a later declaration re-adds the project', () => {
  const m = buildManifestFromDocuments({
    entryXml: `<manifest><default revision="main"/><project name="A" path="a" revision="r1"/><project name="B" path="b"/><remove-project name="A"/><project name="A" path="a" revision="r2"/></manifest>`,
  });
  assert.equal(m.projects.length, 2);
  const a = m.projects.find((p) => p.name === 'A')!;
  assert.equal(a.revision, 'r2');
  assert.equal(a.readded, true);
  assert.deepEqual(a.history.map((h) => h.kind), ['readd']);
  assert.equal(m.removed.length, 1);
  const t = m.removed[0]!;
  assert.equal(t.tombstone, true);
  assert.equal(t.name, 'A');
  assert.equal(t.path, 'a');
  assert.equal(t.readded, true);
  assert.equal(t.revision, 'r1');
  assert.equal(t.removedBy, '.repo/manifest.xml');
  assert.ok(t.history.some((h) => h.kind === 'remove'));
  assert.ok(m.events.some((e) => e.kind === 'remove-project' && e.seq === t.removedAtSeq));
  assert.ok(m.events.some((e) => e.kind === 'readd' && e.seq === a.history[0]!.seq));
  // removing an unknown project warns
  const m2 = buildManifestFromDocuments({ entryXml: '<manifest><default revision="main"/><remove-project name="Nope"/></manifest>' });
  assert.ok(m2.warnings.some((w) => w.code === 'remove-not-found'));
});

test('extend-project appends groups, updates revision, warns for unknown attributes/targets', () => {
  const m = buildManifestFromDocuments({
    entryXml: `<manifest><default revision="main"/><project name="A" path="a" groups="base -drop"/><project name="B" path="b"/><extend-project name="A" groups="extra -drop" revision="refs/tags/v2" dest-path="ignored"/><extend-project name="Missing" groups="x"/></manifest>`,
  });
  const a = m.projects.find((p) => p.name === 'A')!;
  assert.equal(a.extended, true);
  assert.equal(a.revision, 'refs/tags/v2');
  assert.equal(a.revisionKind, 'tag');
  assert.deepEqual(a.groupInfo.fromExtend, ['extra', '-drop']);
  assert.deepEqual(a.groups, ['all', 'name:A', 'path:a', 'default', 'base', 'extra']);
  assert.ok(a.history.some((h) => h.kind === 'extend'));
  assert.ok(m.warnings.some((w) => w.code === 'unknown-attribute' && w.message.includes('dest-path')));
  assert.ok(m.warnings.some((w) => w.code === 'extend-not-found'));
  assert.equal(m.projects.find((p) => p.name === 'B')!.extended, false);
});

test('include expansion from manifests and local manifests, with cycle/missing detection', () => {
  const m = buildManifestFromDocuments({
    entryXml: '<manifest><include name="sub/a.xml"/><project name="Root" path="root"/></manifest>',
    files: {
      '.repo/manifests/sub/a.xml': '<manifest><include name="b.xml"/><project name="A" path="a"/></manifest>',
      '.repo/manifests/b.xml': '<manifest><include name="sub/a.xml"/><project name="B" path="b"/></manifest>',
      '.repo/local_manifests/l.xml': '<manifest><include name="extra.xml"/><project name="L" path="l"/></manifest>',
      '.repo/local_manifests/extra.xml': '<manifest><project name="LE" path="le"/></manifest>',
    },
    locals: ['.repo/local_manifests/l.xml'],
  });
  assert.deepEqual(m.projects.map((p) => p.name).sort(), ['A', 'B', 'L', 'LE', 'Root']);
  const a = m.projects.find((p) => p.name === 'A')!;
  assert.deepEqual(a.provenance[0]!.chain, ['.repo/manifest.xml', '.repo/manifests/sub/a.xml']);
  assert.equal(a.provenance[0]!.via, 'include');
  const le = m.projects.find((p) => p.name === 'LE')!;
  assert.deepEqual(le.provenance[0]!.chain, ['.repo/local_manifests/l.xml', '.repo/local_manifests/extra.xml']);
  assert.equal(le.provenance[0]!.via, 'local');
  const edges = m.includes;
  assert.equal(edges.length, 4);
  assert.ok(edges.some((e) => e.from === '.repo/manifests/sub/a.xml' && e.name === 'b.xml' && e.ok && e.depth === 2));
  assert.ok(edges.some((e) => e.reason === 'include-cycle'));
  assert.ok(m.warnings.some((w) => w.code === 'include-cycle'));
  assert.ok(edges.every((e) => e.ok === !e.reason));
  assert.ok(m.documents.some((d) => d.source === '.repo/local_manifests/extra.xml' && d.role === 'local'));
});

test('missing include and unsafe include names produce warnings without affecting other projects', () => {
  const m = buildManifestFromDocuments({
    entryXml: '<manifest><include name="missing.xml"/><include name="../escape.xml"/><include name="C:/abs.xml"/><default revision="main"/><project name="Ok" path="ok"/></manifest>',
  });
  assert.equal(m.projects.length, 1);
  const codes = m.warnings.map((w) => w.code);
  assert.ok(codes.includes('include-missing'));
  assert.ok(codes.includes('unsafe-include-path'));
  assert.equal(m.includes.filter((e) => e.ok).length, 0);
});

test('XML security and malformed input: DTD/ENTITY rejected, comments/CDATA allowed, bad XML warns', () => {
  assert.equal(containsForbiddenXmlConstruct('<!DOCTYPE manifest [<!ENTITY x "y">]><manifest/>'), true);
  assert.equal(containsForbiddenXmlConstruct('<manifest><!-- <!DOCTYPE x> --></manifest>'), false);
  assert.equal(containsForbiddenXmlConstruct('<manifest><![CDATA[<!ENTITY x>]]></manifest>'), false);
  const evil = buildManifestFromDocuments({ entryXml: '<!DOCTYPE manifest [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]><manifest><project name="&b;" path="x"/></manifest>' });
  assert.equal(evil.projects.length, 0);
  assert.ok(evil.warnings.some((w) => w.code === 'xml-forbidden-construct'));
  const bad = buildManifestFromDocuments({ entryXml: '<manifest><project name="x" path="y"></manifest>' });
  assert.ok(bad.warnings.some((w) => w.code === 'xml-invalid'));
  assert.equal(bad.projects.length, 0);
  const wrongRoot = buildManifestFromDocuments({ entryXml: '<projects><project name="x" path="y"/></projects>' });
  assert.ok(wrongRoot.warnings.some((w) => w.code === 'invalid-root'));
  const comment = buildManifestFromDocuments({ entryXml: '<manifest><!-- <project name="commented" path="c"/> --><project name="Real" path="r"><!-- nested --></project></manifest>' });
  assert.deepEqual(comment.projects.map((p) => p.name), ['Real']);
});

test('unknown and unsupported tags and attributes are reported; XML entity escapes decode in attributes', () => {
  const m = buildManifestFromDocuments({
    entryXml: `<manifest version="1.0"><notice>ignored</notice><weird/><default revision="main"/><project name="A&amp;B" path="a&amp;b" groups="x y" custom="z"/><remote name="r" fetch="u" extra="v"/></manifest>`,
  });
  assert.equal(m.projects.length, 1);
  assert.equal(m.projects[0]!.name, 'A&B');
  assert.equal(m.projects[0]!.path, 'a&b');
  assert.equal(m.projects[0]!.attributes.custom, 'z');
  const codes = m.warnings.map((w) => w.code);
  assert.ok(codes.includes('unsupported-feature'));
  assert.ok(codes.includes('unknown-tag'));
  assert.ok(codes.includes('unknown-attribute'));
});

test('size, file-count and depth limits are enforced', () => {
  const huge = buildManifestFromDocuments({ entryXml: `<manifest><default revision="main"/><project name="A" path="a"/></manifest>`, limits: { maxDocumentBytes: 10 } });
  assert.ok(huge.warnings.some((w) => w.code === 'xml-too-large'));
  assert.equal(huge.projects.length, 0);

  const deepFiles: Record<string, string> = {};
  for (let i = 0; i < 8; i++) deepFiles[`.repo/manifests/d${i}.xml`] = `<manifest><include name="d${i + 1}.xml"/></manifest>`;
  const deep = buildManifestFromDocuments({ entryXml: '<manifest><include name="d0.xml"/></manifest>', files: deepFiles, limits: { maxIncludeDepth: 3, maxFiles: 100 } });
  assert.ok(deep.warnings.some((w) => w.code === 'include-depth-limit'));

  const many: Record<string, string> = {};
  for (let i = 0; i < 10; i++) many[`.repo/manifests/m${i}.xml`] = `<manifest><project name="P${i}" path="p${i}"/></manifest>`;
  let entry = '<manifest><default revision="main"/>';
  for (let i = 0; i < 10; i++) entry += `<include name="m${i}.xml"/>`;
  entry += '</manifest>';
  const limited = buildManifestFromDocuments({ entryXml: entry, files: many, limits: { maxFiles: 4, maxIncludeDepth: 20 } });
  assert.ok(limited.warnings.some((w) => w.code === 'include-file-limit'));
  assert.ok(limited.projects.length <= 3);
});

test('empty manifest warns and unsafe project paths are skipped', () => {
  const empty = buildManifestFromDocuments({ entryXml: '<manifest></manifest>' });
  assert.ok(empty.warnings.some((w) => w.code === 'empty-manifest'));
  const bad = buildManifestFromDocuments({ entryXml: '<manifest><default revision="main"/><project name="Bad" path="../outside"/><project name="Good" path="good"/></manifest>' });
  assert.deepEqual(bad.projects.map((p) => p.name), ['Good']);
  assert.ok(bad.warnings.some((w) => w.code === 'unsafe-project-path'));
});

test('loadManifestFromDisk reads entry, includes and local manifests and handles missing entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-manifest-'));
  try {
    const missing = loadManifestFromDisk(root);
    assert.ok(missing.warnings.some((w) => w.code === 'manifest-missing'));
    assert.equal(missing.projects.length, 0);
    const repo = path.join(root, '.repo');
    fs.mkdirSync(path.join(repo, 'manifests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'local_manifests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'manifest.xml'), '<manifest><default revision="main"/><include name="inc.xml"/><project name="Root" path="root"/></manifest>');
    fs.writeFileSync(path.join(repo, 'manifests', 'inc.xml'), '<manifest><project name="Inc" path="inc"/></manifest>');
    fs.writeFileSync(path.join(repo, 'local_manifests', 'b.xml'), '<manifest><project name="LocalB" path="lb"/></manifest>');
    fs.writeFileSync(path.join(repo, 'local_manifests', 'a.xml'), '<manifest><project name="LocalA" path="la"/></manifest>');
    fs.writeFileSync(path.join(repo, 'local_manifests', 'ignore.txt'), '<manifest></manifest>');
    const m = loadManifestFromDisk(root);
    assert.deepEqual(m.projects.map((p) => p.name), ['Inc', 'Root', 'LocalA', 'LocalB']);
    assert.deepEqual(m.documents.map((d) => d.role), ['entry', 'include', 'local', 'local']);
    assert.equal(m.root, path.resolve(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('disk reads reject symlinks that escape the workspace root, while allowing internal manifest symlinks', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-manifest-link-'));
  const root = path.join(parent, 'ws');
  const outside = path.join(parent, 'outside.xml');
  try {
    fs.mkdirSync(path.join(root, '.repo', 'manifests'), { recursive: true });
    fs.mkdirSync(path.join(root, '.repo', 'local_manifests'), { recursive: true });
    fs.writeFileSync(outside, '<manifest><project name="EvilEntry" path="evil-entry"/></manifest>');
    // Internal symlink: the real repo layout uses .repo/manifest.xml -> manifests/default.xml.
    fs.writeFileSync(path.join(root, '.repo', 'manifests', 'main.xml'), '<manifest><default revision="main"/><project name="Real" path="real"/><include name="escape.xml"/><include name="via-local.xml"/></manifest>');
    try {
      fs.symlinkSync(path.join(root, '.repo', 'manifests', 'main.xml'), path.join(root, '.repo', 'manifest.xml'), 'file');
      fs.symlinkSync(outside, path.join(root, '.repo', 'manifests', 'escape.xml'), 'file');
      fs.symlinkSync(outside, path.join(root, '.repo', 'local_manifests', 'linked.xml'), 'file');
    } catch (err) {
      t.skip(`symlinks are not available on this host: ${String(err)}`);
      return;
    }
    const m = loadManifestFromDisk(root);
    assert.deepEqual(m.projects.map((p) => p.name), ['Real']);
    assert.ok(m.warnings.some((w) => w.code === 'read-error' && w.source === '.repo/manifest.xml' && /链接|工作区之外/.test(w.message)));
    assert.ok(m.warnings.some((w) => w.code === 'read-error' && w.source === '.repo/local_manifests'));
    assert.ok(m.includes.some((e) => e.name === 'escape.xml' && !e.ok && e.reason === 'read-error'));
    assert.ok(!m.projects.some((p) => p.name === 'EvilEntry'));
    // The symlinked entry itself was allowed because its real target is inside the workspace.
    assert.equal(m.remotes.length, 0);
  } finally {
    try { fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
});

test('buildManifestFromDocuments returns isolated models', () => {
  const m1 = buildManifestFromDocuments({ entryXml: '<manifest><default revision="main"/><project name="A" path="a" groups="g"/></manifest>' });
  m1.projects[0]!.groups.push('mutated');
  m1.warnings.push({ code: 'mutated', message: 'x' });
  const m2 = buildManifestFromDocuments({ entryXml: '<manifest><default revision="main"/><project name="A" path="a" groups="g"/></manifest>' });
  assert.ok(!m2.projects[0]!.groups.includes('mutated'));
  assert.ok(!m2.warnings.some((w) => w.code === 'mutated'));
  assert.doesNotThrow(() => JSON.stringify(m1));
});

test('unborn-ish/empty revision warnings and odd attributes do not throw', () => {
  const m = buildManifestFromDocuments({ entryXml: `<manifest>
    <project name="NoRev" path="x"/>
    <project name="" path="y"/>
    <project name="OnlyName"/>
    <default revision="main" groups=""/>
    <project name="ExplicitEmptyGroups" path="z" groups=""/>
  </manifest>` });
  const codes = m.warnings.map((w) => w.code);
  assert.ok(codes.includes('missing-revision'));
  assert.ok(codes.includes('missing-attribute'));
  assert.ok(m.projects.some((p) => p.name === 'ExplicitEmptyGroups' && p.groupInfo.explicit === true));
});
