#!/usr/bin/env node
/**
 * Renders the real dashboard webview assets with the real demo workspace data
 * into static preview HTML files and Chrome screenshots for documentation.
 * This is a Chromium rendering of the webview content (not a VS Code window screenshot).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');
const { loadManifestFromDisk } = require('../out/core/manifest.js');
const { RepoStatusService } = require('../out/core/statusService.js');
const { detectGit, detectGitBash } = require('../out/core/environment.js');

const previewDir = path.join(projectRoot, 'demo', 'preview');
const workspaceRoot = path.join(projectRoot, 'demo', 'workspace');
fs.mkdirSync(previewDir, { recursive: true });

const git = await detectGit('git');
const bash = await detectGitBash({ gitPath: git.ok ? git.path : 'git' });
const model = loadManifestFromDisk(workspaceRoot);
const service = new RepoStatusService({ gitPath: git.ok ? git.path : 'git', timeoutMs: 20000, maxConcurrency: 6 });
const snapshot = await service.scan(model);
if (!snapshot) throw new Error('demo scan returned no snapshot');

const statuses = {};
for (const [id, st] of Object.entries(snapshot.statuses)) {
  statuses[id] = {
    ...st,
    changes: st.changes.slice(0, 80),
    changeTotal: st.changes.length,
    conflictCount: st.changes.filter((c) => c.kind === 'unmerged').length,
  };
}
const payload = {
  revision: 1,
  root: workspaceRoot,
  model,
  statuses,
  summary: snapshot.summary,
  scannedAt: snapshot.finishedAt,
  durationMs: snapshot.durationMs,
  generation: snapshot.generation,
  scanning: false,
  lastScanCancelled: false,
  progress: null,
  tools: { git, bash },
  settings: { repoCommand: 'repo', maxConcurrency: 6, timeoutSeconds: 20 },
  uiError: null,
  command: null,
};
const payloadJson = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// Extract the exact static HTML skeleton from the extension host source.
const extSource = fs.readFileSync(path.join(projectRoot, 'src', 'extension.ts'), 'utf8');
const htmlStart = extSource.indexOf('<!DOCTYPE html>');
const htmlEnd = extSource.indexOf('</html>', htmlStart) + '</html>'.length;
if (htmlStart < 0 || htmlEnd <= htmlStart) throw new Error('could not locate webview HTML template in src/extension.ts');
let html = extSource.slice(htmlStart, htmlEnd);
html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/i, '');
html = html.replace('${css}', '../../media/dashboard.css');
html = html.replace('${js}', '../../media/dashboard.js');
html = html.replace(/\$\{nonce\}/g, 'preview');
if (/\$\{[^}]+\}/.test(html)) throw new Error('unreplaced template placeholder in preview HTML');

const darkVars = `
:root {
  --vscode-font-family: "Segoe WPC", "Segoe UI", "Microsoft YaHei UI", sans-serif;
  --vscode-font-size: 13px;
  --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-editor-background: #1f1f1f;
  --vscode-sideBar-background: #181818;
  --vscode-editorWidget-background: #202020;
  --vscode-panel-border: #2b2b2b;
  --vscode-focusBorder: #3b8eea;
  --vscode-textLink-foreground: #4daafc;
  --vscode-textLink-activeForeground: #75c4ff;
  --vscode-button-background: #0078d4;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #026ec1;
  --vscode-button-secondaryBackground: #313131;
  --vscode-button-secondaryForeground: #cccccc;
  --vscode-button-secondaryHoverBackground: #3c3c3c;
  --vscode-input-background: #313131;
  --vscode-input-foreground: #cccccc;
  --vscode-input-placeholderForeground: #989898;
  --vscode-textCodeBlock-background: #181818;
  --vscode-notifications-background: #2b2b2b;
  --vscode-notifications-foreground: #cccccc;
  --vscode-notifications-border: #3c3c3c;
}`;
const lightVars = `
:root {
  --vscode-font-family: "Segoe WPC", "Segoe UI", "Microsoft YaHei UI", sans-serif;
  --vscode-font-size: 13px;
  --vscode-foreground: #3b3b3b;
  --vscode-descriptionForeground: #6f6f6f;
  --vscode-editor-background: #ffffff;
  --vscode-sideBar-background: #f8f8f8;
  --vscode-editorWidget-background: #f8f8f8;
  --vscode-panel-border: #e5e5e5;
  --vscode-focusBorder: #005fb8;
  --vscode-textLink-foreground: #005fb8;
  --vscode-textLink-activeForeground: #005fb8;
  --vscode-button-background: #005fb8;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #0258a8;
  --vscode-button-secondaryBackground: #e5e5e5;
  --vscode-button-secondaryForeground: #3b3b3b;
  --vscode-button-secondaryHoverBackground: #cccccc;
  --vscode-input-background: #ffffff;
  --vscode-input-foreground: #3b3b3b;
  --vscode-input-placeholderForeground: #767676;
  --vscode-textCodeBlock-background: #f2f2f2;
  --vscode-notifications-background: #ffffff;
  --vscode-notifications-foreground: #3b3b3b;
  --vscode-notifications-border: #e5e5e5;
}`;

function harness(variant, state, theme) {
  const shim = `<script>
(function () {
  var payload = ${payloadJson};
  var state = ${JSON.stringify(state)};
  window.acquireVsCodeApi = function () {
    return {
      postMessage: function (message) {
        if (message && message.type === 'ready') {
          setTimeout(function () { window.postMessage({ type: 'state', payload: payload }, '*'); }, 20);
        }
      },
      getState: function () { return state; },
      setState: function (next) { state = next; }
    };
  };
})();
</script>`;
  let out = html.replace('</head>', `<style>${theme === 'light' ? lightVars : darkVars}</style>\n</head>`);
  out = out.replace('<body>', `<body class="${theme === 'light' ? 'vscode-light' : 'vscode-dark'}">`);
  // Place the shim immediately before the dashboard script (after all static DOM).
  out = out.replace('<script nonce="preview" src="../../media/dashboard.js"></script>', `${shim}\n<script nonce="preview" src="../../media/dashboard.js"></script>`);
  if (!out.includes('acquireVsCodeApi = function')) throw new Error('shim injection failed');
  return out;
}

const demoCommand = {
  id: 1,
  command: 'sync',
  line: 'repo sync --jobs=8 -c --no-tags',
  status: 'succeeded',
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  exitCode: 0,
  log: [
    'Fetching:  0% (0/12)',
    'Fetching: 50% (6/12)',
    'Fetching: 100% (12/12), done.',
    'Checking out: 100% (12/12), done.',
    '',
  ].join('\n'),
  truncated: false,
};

function withPreviewAction(html, variant) {
  let out = html;
  if (variant.autoClick) {
    out = out.replace('</body>', `<script>setTimeout(function () { var b = document.querySelector('.cmd-btn[data-command="${variant.autoClick}"]'); if (b) b.click(); }, 350);</script>\n</body>`);
  }
  if (variant.demoCommand) {
    out = out.replace('</body>', `<script>setTimeout(function () { window.postMessage({ type: 'command', command: ${JSON.stringify(demoCommand).replace(/</g, '\\u003c')} }, '*'); }, 350);</script>\n</body>`);
  }
  return out;
}

const variants = [
  { name: 'projects-dark', file: 'projects-dark.html', state: { filter: 'all', query: '', groupFilter: '', expanded: [] }, theme: 'dark', size: [1440, 940] },
  { name: 'projects-light', file: 'projects-light.html', state: { filter: 'all', query: '', groupFilter: '', expanded: [] }, theme: 'light', size: [1440, 940] },
  { name: 'sync-modal-dark', file: 'sync-modal-dark.html', state: { filter: 'all', query: '', groupFilter: '', expanded: [] }, theme: 'dark', size: [1440, 980], autoClick: 'sync' },
  { name: 'console-dark', file: 'console-dark.html', state: { filter: 'all', query: '', groupFilter: '', expanded: [] }, theme: 'dark', size: [1440, 1220], demoCommand: true },
];
for (const v of variants) {
  fs.writeFileSync(path.join(previewDir, v.file), withPreviewAction(harness(v.file, v.state, v.theme), v), 'utf8');
}

const chromeCandidates = [
  process.env.CHROME_PATH,
  path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);
const chrome = chromeCandidates.find((p) => fs.existsSync(p));
if (!chrome) {
  console.log('Preview HTML files generated, but Chrome was not found for screenshots. Set CHROME_PATH.');
  process.exit(0);
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-preview-chrome-'));
try {
  for (const v of variants) {
    const htmlPath = path.join(previewDir, v.file);
    const url = 'file:///' + htmlPath.split(path.sep).join('/').replace(/ /g, '%20');
    const out = path.join(previewDir, v.name + '.png');
    execFileSync(chrome, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
      '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--user-data-dir=' + profile,
      '--window-size=' + v.size[0] + ',' + v.size[1],
      '--virtual-time-budget=4000',
      '--screenshot=' + out,
      url,
    ], { stdio: 'pipe', timeout: 60000 });
    console.log(`rendered ${path.relative(projectRoot, out)} (${fs.statSync(out).size} bytes)`);
  }
} finally {
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore temp profile leftovers */ }
}
