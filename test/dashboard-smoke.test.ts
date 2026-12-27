/**
 * Executes the shipped media/dashboard.js inside a tiny fake DOM. It is not a
 * browser screenshot test; it exercises the real render/table/modal/command
 * code paths, including hostile text, with no runtime dependency.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { buildManifestFromDocuments } from '../src/core/manifest';
import { computeSummary, type ProjectStatus } from '../src/core/statusService';

const projectRoot = path.resolve(__dirname, '..', '..');
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

class FakeNode {
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  listeners = new Map<string, Array<(event: any) => void>>();
  _text = '';
  get firstChild(): FakeNode | null { return this.children[0] ?? null; }
  get textContent(): string { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(value: string) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = String(value);
  }
  appendChild(child: FakeNode): FakeNode {
    if (child instanceof FakeFragment) {
      for (const c of [...child.children]) this.appendChild(c);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const idx = this.children.indexOf(child);
    if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
    return child;
  }
  addEventListener(type: string, fn: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, extra: Record<string, unknown> = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ target: this, ...extra });
  }
}
class FakeText extends FakeNode { constructor(data: string) { super(); this._text = data; } }
class FakeFragment extends FakeNode {}

class FakeElement extends FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  className = '';
  id = '';
  hidden = false;
  disabled = false;
  checked = false;
  selected = false;
  open = false;
  title = '';
  value = '';
  type = '';
  placeholder = '';
  min = '';
  max = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  ownerDocument: FakeDocument;
  focused = false;
  constructor(tag: string, ownerDocument: FakeDocument) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
  }
  focus(): void { this.focused = true; }
  get classList() {
    const self = this;
    const classes = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add(...names: string[]) { const cl = classes(); for (const n of names) if (!cl.includes(n)) cl.push(n); self.className = cl.join(' '); },
      remove(...names: string[]) { self.className = classes().filter((c) => !names.includes(c)).join(' '); },
      contains(name: string) { return classes().includes(name); },
      toggle(name: string, force?: boolean) {
        const has = classes().includes(name);
        const on = force === undefined ? !has : Boolean(force);
        self.className = on ? (has ? classes() : [...classes(), name]).join(' ') : classes().filter((c) => c !== name).join(' ');
        return on;
      },
    };
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === 'class') this.className = String(value);
    else if (name === 'id') { this.id = String(value); this.ownerDocument.register(this); }
    else if (name === 'title') this.title = String(value);
    else if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
      this.dataset[key] = String(value);
    }
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  click(): void { this.dispatch('click'); }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const tag = cls ? null : selector.toUpperCase();
    const visit = (n: FakeNode): void => {
      for (const c of n.children) {
        if (c instanceof FakeElement) {
          if (cls ? c.classList.contains(cls) : c.tagName === tag) out.push(c);
          visit(c);
        }
      }
    };
    visit(this);
    return out;
  }
}

class FakeDocument {
  elements = new Map<string, FakeElement>();
  allElements: FakeElement[] = [];
  register(el: FakeElement): void { if (el.id) this.elements.set(el.id, el); }
  createElement(tag: string): FakeElement {
    const el = new FakeElement(tag, this);
    this.allElements.push(el);
    return el;
  }
  createElementNS(_ns: string, tag: string): FakeElement {
    const el = new FakeElement(tag, this);
    this.allElements.push(el);
    return el;
  }
  createTextNode(text: string): FakeText { return new FakeText(String(text)); }
  createDocumentFragment(): FakeFragment { return new FakeFragment(); }
  getElementById(id: string): FakeElement | null { return this.elements.get(id) ?? null; }
  querySelectorAll(selector: string): FakeElement[] {
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const tag = cls ? null : selector.toUpperCase();
    return this.allElements.filter((el) => (cls ? el.classList.contains(cls) : el.tagName === tag));
  }
}

function findButtons(root: FakeNode): FakeElement[] { return root instanceof FakeElement ? root.querySelectorAll('button') : []; }

test('dashboard.js table, filters, details, command modals, console and init flow work in a fake DOM', () => {
  const root = 'C:/demo/ws';
  const model = buildManifestFromDocuments({
    root,
    entryXml: `<manifest>
      <remote name="origin" fetch="https://example.invalid/platform/manifest" review="https://review.invalid/"/>
      <default revision="main" remote="origin" groups="base"/>
      <project name="platform/framework" path="frameworks/base" groups="p1"/>
      <include name="extra.xml"/>
      <project name="legacy/app" path="legacy/app" revision="refs/tags/v1.0"/>
      <remove-project name="legacy/app"/>
      <project name="legacy/app" path="legacy/app" revision="refs/tags/v2.0"/>
      <extend-project name="platform/framework" groups="demo-extra" revision="dev"/>
      <project name="vendor/broken" path="vendor/broken"/>
      <project name="vendor/missing" path="vendor/missing"/>
      <project name="pending/project" path="pending/project"/>
    </manifest>`,
    files: {
      '.repo/manifests/extra.xml': '<manifest><project name="vendor/extra" path="vendor/extra" groups="v"/></manifest>',
      '.repo/local_manifests/local.xml': '<manifest><include name="local-more.xml"/><project name="vendor/extra" path="vendor/extra" groups="local"/></manifest>',
      '.repo/local_manifests/local-more.xml': '<manifest><project name="local-only" path="local/only"/></manifest>',
    },
    locals: ['.repo/local_manifests/local.xml'],
  });
  assert.equal(model.projects.length, 7);
  const byName = (name: string) => model.projects.find((p) => p.name === name)!;

  const oid = '0123456789abcdef0123456789abcdef01234567';
  const commit = (subject: string, author = '开发 测试') => ({ hash: oid, shortHash: '0123456', authoredAt: '2026-12-20T08:00:00+08:00', author, subject });
  const mk = (name: string, patch: Partial<ProjectStatus> = {}): ProjectStatus => {
    const p = byName(name);
    return {
      id: p.id, name: p.name, path: p.path, absPath: 'C:/demo/ws/' + p.path, state: 'clean',
      branch: { oid, head: 'main', detached: false, unborn: false, upstream: 'origin/main' },
      aheadBehind: { ahead: 0, behind: 0 }, changes: [], commit: commit('chore: default subject'), scannedAt: '2026-12-24T10:00:00.000Z', durationMs: 12,
      ...patch,
    };
  };
  const hostile = '<img src=x onerror="alert(1)"> 新文件.txt';
  type PayloadStatus = ProjectStatus & { changeTotal?: number; conflictCount?: number };
  const statuses: Record<string, PayloadStatus> = {};
  for (const s of [
    mk('platform/framework', { aheadBehind: { ahead: 2, behind: 0 }, commit: commit('feat: framework <b>bold</b> & safe', 'Alice <script>') }),
    mk('legacy/app', { aheadBehind: { ahead: 0, behind: 1 }, commit: commit('legacy behind') }),
    mk('vendor/extra', {
      state: 'dirty',
      changes: [
        { kind: 'normal', xy: '.M', path: 'README.md' },
        { kind: 'untracked', xy: '??', path: hostile },
        { kind: 'renamed', xy: 'R.', path: 'new name.txt', origPath: 'old name.txt' },
        { kind: 'unmerged', xy: 'UU', path: 'conflict file.txt' },
      ],
      commit: commit('wip <script>alert(2)</script>'),
    }),
    mk('local-only', { branch: { oid: '', head: 'main', detached: false, unborn: true, upstream: '' }, aheadBehind: null, commit: null }),
    mk('vendor/broken', { state: 'error', errorKind: 'dubious-ownership', error: 'Git 拒绝读取该仓库（dubious ownership）。本扩展不会自动修改 safe.directory。', commit: null, durationMs: 5 }),
    mk('vendor/missing', { state: 'missing', errorKind: 'not-found', error: '项目目录不存在。', commit: null }),
  ]) statuses[s.id] = s;
  statuses[byName('vendor/extra').id]!.changeTotal = 4;
  statuses[byName('vendor/extra').id]!.conflictCount = 1;
  const summary = computeSummary(statuses, model.projects.length);
  assert.equal(summary.total, 7);
  assert.equal(summary.dirty, 1);
  assert.equal(summary.errors, 1);
  assert.equal(summary.missing, 1);

  const basePayload = {
    revision: 7, root, model, statuses, summary, scannedAt: '2026-12-24T10:01:00.000Z', durationMs: 321, generation: 3,
    scanning: false, lastScanCancelled: false, progress: null,
    tools: {
      git: { ok: true, path: 'D:/Git/cmd/git.exe', version: 'git version 2.56.0', source: 'path' },
      bash: { ok: true, path: 'D:/Git/bin/bash.exe', version: 'GNU bash 5.2.0', source: 'git-sibling' },
    },
    settings: { repoCommand: 'repo', maxConcurrency: 8, timeoutSeconds: 20 }, uiError: null, command: null,
  };

  // Static skeleton: all ids from the real HTML template plus the five command buttons.
  const document = new FakeDocument();
  const extensionSource = fs.readFileSync(path.join(projectRoot, 'src', 'extension.ts'), 'utf8');
  const start = extensionSource.indexOf('private buildHtml');
  const template = extensionSource.slice(start, extensionSource.indexOf('// -- webview messaging', start));
  for (const m of template.matchAll(/\bid="([^"]+)"/g)) {
    const id = m[1]!;
    const el = document.createElement(id.endsWith('Btn') || id.startsWith('tab') ? 'button' : 'div');
    el.setAttribute('id', id);
    if (id === 'modalBackdrop') el.hidden = true;
  }
  for (const m of template.matchAll(/class="cmd-btn"[^>]*data-command="([^"]+)"/g)) {
    const btn = document.createElement('button');
    btn.setAttribute('class', 'cmd-btn');
    btn.setAttribute('data-command', m[1]!);
  }
  const windowObj = {
    listeners: new Map<string, Array<(e: any) => void>>(),
    addEventListener(type: string, fn: (e: any) => void) { const l = this.listeners.get(type) ?? []; l.push(fn); this.listeners.set(type, l); },
  };
  const api = {
    savedState: null as unknown,
    posts: [] as Array<Record<string, unknown>>,
    postMessage(message: Record<string, unknown>) { this.posts.push(plain(message) as Record<string, unknown>); },
    getState() { return this.savedState; },
    setState(state: unknown) { this.savedState = plain(state); },
  };
  const sandbox: Record<string, unknown> = {
    document, window: windowObj, Node: FakeNode, acquireVsCodeApi: () => api, console,
    setTimeout: (fn: (...args: unknown[]) => void, ms?: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout,
  };
  vm.createContext(sandbox);
  const jsSource = fs.readFileSync(path.join(projectRoot, 'media', 'dashboard.js'), 'utf8');
  vm.runInContext(jsSource, sandbox, { filename: 'media/dashboard.js' });
  const send = (message: unknown): void => { for (const fn of windowObj.listeners.get('message') ?? []) fn({ data: message }); };
  const el = (id: string): FakeElement => { const e = document.getElementById(id); assert.ok(e, `missing #${id}`); return e as FakeElement; };
  const lastPost = () => plain(api.posts[api.posts.length - 1]);
  const tbody = el('repoTableBody');
  const rows = () => tbody.querySelectorAll('.repo-row');
  const rowByName = (name: string) => rows().find((r) => r.querySelector('.repo-name')?.textContent === name);
  const metric = (label: string) => findButtons(el('metrics')).find((b) => b.querySelector('.metric-label')?.textContent === label)!;
  const cmdBtn = (name: string) => document.querySelectorAll('.cmd-btn').find((b) => b.dataset.command === name)!;
  const modalInput = (id: string): FakeElement => { const e = document.getElementById('modal-field-' + id); assert.ok(e, `missing modal field #${id}`); return e as FakeElement; };

  assert.deepEqual(api.posts[0], { type: 'ready' });
  send({ type: 'state', payload: basePayload });

  // Layout, metrics, rows.
  assert.equal(el('setupPanel').hidden, true);
  assert.equal(el('workspaceView').hidden, false);
  assert.equal(el('toolWarning').hidden, true);
  assert.equal(el('rootPath').textContent, root);
  assert.equal(findButtons(el('metrics')).length, 6);
  assert.equal(metric('仓库').textContent.includes('7'), true);
  assert.equal(metric('有改动').textContent.includes('1'), true);
  assert.equal(rows().length, 7);
  assert.equal(el('repoTable').hidden, false);
  assert.equal(el('tableEmpty').hidden, true);
  assert.match(el('scanText').textContent, /更新于/);
  assert.equal(el('filterSummary').textContent, '7 个仓库');
  assert.ok(rowByName('platform/framework')!.textContent.includes('↑ 2'));
  assert.ok(rowByName('legacy/app')!.textContent.includes('↓ 1'));
  const dirtyRow = rowByName('vendor/extra')!;
  assert.ok(dirtyRow.textContent.includes('有改动'));
  assert.ok(dirtyRow.textContent.includes('冲突 1'));
  assert.ok(dirtyRow.querySelector('.change-count')!.textContent === '4');
  assert.ok(dirtyRow.textContent.includes('wip <script>alert(2)</script>'));
  assert.ok(rowByName('local-only')!.textContent.includes('尚无提交'));
  assert.ok(rowByName('vendor/broken')!.textContent.includes('失败'));
  assert.ok(rowByName('vendor/missing')!.textContent.includes('缺失'));
  assert.ok(rowByName('pending/project')!.textContent.includes('未扫描'));
  assert.ok(!document.allElements.some((e) => e.tagName === 'IMG' || e.tagName === 'SCRIPT'), 'no HTML elements should be created from untrusted strings');

  // Expand a row: changes, metadata, literal hostile text, copy path action.
  dirtyRow.click();
  const detail = tbody.querySelectorAll('.detail-row')[0]!;
  assert.ok(detail);
  const detailText = detail.textContent;
  for (const expected of ['README.md', hostile, 'new name.txt', 'old name.txt', 'conflict file.txt', '冲突', '本地覆写', 'revision', 'origin', 'local']) {
    assert.ok(detailText.includes(expected), `detail missing: ${expected}`);
  }
  detail.querySelector('.link-btn')!.click();
  assert.deepEqual(lastPost(), { type: 'copyPath', token: 7, projectId: byName('vendor/extra').id });
  rowByName('vendor/extra')!.click();
  assert.equal(tbody.querySelectorAll('.detail-row').length, 0);

  // Row action buttons and token-bearing messages.
  const actionButtons = rowByName('vendor/extra')!.querySelectorAll('.row-btn');
  assert.equal(actionButtons.length, 2);
  actionButtons[0]!.click();
  assert.deepEqual(lastPost(), { type: 'openProject', token: 7, projectId: byName('vendor/extra').id });
  actionButtons[1]!.click();
  assert.deepEqual(lastPost(), { type: 'openTerminal', token: 7, projectId: byName('vendor/extra').id });
  const missingButtons = rowByName('vendor/missing')!.querySelectorAll('.row-btn');
  assert.equal(missingButtons[0]!.disabled, true);
  assert.equal(missingButtons[1]!.disabled, true);

  // Metrics filter + table status filter + search + group filter.
  metric('有改动').click();
  assert.equal(rows().length, 1);
  assert.ok(rowByName('vendor/extra'));
  metric('仓库').click();
  assert.equal(rows().length, 7);
  el('statusFilter').value = 'clean';
  el('statusFilter').dispatch('change');
  assert.equal(rows().length, 3, 'clean: framework, legacy/app, local-only');
  el('statusFilter').value = 'all';
  el('statusFilter').dispatch('change');
  assert.equal(rows().length, 7);
  const search = el('searchInput');
  search.value = 'legacy';
  search.dispatch('input');
  assert.equal(rows().length, 1);
  assert.ok(rowByName('legacy/app'));
  search.value = 'refs/tags/v2.0';
  search.dispatch('input');
  assert.equal(rows().length, 1, 'manifest revision is searchable');
  search.value = '';
  search.dispatch('input');
  assert.equal(rows().length, 7);
  const groupFilter = el('groupFilter');
  const groupLabels = groupFilter.children.map((c) => c.textContent);
  assert.ok(groupLabels.includes('demo-extra (1)'), groupLabels.join(', '));
  assert.ok(groupLabels.includes('local (1)'));
  assert.ok(groupLabels.includes('base (5)'), groupLabels.join(', '));
  groupFilter.value = 'demo-extra';
  groupFilter.dispatch('change');
  assert.equal(rows().length, 1);
  assert.ok(rowByName('platform/framework'));
  groupFilter.value = 'base';
  groupFilter.dispatch('change');
  assert.equal(rows().length, 5);
  search.value = 'local';
  search.dispatch('input');
  assert.equal(rows().length, 1);
  assert.ok(rowByName('local-only'));
  search.value = 'no-such-project';
  search.dispatch('input');
  assert.equal(rows().length, 0);
  assert.equal(el('tableEmpty').hidden, false);
  el('tableEmpty').querySelector('button')!.click();
  assert.equal(el('searchInput').value, '');
  assert.equal(el('groupFilter').value, '');
  assert.equal(el('statusFilter').value, 'all');
  assert.equal(rows().length, 7);

  // Sync modal: values -> preview -> runCommand message.
  cmdBtn('sync').click();
  assert.equal(el('modalBackdrop').hidden, false);
  assert.equal(el('modalTitle').textContent, 'repo sync');
  assert.equal(el('modalPreview').textContent, 'repo sync -c --no-tags');
  const jobs = modalInput('jobs');
  jobs.value = '4';
  jobs.dispatch('input');
  assert.equal(el('modalPreview').textContent, 'repo sync --jobs=4 -c --no-tags');
  const syncSelects = el('modalBody').querySelectorAll('select');
  syncSelects[0]!.value = 'platform/framework';
  syncSelects[0]!.dispatch('change');
  const checkboxes = el('modalBody').querySelectorAll('input').filter((i) => i.type === 'checkbox');
  assert.equal(checkboxes.length, 6);
  const forceSync = checkboxes[4]!;
  forceSync.checked = true;
  forceSync.dispatch('change');
  assert.match(el('modalPreview').textContent, /--force-sync platform\/framework$/);
  el('modalRunBtn').click();
  assert.equal(el('modalBackdrop').hidden, true);
  assert.deepEqual(lastPost(), {
    type: 'runCommand', command: 'sync',
    options: { project: 'platform/framework', jobs: '4', currentBranch: true, noTags: true, optimizedFetch: false, detach: false, forceSync: true, prune: false },
  });

  // Running command -> console panel, disabled commands, cancel + finish + local close.
  const runningCommand = { id: 1, command: 'sync', line: 'repo sync --jobs=4 -c --no-tags --force-sync platform/framework', status: 'running', startedAt: '2026-12-24T10:02:00.000Z', log: 'Fetching…\n', truncated: false };
  send({ type: 'command', command: runningCommand });
  assert.equal(el('commandPanel').hidden, false);
  assert.ok(el('commandPanel').className.includes('state-running'));
  assert.equal(el('commandLine').textContent, runningCommand.line);
  assert.equal(el('commandState').textContent, '运行中');
  assert.equal(el('cancelCommandBtn').hidden, false);
  assert.equal(el('commandStatus').hidden, false);
  assert.ok(el('commandStatusText').textContent.includes('正在运行 sync'));
  assert.ok(document.querySelectorAll('.cmd-btn').every((b) => b.disabled === true));
  assert.ok(el('commandLog').textContent.includes('Fetching'));
  el('cancelCommandBtn').click();
  assert.deepEqual(lastPost(), { type: 'cancelCommand' });
  const finished = { ...runningCommand, status: 'succeeded', exitCode: 0, finishedAt: '2026-12-24T10:03:00.000Z', log: 'Fetching…\nDone\n' };
  send({ type: 'command', command: finished });
  assert.equal(el('commandState').textContent, '已完成 · exit 0');
  assert.equal(el('cancelCommandBtn').hidden, true);
  assert.equal(el('commandStatus').hidden, true);
  assert.ok(document.querySelectorAll('.cmd-btn').every((b) => b.disabled === false));
  send({ type: 'state', payload: { ...basePayload, revision: 8, command: finished } });
  assert.equal(el('commandPanel').hidden, false);
  el('closeCommandBtn').click();
  assert.equal(el('commandPanel').hidden, true);
  send({ type: 'command', command: { ...finished, log: 'late log line\n' } });
  assert.equal(el('commandPanel').hidden, true, 'a locally closed console stays closed for the same command id');
  assert.equal(el('commandLog').textContent, 'Fetching…\nDone\n');

  // Upload modal: branch modes and reviewers; interactive terminal hint.
  cmdBtn('upload').click();
  assert.equal(el('modalTitle').textContent, 'repo upload');
  assert.ok(el('modalBody').textContent.includes('Git Bash 终端'));
  assert.equal(el('modalPreview').textContent, 'repo upload');
  let uploadSelects = el('modalBody').querySelectorAll('select');
  uploadSelects[1]!.value = 'specific';
  uploadSelects[1]!.dispatch('change');
  assert.ok(el('modalBody').querySelectorAll('input').some((i) => i.id === 'modal-field-branch'), 'specific mode reveals branch input');
  const ub = modalInput('branch');
  ub.value = 'feature/x';
  ub.dispatch('input');
  const rev = modalInput('reviewers');
  rev.value = 'alice@example.invalid';
  rev.dispatch('input');
  assert.equal(el('modalPreview').textContent, 'repo upload --br=feature/x --re=alice@example.invalid');
  // Switch to current-branch mode.
  uploadSelects = el('modalBody').querySelectorAll('select');
  uploadSelects[1]!.value = 'current';
  uploadSelects[1]!.dispatch('change');
  assert.ok(!el('modalBody').querySelectorAll('input').some((i) => i.id === 'modal-field-branch'), 'branch input hidden unless specific');
  assert.equal(el('modalPreview').textContent, 'repo upload -c --re=alice@example.invalid');
  uploadSelects = el('modalBody').querySelectorAll('select');
  uploadSelects[1]!.value = 'specific';
  uploadSelects[1]!.dispatch('change');
  modalInput('branch').value = 'feature/x';
  modalInput('branch').dispatch('input');
  el('modalRunBtn').click();
  assert.deepEqual(lastPost(), {
    type: 'runCommand', command: 'upload',
    options: { project: '', branchMode: 'specific', branch: 'feature/x', reviewers: 'alice@example.invalid', cc: '' },
  });

  // Start modal validation, conditional fields and preview.
  cmdBtn('start').click();
  assert.equal(el('modalTitle').textContent, 'repo start');
  el('modalRunBtn').click();
  assert.equal(el('modalError').hidden, false);
  assert.ok(el('modalError').textContent.includes('新分支名'));
  const sb = modalInput('branch');
  sb.value = 'feature/demo';
  sb.dispatch('input');
  assert.equal(el('modalPreview').textContent, 'repo start feature/demo --all');
  let startSelects = el('modalBody').querySelectorAll('select');
  assert.equal(startSelects.length, 1);
  startSelects[0]!.value = 'project';
  startSelects[0]!.dispatch('change');
  startSelects = el('modalBody').querySelectorAll('select');
  assert.equal(startSelects.length, 2);
  startSelects[1]!.value = 'platform/framework';
  startSelects[1]!.dispatch('change');
  assert.equal(el('modalPreview').textContent, 'repo start feature/demo platform/framework');
  el('modalRunBtn').click();
  assert.deepEqual(lastPost(), {
    type: 'runCommand', command: 'start',
    options: { branch: 'feature/demo', scope: 'project', project: 'platform/framework' },
  });
  el('modalCloseBtn').click();
  assert.equal(el('modalBackdrop').hidden, true);

  // Notice toast.
  send({ type: 'notice', level: 'error', message: '测试错误：目录不存在' });
  assert.equal(el('toast').hidden, false);
  assert.ok(el('toast').classList.contains('is-error'));
  assert.equal(el('toast').textContent, '测试错误：目录不存在');

  // Empty state + init modal + folder picker + preview quoting + submission.
  const noRootPayload = { ...basePayload, revision: 20, root: null, model: null, statuses: {}, summary: null, scannedAt: null, durationMs: null, generation: null, command: null };
  send({ type: 'state', payload: noRootPayload });
  assert.equal(el('setupPanel').hidden, false);
  assert.equal(el('workspaceView').hidden, true);
  assert.equal(el('setupTitle').textContent, '选择工作区');
  assert.equal(el('rootPath').textContent, '未选择');
  el('emptyInitBtn').click();
  assert.equal(el('modalBackdrop').hidden, false);
  assert.equal(el('modalTitle').textContent, 'repo init');
  el('modalRunBtn').click();
  assert.equal(el('modalError').hidden, false);
  assert.ok(el('modalError').textContent.includes('工作区目录'));
  send({ type: 'folderPicked', path: 'C:\\demo\\new-ws' });
  assert.equal(modalInput('dir').value, 'C:\\demo\\new-ws');
  const initUrl = modalInput('url');
  initUrl.value = 'https://example.invalid/manifest?x=1&y=2';
  initUrl.dispatch('input');
  assert.ok(el('modalPreview').textContent.includes("'https://example.invalid/manifest?x=1&y=2'"));
  el('modalRunBtn').click();
  assert.equal(el('modalBackdrop').hidden, true);
  assert.deepEqual(lastPost(), {
    type: 'runCommand', command: 'init',
    options: { dir: 'C:\\demo\\new-ws', url: 'https://example.invalid/manifest?x=1&y=2', branch: '', manifest: '', groups: '', depth: '', repoUrl: '' },
  });

  // Progress ticks with the same revision only update the scan line and keep row DOM identity.
  send({ type: 'state', payload: basePayload });
  const beforeRow = rows()[0]!;
  send({ type: 'state', payload: { ...basePayload, scanning: true, progress: { completed: 0, total: 7 }, lastScanCancelled: false, command: null } });
  assert.equal(el('progress').hidden, false);
  assert.equal(el('refreshBtn').disabled, true);
  assert.equal(el('cancelScanBtn').hidden, false);
  assert.match(el('scanText').textContent, /扫描中 0\/7/);
  const ticking = rows()[0]!;
  send({ type: 'state', payload: { ...basePayload, scanning: true, progress: { completed: 4, total: 7 }, lastScanCancelled: false, command: null } });
  assert.equal(rows()[0], ticking, 'same-revision progress must not rebuild the table');
  assert.ok(beforeRow);
  assert.equal(el('progress').value, 4);
  assert.match(el('scanText').textContent, /扫描中 4\/7/);
  el('cancelScanBtn').click();
  assert.deepEqual(lastPost(), { type: 'cancelScan' });
  send({ type: 'state', payload: { ...basePayload, scanning: false, progress: null } });

  // Missing tools are surfaced compactly with a settings shortcut.
  send({ type: 'state', payload: { ...basePayload, revision: 30, tools: { git: { ok: false, error: 'not found' }, bash: { ok: false, error: 'bash not found' } } } });
  assert.equal(el('toolWarning').hidden, false);
  assert.ok(el('toolWarning').textContent.includes('Git 不可用'));
  assert.ok(el('toolWarning').textContent.includes('Git Bash 未配置'));
  findButtons(el('toolWarning')).find((b) => b.textContent === '设置路径')!.click();
  assert.deepEqual(lastPost(), { type: 'setBashPath' });

  // Fixed header buttons.
  el('refreshBtn').click();
  assert.deepEqual(lastPost(), { type: 'refresh' });
  el('workspaceBtn').click();
  assert.deepEqual(lastPost(), { type: 'chooseWorkspace' });

  // Persisted UI state includes filters/search/group/expanded rows.
  const saved = api.savedState as Record<string, unknown>;
  assert.ok(saved && typeof saved === 'object');
  assert.equal(saved.filter, 'all');
  assert.equal(saved.query, '');
  assert.equal(saved.groupFilter, '');
});
