import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json')) as {
  name: string; publisher: string; version: string; main: string; private?: boolean;
  contributes: {
    viewsContainers: { activitybar: Array<{ icon: string }> };
    commands: Array<{ command: string; title: string }>;
    menus: Record<string, Array<{ command: string; when?: string }>>;
    configuration: { properties: Record<string, { default?: unknown; minimum?: number; maximum?: number }> };
  };
  scripts: Record<string, string>;
};

test('package.json contributes match implemented commands and files exist', () => {
  const ctx = read('src/extension.ts');
  const commands = pkg.contributes.commands.map((c) => c.command);
  assert.deepEqual(commands.sort(), [
    'repoWorkspace.chooseWorkspace',
    'repoWorkspace.copyProjectPath',
    'repoWorkspace.openDashboard',
    'repoWorkspace.openTerminal',
    'repoWorkspace.refresh',
    'repoWorkspace.revealProject',
    'repoWorkspace.setBashPath',
  ].sort());
  for (const c of commands) {
    assert.ok(ctx.includes(`registerCommand('${c}'`), `missing command registration: ${c}`);
  }
  for (const icon of pkg.contributes.viewsContainers.activitybar.map((v) => v.icon)) {
    assert.ok(fs.existsSync(path.join(root, icon)), `missing icon ${icon}`);
  }
  assert.ok(fs.existsSync(path.join(root, pkg.main.replace(/^\.\//, '').replace(/\.js$/, '') + '.ts')) || fs.existsSync(path.join(root, 'src', 'extension.ts')));
  assert.equal(pkg.name, 'repo-workspace');
  assert.equal(pkg.publisher, 'local');
  assert.equal(pkg.version, '0.0.1');
});

test('workspace settings expose documented defaults and bounds', () => {
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['repoWorkspace.gitPath']!.default, 'git');
  assert.equal(props['repoWorkspace.gitBashPath']!.default, '');
  assert.equal(props['repoWorkspace.repoCommand']!.default, 'repo');
  assert.equal(props['repoWorkspace.maxConcurrency']!.minimum, 1);
  assert.equal(props['repoWorkspace.maxConcurrency']!.maximum, 32);
  assert.equal(props['repoWorkspace.statusTimeoutSeconds']!.minimum, 5);
  assert.equal(props['repoWorkspace.statusTimeoutSeconds']!.maximum, 120);
});

test('dashboard JavaScript avoids HTML injection sinks and remote code', () => {
  const js = read('media/dashboard.js');
  assert.ok(!/\.innerHTML\s*=/.test(js), 'JS must not assign innerHTML');
  assert.ok(!/outerHTML|insertAdjacentHTML|document\.write/.test(js), 'JS must not use HTML string sinks');
  assert.ok(!/\beval\s*\(|new Function\s*\(/.test(js), 'JS must not evaluate strings');
  // The SVG namespace is not a network reference; URL placeholders are plain text in input fields.
  const jsWithoutNamespaces = js.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '').replace(/placeholder:\s*'[^']*'/g, '');
  assert.ok(!/https?:\/\//.test(jsWithoutNamespaces), 'dashboard JS must not reference remote URLs');
  assert.ok(!/fetch\s*\(|XMLHttpRequest|WebSocket/.test(js), 'dashboard JS must not open network channels');
  assert.ok(js.includes('acquireVsCodeApi()'));
  assert.ok(!/postMessage\(\s*\{\s*type:\s*['"]openProject['"][^}]*\}\s*\)/.test(js.replace(/\s+/g, ' ')), 'actions must go through token-bearing postAction');
});

test('webview CSP is strict and uses a per-load nonce plus local resources only', () => {
  const ext = read('src/extension.ts');
  assert.match(ext, /default-src 'none'/);
  assert.match(ext, /script-src 'nonce-\$\{nonce\}'/);
  assert.match(ext, /crypto\.randomBytes\(18\)/);
  assert.ok(!/unsafe-inline|unsafe-eval/.test(ext), 'CSP must not relax script/style policy');
  assert.ok(ext.includes("base-uri none"));
  assert.ok(ext.includes("form-action none"));
  assert.ok(ext.includes('localResourceRoots: [mediaRoot]'));
  // The HTML template must never interpolate manifest data; only asset URIs and the nonce.
  const htmlStart = ext.indexOf('private buildHtml');
  assert.ok(htmlStart > 0);
  const template = ext.slice(htmlStart, ext.indexOf('// -- webview messaging', htmlStart));
  const interpolations = template.match(/\$\{[^}]+\}/g) ?? [];
  for (const expr of interpolations) {
    assert.ok(/\b(csp|cspSource|nonce|css|js)\b/.test(expr), `unexpected interpolation in webview HTML: ${expr}`);
  }
});

test('dashboard CSS provides theme-aware variables, responsive layout and visible focus', () => {
  const css = read('media/dashboard.css');
  assert.ok(css.includes('--vscode-editor-background'));
  assert.ok(css.includes('--vscode-foreground'));
  assert.ok(css.includes('@media (max-width: 860px)'));
  assert.ok(css.includes(':focus-visible'));
  assert.ok(css.includes('prefers-reduced-motion'));
  assert.ok(css.includes('.repo-table'));
  assert.ok(css.includes('.console-panel'));
  assert.ok(css.includes('.modal-backdrop'));
  assert.ok(css.length > 4000);
  const js = read('media/dashboard.js');
  for (const token of ['renderTable', 'renderModal', 'renderCommand', 'renderMetrics', 'renderSetup', 'renderScanLine', 'renderToolWarning', 'openModal', 'submitModal', 'postAction']) {
    assert.ok(js.includes(token), `dashboard missing ${token}`);
  }
  assert.ok(fs.existsSync(path.join(root, 'media', 'dashboard.css')));
  assert.ok(fs.existsSync(path.join(root, 'media', 'dashboard.js')));
});

test('dashboard source references all static DOM ids used in the HTML template', () => {
  const ext = read('src/extension.ts');
  const htmlStart = ext.indexOf('private buildHtml');
  const template = ext.slice(htmlStart, ext.indexOf('// -- webview messaging', htmlStart));
  const ids = new Set<string>();
  for (const m of template.matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]!);
  const js = read('media/dashboard.js');
  const used = new Set<string>();
  for (const m of js.matchAll(/byId\('([^']+)'\)/g)) used.add(m[1]!);
  for (const id of used) assert.ok(ids.has(id), `dashboard JS references missing static id: ${id}`);
  for (const required of ['app', 'rootPath', 'workspaceBtn', 'refreshBtn', 'toolWarning', 'globalAlert', 'setupPanel', 'setupTitle', 'setupDesc', 'chooseBtn', 'emptyInitBtn', 'workspaceView', 'metrics', 'scanText', 'cancelScanBtn', 'progress', 'searchInput', 'statusFilter', 'groupFilter', 'filterSummary', 'repoTable', 'repoTableBody', 'tableEmpty', 'commandPanel', 'commandLine', 'commandState', 'copyLogBtn', 'cancelCommandBtn', 'closeCommandBtn', 'commandLog', 'commandStatus', 'commandStatusText', 'modalBackdrop', 'modal', 'modalTitle', 'modalCloseBtn', 'modalBody', 'modalError', 'modalPreview', 'modalCancelBtn', 'modalRunBtn', 'toast']) {
    assert.ok(ids.has(required), `missing static id: ${required}`);
  }
});

test('webview message handler allow-lists actions and validates revision token and project id', () => {
  const ext = read('src/extension.ts');
  assert.ok(ext.includes("type === 'openProject' || type === 'openTerminal' || type === 'copyPath'"));
  assert.match(ext, /msg\.token !== this\.revision/);
  assert.ok(ext.includes('allowedKeys'));
  assert.ok(ext.includes('openProject(msg.projectId'));
  assert.ok(ext.includes('const project = this.model.projects.find((p) => p.id === projectId)'));
  // Commands are structured: runCommand messages are validated and converted to argv by the core builder.
  assert.ok(ext.includes("type === 'runCommand'"));
  assert.ok(ext.includes('buildRepoCommand(commandName, options, { projects: projectNames })'));
  assert.ok(ext.includes('runShellCommand(this.bash.path'));
  // No shell command surfaces from webview: only fixed commands are wired.
  assert.ok(!/child_process|exec\(|spawn\(/.test(ext), 'extension should not spawn shells directly');
});

test('dashboard command UI exposes the five requested repo commands and no old manifest/history clutter', () => {
  const ext = read('src/extension.ts');
  const js = read('media/dashboard.js');
  for (const cmd of ['init', 'sync', 'upload', 'status', 'start']) {
    assert.ok(ext.includes(`data-command="${cmd}"`), `missing command button ${cmd}`);
    assert.ok(js.includes(`'${cmd}'`), `dashboard JS missing command ${cmd}`);
  }
  assert.ok(js.includes("type: 'runCommand'"));
  assert.ok(js.includes("type: 'cancelCommand'"));
  assert.ok(js.includes("type: 'pickFolder'"));
  assert.ok(ext.includes("type === 'cancelCommand'"));
  assert.ok(ext.includes("type === 'pickFolder'"));
  // The old verbose multi-tab copy is gone from the HTML/JS.
  assert.ok(!ext.includes('清单与历史'));
  assert.ok(!ext.includes('正在准备扫描'));
  assert.ok(!js.includes('renderManifest'));
  assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(js));
});
