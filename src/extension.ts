/**
 * Repo Workspace — VS Code host.
 *
 * Owns the selected workspace, manifest model, read-only Git status scans, the
 * project tree and the dashboard webview. Repo CLI commands (init / sync /
 * upload / status / start) are built from validated structured input in
 * core/repoCommands.ts and run only on explicit user action.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { runShellCommand, type ShellRunHandle, type ShellRunResult } from './core/commandRunner';
import { detectGit, detectGitBash, type ToolInfo } from './core/environment';
import { loadManifestFromDisk } from './core/manifest';
import { displayPathForProject } from './core/paths';
import { buildRepoCommand, formatCommandLine, isRepoCommandName, type RepoCommandName } from './core/repoCommands';
import { RepoStatusService, type ScanProgress, type ScanSnapshot } from './core/statusService';
import type { ManifestModel, RepoProject } from './core/types';

const VIEW_ID = 'repoWorkspace.projects';
const PANEL_VIEW_TYPE = 'repoWorkspace.dashboard';
const ROOT_STATE_KEY = 'repoWorkspace.selectedRoot';
const CHANGES_SENT_PER_PROJECT = 80;
const MAX_COMMAND_LOG_CHARS = 220_000;

interface Settings {
  gitPath: string;
  gitBashPath: string;
  repoCommand: string;
  maxConcurrency: number;
  timeoutSeconds: number;
}

interface CommandRunState {
  id: number;
  command: RepoCommandName;
  line: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  log: string;
  truncated: boolean;
}

function readSettings(): Settings {
  const cfg = vscode.workspace.getConfiguration('repoWorkspace');
  const maxConcurrency = Math.max(1, Math.min(32, Number(cfg.get<number>('maxConcurrency', 8)) || 8));
  const timeoutSeconds = Math.max(5, Math.min(120, Number(cfg.get<number>('statusTimeoutSeconds', 20)) || 20));
  return {
    gitPath: (cfg.get<string>('gitPath', 'git') || 'git').trim() || 'git',
    gitBashPath: (cfg.get<string>('gitBashPath', '') || '').trim(),
    repoCommand: (cfg.get<string>('repoCommand', 'repo') || 'repo').trim() || 'repo',
    maxConcurrency,
    timeoutSeconds,
  };
}

function isDirectory(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isRepoRoot(p: string): boolean {
  return fs.existsSync(path.join(p, '.repo'));
}

/** Map a chosen folder (workspace root, or `.repo` itself) to the root containing `.repo`. */
function normalizeChosenRoot(chosen: string): string | null {
  const resolved = path.resolve(chosen);
  if (isRepoRoot(resolved)) return resolved;
  const base = path.basename(resolved).toLowerCase();
  if (base === '.repo' && isRepoRoot(path.dirname(resolved))) return path.dirname(resolved);
  if (base === 'manifests') {
    const repoDir = path.dirname(resolved);
    if (path.basename(repoDir).toLowerCase() === '.repo' && isRepoRoot(path.dirname(repoDir))) return path.dirname(repoDir);
  }
  return null;
}

function findWorkspaceRoot(folders: readonly vscode.WorkspaceFolder[] | undefined, preferred?: string): string | null {
  if (preferred) {
    const mapped = normalizeChosenRoot(preferred);
    if (mapped) return mapped;
  }
  let fallback: string | null = null;
  for (const f of folders ?? []) {
    const mapped = normalizeChosenRoot(f.uri.fsPath);
    if (!mapped) continue;
    if (fs.existsSync(path.join(mapped, '.repo', 'manifest.xml'))) return mapped;
    fallback ??= mapped;
  }
  return fallback;
}

class ProjectTreeItem extends vscode.TreeItem {
  constructor(readonly project: RepoProject, readonly absPath: string, state: string, description: string, tooltip: string) {
    super(project.name, vscode.TreeItemCollapsibleState.None);
    this.id = project.id;
    this.contextValue = 'repoProject';
    this.description = description;
    this.tooltip = tooltip;
    this.iconPath = state === 'dirty'
      ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.orange'))
      : state === 'clean'
        ? new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'))
        : state === 'missing'
          ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'))
          : state === 'scanning' || state === 'pending'
            ? new vscode.ThemeIcon('sync~spin')
            : new vscode.ThemeIcon('error', new vscode.ThemeColor('list.errorForeground'));
    this.command = { command: 'repoWorkspace.revealProject', title: '打开项目', arguments: [this] };
    this.accessibilityInformation = { label: `${project.name}，${project.path}，${description}` };
  }
}

class ProjectTreeProvider implements vscode.TreeDataProvider<ProjectTreeItem> {
  private readonly emitter = new vscode.EventEmitter<ProjectTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(private readonly controller: WorkspaceController) {}
  refresh(): void { this.emitter.fire(undefined); }
  getTreeItem(element: ProjectTreeItem): vscode.TreeItem { return element; }
  getChildren(element?: ProjectTreeItem): ProjectTreeItem[] {
    if (element) return [];
    const { model, snapshot, scanning } = this.controller.view();
    if (!model) return [];
    return model.projects.map((p) => {
      const st = snapshot?.statuses[p.id];
      const abs = displayPathForProject(model.root, p.path);
      if (!st) {
        return new ProjectTreeItem(p, abs, scanning ? 'scanning' : 'pending', scanning ? '扫描中…' : '未扫描', `${p.name}\n${abs}\n${scanning ? '正在查询状态…' : '尚未扫描'}`);
      }
      let state = st.state;
      let desc = '';
      if (st.state === 'clean' || st.state === 'dirty') {
        const branch = st.branch.unborn ? '尚无提交' : st.branch.detached ? `detached @ ${st.branch.oid.slice(0, 8)}` : st.branch.head || 'HEAD';
        const counters: string[] = [];
        if (st.aheadBehind?.ahead) counters.push(`↑${st.aheadBehind.ahead}`);
        if (st.aheadBehind?.behind) counters.push(`↓${st.aheadBehind.behind}`);
        if (st.changes.length) counters.push(`${st.changes.length} 项改动`);
        desc = `${branch}${counters.length ? ` · ${counters.join(' ')}` : ''}`;
      } else if (st.state === 'missing') { state = 'missing'; desc = '目录不存在'; }
      else if (st.state === 'not-git') desc = '不是 Git 仓库';
      else if (st.state === 'cancelled') desc = '已取消';
      else desc = '读取失败';
      const lines = [
        p.name, abs,
        `状态：${st.state === 'clean' ? '干净' : st.state === 'dirty' ? '有未提交改动' : desc}`,
        `分支：${st.branch.head || st.branch.oid || '—'}${st.branch.upstream ? ` → ${st.branch.upstream}` : ''}`,
        st.commit ? `最近提交：${st.commit.shortHash} ${st.commit.subject}` : '',
        st.error || st.commitError || '',
      ].filter((l) => l.length > 0);
      return new ProjectTreeItem(p, abs, state, desc, lines.join('\n'));
    });
  }
}

interface WorkspaceViewState {
  model: ManifestModel | null;
  snapshot: ScanSnapshot | null;
  scanning: boolean;
}

export class WorkspaceController implements vscode.Disposable {
  private model: ManifestModel | null = null;
  private root: string | null = null;
  private snapshot: ScanSnapshot | null = null;
  private manifestSignature = '';
  private scanning = false;
  private lastScanCancelled = false;
  private scanToken = 0;
  private progress: ScanProgress | null = null;
  private revision = 0;
  private git: ToolInfo = { ok: false, path: 'git', source: 'not-found' };
  private bash: ToolInfo = { ok: false, path: '', source: 'not-found' };
  private service: RepoStatusService | null = null;
  private panel: vscode.WebviewPanel | null = null;
  private panelReady = false;
  private readonly treeProvider: ProjectTreeProvider;
  private readonly terminals = new Map<string, { term: vscode.Terminal; absPath: string }>();
  private readonly disposables: vscode.Disposable[] = [];
  private refreshInFlight: Promise<void> | null = null;
  private disposed = false;
  private lastUiError: string | null = null;

  // Long-running `repo` command state (only one at a time).
  private command: CommandRunState | null = null;
  private commandHandle: ShellRunHandle | null = null;
  private commandSeq = 0;
  private commandFlushTimer: NodeJS.Timeout | null = null;

  constructor(private readonly context: vscode.ExtensionContext, private readonly output: vscode.OutputChannel) {
    this.treeProvider = new ProjectTreeProvider(this);
    this.context.subscriptions.push(this.treeProvider.onDidChangeTreeData(() => { /* event only */ }));
  }

  // -- lifecycle -----------------------------------------------------------

  async initialize(restorePanel?: vscode.WebviewPanel): Promise<void> {
    if (restorePanel) this.adoptPanel(restorePanel);
    this.root = findWorkspaceRoot(vscode.workspace.workspaceFolders, this.context.workspaceState.get<string>(ROOT_STATE_KEY));
    await this.reloadTools();
    this.reloadManifest();
    this.publish('initialize');
    if (this.root && !restorePanel) void this.refresh(false);
  }

  private async reloadTools(): Promise<void> {
    const settings = readSettings();
    try {
      this.git = await detectGit(settings.gitPath);
    } catch (err) {
      this.git = { ok: false, path: settings.gitPath, source: 'not-found', error: `探测 Git 失败：${String(err)}` };
    }
    try {
      this.bash = await detectGitBash({ configured: settings.gitBashPath, gitPath: this.git.ok ? this.git.path : settings.gitPath, platform: process.platform });
    } catch (err) {
      this.bash = { ok: false, path: settings.gitBashPath, source: 'not-found', error: `探测 Git Bash 失败：${String(err)}` };
    }
    this.output.appendLine(`[tools] git=${this.git.ok ? `${this.git.path} (${this.git.version ?? ''})` : `不可用：${this.git.error ?? ''}`}`);
    this.output.appendLine(`[tools] bash=${this.bash.ok ? `${this.bash.path} (${this.bash.version ?? ''})` : `不可用：${this.bash.error ?? ''}`}`);
  }

  private reloadManifest(): void {
    const settings = readSettings();
    const root = this.root;
    if (!root) {
      this.model = null;
      this.snapshot = null;
      this.manifestSignature = '';
      this.service = null;
      return;
    }
    const model = loadManifestFromDisk(root);
    const signature = JSON.stringify([model.projects.map((p) => [p.id, p.name, p.path, p.revision]), model.removed.map((t) => [t.name, t.path, t.readded]), model.manifestPath]);
    const changed = signature !== this.manifestSignature;
    this.model = model;
    this.manifestSignature = signature;
    this.service = new RepoStatusService({
      gitPath: this.git.ok ? this.git.path : settings.gitPath,
      timeoutMs: settings.timeoutSeconds * 1000,
      maxConcurrency: settings.maxConcurrency,
    });
    if (changed) {
      this.snapshot = null;
      this.progress = null;
      this.lastScanCancelled = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.scanToken++;
    this.service?.cancel();
    this.cancelRepoCommand();
    if (this.commandFlushTimer) { clearTimeout(this.commandFlushTimer); this.commandFlushTimer = null; }
    this.panel?.dispose();
    for (const d of this.disposables.splice(0)) { try { d.dispose(); } catch { /* ignore */ } }
  }

  // -- data access for tree / commands ------------------------------------

  view(): WorkspaceViewState {
    return { model: this.model, snapshot: this.snapshot, scanning: this.scanning };
  }

  getProject(projectId: string): { model: ManifestModel; project: RepoProject; absPath: string } | null {
    if (!this.model || !this.root) return null;
    const project = this.model.projects.find((p) => p.id === projectId);
    if (!project) return null;
    return { model: this.model, project, absPath: displayPathForProject(this.root, project.path) };
  }

  resolveProjectArg(arg: unknown): { project: RepoProject; absPath: string } | null {
    if (!this.model || !this.root) return null;
    let id: string | undefined;
    if (typeof arg === 'string') id = arg;
    else if (arg instanceof ProjectTreeItem) id = arg.project.id;
    else if (arg && typeof arg === 'object') {
      const maybe = arg as { projectId?: unknown; project?: { id?: unknown }; id?: unknown };
      if (typeof maybe.projectId === 'string') id = maybe.projectId;
      else if (maybe.project && typeof maybe.project.id === 'string') id = maybe.project.id;
      else if (typeof maybe.id === 'string') id = maybe.id;
    }
    if (!id) return null;
    const found = this.getProject(id);
    return found ? { project: found.project, absPath: found.absPath } : null;
  }

  // -- refresh / scan ------------------------------------------------------

  refresh(showMessage = true): Promise<void> {
    const token = ++this.scanToken;
    this.service?.cancel();
    const p = this.doRefresh(token, showMessage).finally(() => {
      if (this.refreshInFlight === p) this.refreshInFlight = null;
    });
    this.refreshInFlight = p;
    return p;
  }

  private async doRefresh(token: number, showMessage: boolean): Promise<void> {
    const settings = readSettings();
    await this.reloadTools();
    if (token !== this.scanToken || this.disposed) return;
    this.reloadManifest();
    const model = this.model;
    const service = this.service;
    this.lastUiError = null;
    if (!model || !service) {
      this.scanning = false;
      this.treeProvider.refresh();
      this.publish('no-root');
      return;
    }
    this.scanning = true;
    this.lastScanCancelled = false;
    this.progress = { generation: token, completed: 0, total: model.projects.length, running: 0 };
    this.treeProvider.refresh();
    this.publish('scan-start');
    let progressScheduled = false;
    const snapshot = await service.scan(model, {
      onProgress: (progress) => {
        if (token !== this.scanToken) return;
        this.progress = progress;
        if (!progressScheduled) {
          progressScheduled = true;
          setTimeout(() => {
            progressScheduled = false;
            if (token === this.scanToken && this.scanning) this.publish('scan-progress');
          }, 80);
        }
      },
    });
    if (token !== this.scanToken || !service) return;
    if (snapshot) {
      this.snapshot = snapshot;
      this.progress = { generation: snapshot.generation, completed: snapshot.summary.total, total: snapshot.summary.total, running: 0 };
      this.output.appendLine(`[scan] ${new Date().toISOString()} ${this.root} total=${snapshot.summary.total} clean=${snapshot.summary.clean} dirty=${snapshot.summary.dirty} missing=${snapshot.summary.missing} errors=${snapshot.summary.errors} duration=${snapshot.durationMs}ms`);
    } else {
      this.lastScanCancelled = true;
      this.output.appendLine(`[scan] ${new Date().toISOString()} cancelled`);
    }
    this.scanning = false;
    this.treeProvider.refresh();
    this.publish('scan-end');
    if (showMessage && !this.disposed) {
      if (snapshot) {
        const s = snapshot.summary;
        const msg = `扫描完成：${s.total} 个仓库，${s.dirty} 个有改动，${s.clean} 个干净${s.missing ? `，${s.missing} 个缺失` : ''}${s.errors ? `，${s.errors} 个失败` : ''}。`;
        if (s.errors + s.missing + s.notGit > 0) void vscode.window.showWarningMessage(msg);
        else void vscode.window.showInformationMessage(msg);
      } else {
        void vscode.window.showInformationMessage('扫描已取消。');
      }
    }
  }

  cancelScan(): void { this.service?.cancel(); }

  // -- dashboard webview ---------------------------------------------------

  hasPanel(): boolean { return this.panel !== null; }

  async openDashboard(): Promise<void> {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      this.publish('reveal');
      return;
    }
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel(PANEL_VIEW_TYPE, 'Repo Workspace', vscode.ViewColumn.One, {
      enableScripts: true,
      retainContextWhenHidden: true,
      enableFindWidget: false,
      localResourceRoots: [mediaRoot],
    });
    panel.iconPath = vscode.Uri.joinPath(mediaRoot, 'repo-workspace.svg');
    this.adoptPanel(panel);
    if (!this.model && this.root) this.reloadManifest();
    this.publish('panel-opened');
  }

  restorePanel(panel: vscode.WebviewPanel): void {
    this.adoptPanel(panel);
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'repo-workspace.svg');
  }

  private adoptPanel(panel: vscode.WebviewPanel): void {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    panel.webview.html = this.buildHtml(panel.webview, mediaRoot);
    this.panel = panel;
    this.panelReady = false;
    this.disposables.push(panel.webview.onDidReceiveMessage((msg) => { void this.onWebviewMessage(msg); }));
    this.disposables.push(panel.onDidDispose(() => {
      if (this.panel === panel) { this.panel = null; this.panelReady = false; }
    }));
  }

  private buildHtml(webview: vscode.Webview, mediaRoot: vscode.Uri): string {
    const nonce = crypto.randomBytes(18).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'dashboard.css')).toString();
    const js = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'dashboard.js')).toString();
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      'base-uri none',
      'form-action none',
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Repo Workspace</title>
<link rel="stylesheet" href="${css}">
</head>
<body>
<a class="skip-link" href="#repoTable">跳到仓库列表</a>
<div id="app" class="app" aria-busy="true">
  <header class="topbar">
    <div class="brand">
      <svg class="brand-mark" viewBox="0 0 48 48" width="30" height="30" aria-hidden="true" focusable="false">
        <defs><linearGradient id="rw-brand-gradient" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22b8a6"/><stop offset="0.55" stop-color="#1686c9"/><stop offset="1" stop-color="#5b5bd6"/></linearGradient></defs>
        <rect x="1" y="1" width="46" height="46" rx="13" fill="url(#rw-brand-gradient)"/>
        <g fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round">
          <rect x="9" y="9" width="30" height="30" rx="7" opacity="0.35"/>
          <path d="M16 17h16M16 24h16M16 31h9"/>
          <circle cx="15.2" cy="17" r="1.9" fill="#ffffff" stroke="none"/>
          <circle cx="15.2" cy="24" r="1.9" fill="#ffffff" stroke="none"/>
          <circle cx="15.2" cy="31" r="1.9" fill="#ffffff" stroke="none"/>
          <circle cx="32.5" cy="31" r="2.6" fill="#ffffff" stroke="none"/>
        </g>
      </svg>
      <span class="brand-name">Repo Workspace</span>
    </div>
    <div class="topbar-right">
      <button id="workspaceBtn" class="workspace-pill" type="button" title="切换工作区">
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h5l2 2h8A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>
        <span id="rootPath" class="workspace-path mono">未选择</span>
      </button>
      <button id="refreshBtn" class="icon-btn" type="button" aria-label="刷新仓库状态" title="刷新仓库状态">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>
  </header>
  <main class="content">
    <section class="command-bar" aria-label="repo 命令">
      <button class="cmd-btn" type="button" data-command="init"><span class="cmd-prefix">repo</span><span class="cmd-name">init</span></button>
      <button class="cmd-btn" type="button" data-command="sync"><span class="cmd-prefix">repo</span><span class="cmd-name">sync</span></button>
      <button class="cmd-btn" type="button" data-command="upload"><span class="cmd-prefix">repo</span><span class="cmd-name">upload</span></button>
      <button class="cmd-btn" type="button" data-command="status"><span class="cmd-prefix">repo</span><span class="cmd-name">status</span></button>
      <button class="cmd-btn" type="button" data-command="start"><span class="cmd-prefix">repo</span><span class="cmd-name">start</span></button>
      <span id="commandStatus" class="command-status" hidden><span class="spinner" aria-hidden="true"></span><span id="commandStatusText"></span></span>
    </section>
    <div id="toolWarning" class="tool-warning" hidden></div>
    <div id="globalAlert" class="alert" role="alert" hidden></div>
    <section id="setupPanel" class="empty-state" hidden>
      <svg class="empty-art" viewBox="0 0 48 48" width="46" height="46" aria-hidden="true"><rect x="5" y="9" width="38" height="30" rx="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M14 18h20M14 25h20M14 32h11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="18" r="1.7" fill="currentColor"/><circle cx="12" cy="25" r="1.7" fill="currentColor"/><circle cx="12" cy="32" r="1.7" fill="currentColor"/></svg>
      <h2 id="setupTitle">选择工作区</h2>
      <p id="setupDesc" class="empty-desc">打开包含 .repo 的目录，或初始化新的工作区。</p>
      <div class="empty-actions">
        <button id="chooseBtn" class="btn" type="button">选择文件夹</button>
        <button id="emptyInitBtn" class="btn btn-primary" type="button">repo init</button>
      </div>
    </section>
    <section id="workspaceView" hidden>
      <div class="summary-row">
        <div id="metrics" class="metrics" aria-label="仓库统计"></div>
        <div class="scan-meta"><span id="scanText" class="scan-text"></span><button id="cancelScanBtn" class="link-btn" type="button" hidden>取消扫描</button></div>
      </div>
      <progress id="progress" class="scan-progress" hidden></progress>
      <div class="toolbar">
        <div class="search-box">
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
          <label class="sr-only" for="searchInput">搜索仓库或分支</label>
          <input id="searchInput" class="input" type="search" placeholder="搜索仓库或分支…" autocomplete="off" spellcheck="false">
        </div>
        <label class="sr-only" for="statusFilter">状态筛选</label>
        <select id="statusFilter" class="select" title="状态筛选">
          <option value="all">全部状态</option>
          <option value="clean">干净</option>
          <option value="dirty">有改动</option>
          <option value="conflict">有冲突</option>
          <option value="sync">领先/落后</option>
          <option value="attention">需要关注</option>
          <option value="pending">未扫描</option>
          <option value="missing">缺失</option>
          <option value="notgit">非 Git</option>
          <option value="error">失败</option>
        </select>
        <label class="sr-only" for="groupFilter">分组筛选</label>
        <select id="groupFilter" class="select" title="按 group 筛选"></select>
        <span id="filterSummary" class="filter-summary" aria-live="polite"></span>
      </div>
      <div class="table-wrap">
        <table class="repo-table" id="repoTable">
          <thead><tr><th class="col-repo">仓库</th><th class="col-branch">分支</th><th class="col-state">状态</th><th class="col-changes num">改动</th><th class="col-commit">最近提交</th><th class="col-actions"><span class="sr-only">操作</span></th></tr></thead>
          <tbody id="repoTableBody"></tbody>
        </table>
        <div id="tableEmpty" class="table-empty" hidden></div>
      </div>
    </section>
    <section id="commandPanel" class="console-panel" hidden>
      <div class="console-head">
        <div class="console-title"><span class="console-dot" aria-hidden="true"></span><code id="commandLine"></code><span id="commandState" class="console-state"></span></div>
        <div class="console-actions">
          <button id="copyLogBtn" class="btn btn-sm btn-ghost" type="button">复制日志</button>
          <button id="cancelCommandBtn" class="btn btn-sm btn-danger" type="button" hidden>停止</button>
          <button id="closeCommandBtn" class="icon-btn" type="button" aria-label="关闭日志" title="关闭">×</button>
        </div>
      </div>
      <pre id="commandLog" class="console-log" tabindex="0" aria-label="命令输出"></pre>
    </section>
  </main>
</div>
<div id="modalBackdrop" class="modal-backdrop" hidden>
  <div id="modal" class="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
    <div class="modal-head"><h2 id="modalTitle" class="modal-title"></h2><button id="modalCloseBtn" class="icon-btn" type="button" aria-label="关闭">×</button></div>
    <div id="modalBody" class="modal-body"></div>
    <div id="modalError" class="modal-error" role="alert" hidden></div>
    <div class="modal-foot"><code id="modalPreview" class="modal-preview"></code><div class="modal-actions"><button id="modalCancelBtn" class="btn" type="button">取消</button><button id="modalRunBtn" class="btn btn-primary" type="button">运行</button></div></div>
  </div>
</div>
<div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  // -- webview messaging ---------------------------------------------------

  private async onWebviewMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;
    const type = msg.type;
    if (typeof type !== 'string') return;
    const onlyType = Object.keys(msg).every((k) => k === 'type');
    if (type === 'ready') { this.panelReady = true; this.publish('webview-ready'); return; }
    if (onlyType && type === 'refresh') { void this.refresh(true); return; }
    if (onlyType && type === 'cancelScan') { this.cancelScan(); return; }
    if (onlyType && type === 'chooseWorkspace') { void this.chooseWorkspace(); return; }
    if (onlyType && type === 'setBashPath') { void this.setBashPath(); return; }
    if (onlyType && type === 'pickFolder') { await this.pickFolder(); return; }
    if (onlyType && type === 'cancelCommand') { this.cancelRepoCommand(); return; }
    if (type === 'runCommand') {
      if (!Object.keys(msg).every((k) => k === 'type' || k === 'command' || k === 'options')) return;
      await this.runRepoCommand(msg.command, msg.options);
      return;
    }
    if (type === 'openProject' || type === 'openTerminal' || type === 'copyPath') {
      const allowedKeys = new Set(['type', 'token', 'projectId']);
      if (!Object.keys(msg).every((k) => allowedKeys.has(k))) return;
      if (typeof msg.token !== 'number' || !Number.isInteger(msg.token) || msg.token !== this.revision) return;
      if (typeof msg.projectId !== 'string') return;
      if (type === 'openProject') await this.openProject(msg.projectId, true);
      else if (type === 'openTerminal') await this.openTerminal(msg.projectId);
      else await this.copyProjectPath(msg.projectId);
    }
  }

  private notify(level: 'info' | 'error', message: string): void {
    if (this.panel && this.panelReady) void this.panel.webview.postMessage({ type: 'notice', level, message });
  }

  private publish(reason: string): void {
    if (reason !== 'scan-progress') {
      this.revision++;
      this.treeProvider.refresh();
    }
    if (!this.panel || !this.panelReady) return;
    const payload = this.buildPayload();
    void this.panel.webview.postMessage({ type: 'state', payload }).then((ok) => {
      if (!ok) this.output.appendLine('[webview] postMessage 未被接收');
    });
  }

  private publicCommand(): CommandRunState | null {
    return this.command ? { ...this.command } : null;
  }

  private buildPayload(): unknown {
    const settings = readSettings();
    const model = this.model;
    const scan = this.snapshot;
    const statuses: Record<string, unknown> = {};
    if (scan) {
      for (const [id, st] of Object.entries(scan.statuses)) {
        if (!model || !model.projects.some((p) => p.id === id)) continue;
        const shown = st.changes.length > CHANGES_SENT_PER_PROJECT ? st.changes.slice(0, CHANGES_SENT_PER_PROJECT) : st.changes;
        statuses[id] = {
          ...st,
          changes: shown,
          changeTotal: st.changes.length,
          conflictCount: st.changes.filter((c) => c.kind === 'unmerged').length,
        };
      }
    }
    return {
      revision: this.revision,
      root: this.root,
      model,
      statuses,
      summary: scan ? scan.summary : null,
      scannedAt: scan ? scan.finishedAt : null,
      durationMs: scan ? scan.durationMs : null,
      generation: scan ? scan.generation : null,
      scanning: this.scanning,
      lastScanCancelled: this.lastScanCancelled,
      progress: this.progress ? { completed: this.progress.completed, total: this.progress.total } : null,
      tools: { git: this.git, bash: this.bash },
      settings: { repoCommand: settings.repoCommand, maxConcurrency: settings.maxConcurrency, timeoutSeconds: settings.timeoutSeconds },
      uiError: this.lastUiError,
      command: this.publicCommand(),
    };
  }

  // -- workspace selection -------------------------------------------------

  async chooseWorkspace(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      openLabel: '选择工作区', title: '选择包含 .repo 的目录',
      defaultUri: this.root ? vscode.Uri.file(this.root) : undefined,
    });
    if (!picked || picked.length === 0) return;
    const mapped = normalizeChosenRoot(picked[0]!.fsPath);
    if (!mapped) {
      void vscode.window.showErrorMessage(`所选目录不包含 .repo：${picked[0]!.fsPath}`);
      return;
    }
    this.root = mapped;
    await this.context.workspaceState.update(ROOT_STATE_KEY, mapped);
    this.scanToken++;
    this.service?.cancel();
    this.manifestSignature = '';
    this.snapshot = null;
    this.scanning = false;
    this.lastUiError = null;
    this.reloadManifest();
    this.publish('root-changed');
    await this.refresh(false);
  }

  private async pickFolder(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      openLabel: '选择目录', title: '选择 repo 工作区目录',
    });
    if (picked && picked.length > 0 && this.panel && this.panelReady) {
      void this.panel.webview.postMessage({ type: 'folderPicked', path: picked[0]!.fsPath });
    }
  }

  // -- project actions -----------------------------------------------------

  private async openProject(id: string, fromWebview: boolean): Promise<void> {
    const found = this.getProject(id);
    if (!found) return;
    if (!isDirectory(found.absPath)) {
      const msg = `目录不存在：${found.absPath}`;
      if (fromWebview) this.notify('error', msg); else void vscode.window.showWarningMessage(msg);
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(found.absPath), true);
  }

  private async openTerminal(id: string): Promise<void> {
    const found = this.getProject(id);
    if (!found) return;
    if (!isDirectory(found.absPath)) { void vscode.window.showWarningMessage(`目录不存在：${found.absPath}`); return; }
    if (!this.bash.ok) {
      const pick = await vscode.window.showWarningMessage(this.bash.error ?? '未找到可用的 Git Bash。', '设置 Git Bash 路径…');
      if (pick) await this.setBashPath();
      return;
    }
    let entry = this.terminals.get(found.project.id);
    if (entry && entry.term.exitStatus) { entry = undefined; this.terminals.delete(found.project.id); }
    if (entry && entry.absPath !== found.absPath) { entry.term.dispose(); entry = undefined; this.terminals.delete(found.project.id); }
    if (!entry) {
      const term = vscode.window.createTerminal({
        name: `Repo · ${found.project.name}`,
        cwd: vscode.Uri.file(found.absPath),
        shellPath: this.bash.path,
        shellArgs: ['--login', '-i'],
        iconPath: new vscode.ThemeIcon('terminal'),
      });
      const projectId = found.project.id;
      this.terminals.set(projectId, { term, absPath: found.absPath });
      this.context.subscriptions.push(vscode.window.onDidCloseTerminal((t) => {
        const current = this.terminals.get(projectId);
        if (current && current.term === t) this.terminals.delete(projectId);
      }));
      entry = { term, absPath: found.absPath };
    }
    entry.term.show(false);
  }

  private async copyProjectPath(id: string): Promise<void> {
    const found = this.getProject(id);
    if (!found) return;
    await vscode.env.clipboard.writeText(found.absPath);
    void vscode.window.setStatusBarMessage(`已复制：${found.absPath}`, 3000);
  }

  // -- repo CLI commands ---------------------------------------------------

  private async runRepoCommand(rawName: unknown, rawOptions: unknown): Promise<void> {
    if (this.command && this.command.status === 'running') {
      this.notify('error', '已有命令正在运行。');
      return;
    }
    if (!isRepoCommandName(rawName)) { this.notify('error', '未知的 repo 命令。'); return; }
    const options: Record<string, unknown> = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)
      ? rawOptions as Record<string, unknown> : {};
    const commandName = rawName;
    let cwd: string;
    if (commandName === 'init') {
      const rawDir = typeof options.dir === 'string' ? options.dir.trim() : '';
      if (!rawDir) { this.notify('error', '请选择工作区目录。'); return; }
      if (/[\u0000-\u001f\u007f]/.test(rawDir)) { this.notify('error', '目录路径包含非法字符。'); return; }
      cwd = path.resolve(rawDir);
      if (!isDirectory(cwd)) { this.notify('error', `目录不存在：${cwd}`); return; }
    } else {
      if (!this.root) { this.notify('error', '请先选择或初始化工作区。'); return; }
      if (!isRepoRoot(this.root)) { this.notify('error', '当前目录没有 .repo，请先运行 repo init。'); return; }
      cwd = this.root;
    }
    const projectNames = this.model ? this.model.projects.map((p) => p.name) : [];
    const built = buildRepoCommand(commandName, options, { projects: projectNames });
    if (!built.ok) { this.notify('error', built.error); return; }

    const settings = readSettings();
    const repoBinary = /[\u0000-\u001f\u007f]/.test(settings.repoCommand) ? 'repo' : (settings.repoCommand || 'repo');
    const line = formatCommandLine([repoBinary, ...built.args]);
    if (commandName === 'upload') {
      await this.launchUploadTerminal(line, cwd);
      return;
    }
    if (!this.bash.ok) {
      this.notify('error', this.bash.error ?? '未找到可用的 Git Bash，请先设置 bash.exe 路径。');
      const pick = await vscode.window.showWarningMessage(this.bash.error ?? '未找到可用的 Git Bash。', '设置 Git Bash 路径…');
      if (pick) await this.setBashPath();
      return;
    }
    if (this.commandFlushTimer) { clearTimeout(this.commandFlushTimer); this.commandFlushTimer = null; }
    const id = ++this.commandSeq;
    const state: CommandRunState = {
      id, command: commandName, line, status: 'running',
      startedAt: new Date().toISOString(), log: '', truncated: false,
    };
    this.command = state;
    this.output.appendLine(`[command] cwd=${cwd} :: ${line}`);
    const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', TERM: 'dumb' };
    let handle: ShellRunHandle;
    try {
      handle = runShellCommand(this.bash.path, ['--login', '-c', line], { cwd, env }, (chunk) => this.appendCommandOutput(id, chunk));
    } catch (err) {
      this.finishRepoCommand(id, commandName, cwd, {
        exitCode: null, signal: null, cancelled: false, timedOut: false, truncated: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    this.commandHandle = handle;
    this.publish('command-start');
    void handle.done.then((result) => { void this.finishRepoCommand(id, commandName, cwd, result); });
  }

  private appendCommandOutput(id: number, chunk: string): void {
    const state = this.command;
    if (!state || state.id !== id) return;
    state.log += chunk;
    if (state.log.length > MAX_COMMAND_LOG_CHARS) {
      state.log = `… 较早的输出已截断 …\n${state.log.slice(-MAX_COMMAND_LOG_CHARS)}`;
      state.truncated = true;
    }
    if (!this.commandFlushTimer) {
      this.commandFlushTimer = setTimeout(() => {
        this.commandFlushTimer = null;
        if (this.panel && this.panelReady && this.command) void this.panel.webview.postMessage({ type: 'command', command: this.publicCommand() });
      }, 70);
      this.commandFlushTimer.unref?.();
    }
  }

  private async finishRepoCommand(id: number, commandName: RepoCommandName, cwd: string, result: ShellRunResult): Promise<void> {
    const state = this.command;
    if (!state || state.id !== id) return;
    if (result.timedOut) state.status = 'failed';
    else if (result.cancelled) state.status = 'cancelled';
    else if (result.exitCode === 0) state.status = 'succeeded';
    else state.status = 'failed';
    state.exitCode = result.exitCode;
    state.finishedAt = new Date().toISOString();
    if (result.timedOut) state.log += '\n命令执行超时。\n';
    else if (result.cancelled) { if (state.log && !state.log.endsWith('\n')) state.log += '\n'; state.log += '命令已取消。\n'; }
    else if (result.error) state.log += `${state.log.endsWith('\n') || !state.log ? '' : '\n'}${result.error}\n`;
    else if (result.exitCode === 127) state.log += `${state.log.endsWith('\n') || !state.log ? '' : '\n'}未找到 repo 命令。请确认 Git Bash 的 PATH 中包含 repo（通常位于 ~/bin/repo）。\n`;
    if (result.truncated) state.log += '\n… 输出过长，后续内容已截断。\n';
    if (this.commandFlushTimer) { clearTimeout(this.commandFlushTimer); this.commandFlushTimer = null; }
    this.commandHandle = null;
    this.output.appendLine(`[command] exit=${String(result.exitCode)} status=${state.status}`);
    const ok = state.status === 'succeeded';
    if (ok && commandName === 'init') {
      this.root = cwd;
      await this.context.workspaceState.update(ROOT_STATE_KEY, cwd);
      this.manifestSignature = '';
      this.snapshot = null;
      this.progress = null;
      this.lastScanCancelled = false;
      this.reloadManifest();
    }
    this.publish('command-finish');
    if (ok && commandName !== 'upload') await this.refresh(false);
  }

  private cancelRepoCommand(): void {
    if (this.command && this.command.status === 'running') this.commandHandle?.cancel();
  }

  private async launchUploadTerminal(line: string, cwd: string): Promise<void> {
    if (!this.bash.ok) {
      this.notify('error', this.bash.error ?? '未找到可用的 Git Bash，请先设置 bash.exe 路径。');
      const pick = await vscode.window.showWarningMessage(this.bash.error ?? '未找到可用的 Git Bash。', '设置 Git Bash 路径…');
      if (pick) await this.setBashPath();
      return;
    }
    const term = vscode.window.createTerminal({
      name: 'Repo · upload',
      cwd: vscode.Uri.file(cwd),
      shellPath: this.bash.path,
      shellArgs: ['--login', '-i'],
      iconPath: new vscode.ThemeIcon('cloud-upload'),
    });
    term.show(false);
    term.sendText(line, true);
    this.output.appendLine(`[command-terminal] cwd=${cwd} :: ${line}`);
    this.notify('info', '已在新终端中启动 repo upload。');
  }

  // -- tool settings -------------------------------------------------------

  async setBashPath(): Promise<void> {
    const settings = readSettings();
    const value = await vscode.window.showInputBox({
      title: 'Git Bash 可执行文件路径',
      prompt: '输入 bash.exe 的完整路径（留空恢复自动探测）',
      value: settings.gitBashPath || (this.bash.ok ? this.bash.path : ''),
      placeHolder: '例如 C:\\Program Files\\Git\\bin\\bash.exe',
      ignoreFocusOut: true,
      validateInput: (input) => {
        const v = input.trim();
        if (!v) return undefined;
        return fs.existsSync(v) ? undefined : '该路径不存在';
      },
    });
    if (value === undefined) return;
    const v = value.trim();
    if (v && !fs.existsSync(v)) { void vscode.window.showErrorMessage(`路径不存在：${v}`); return; }
    if (v && !/bash(\.exe)?$/i.test(v)) { void vscode.window.showErrorMessage('请选择 Git Bash 的 bash.exe。'); return; }
    const cfg = vscode.workspace.getConfiguration('repoWorkspace');
    await cfg.update('gitBashPath', v, vscode.ConfigurationTarget.Global);
    await this.reloadTools();
    if (v && !this.bash.ok) void vscode.window.showWarningMessage(this.bash.error ?? '该路径无法运行 Git Bash。');
    else if (this.bash.ok) void vscode.window.showInformationMessage(`Git Bash 已就绪：${this.bash.path}`);
    this.publish('bash-changed');
  }

  // -- VS Code command entry points ---------------------------------------

  async onRefreshCommand(): Promise<void> { await this.refresh(true); }

  async onRevealCommand(arg: unknown): Promise<void> {
    const found = this.resolveProjectArg(arg);
    if (!found) { void vscode.window.showInformationMessage('请从 Repo Workspace 的项目树中选择项目。'); return; }
    await this.openProject(found.project.id, false);
  }

  async onTerminalCommand(arg: unknown): Promise<void> {
    const found = this.resolveProjectArg(arg);
    if (!found) { void vscode.window.showInformationMessage('请从 Repo Workspace 的项目树中选择项目。'); return; }
    await this.openTerminal(found.project.id);
  }

  async onCopyPathCommand(arg: unknown): Promise<void> {
    const found = this.resolveProjectArg(arg);
    if (!found) { void vscode.window.showInformationMessage('请从 Repo Workspace 的项目树中选择项目。'); return; }
    await this.copyProjectPath(found.project.id);
  }

  async onConfigChanged(): Promise<void> {
    const settings = readSettings();
    this.output.appendLine(`[settings] git=${settings.gitPath} bash=${settings.gitBashPath || 'auto'} concurrency=${settings.maxConcurrency} timeout=${settings.timeoutSeconds}s repo=${settings.repoCommand}`);
    await this.reloadTools();
    this.publish('tools-refreshed');
  }

  getTreeProvider(): ProjectTreeProvider { return this.treeProvider; }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('Repo Workspace');
  context.subscriptions.push(output);
  const controller = new WorkspaceController(context, output);
  context.subscriptions.push(controller);
  const provider = controller.getTreeProvider();
  context.subscriptions.push(vscode.window.registerTreeDataProvider(VIEW_ID, provider));
  const safe = (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    try {
      const r = fn(...args);
      if (r instanceof Promise) void r.catch((e) => output.appendLine(`[error] ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
    } catch (e) {
      output.appendLine(`[error] ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('repoWorkspace.openDashboard', safe(() => controller.openDashboard())),
    vscode.commands.registerCommand('repoWorkspace.refresh', safe(() => controller.onRefreshCommand())),
    vscode.commands.registerCommand('repoWorkspace.revealProject', safe((arg) => controller.onRevealCommand(arg))),
    vscode.commands.registerCommand('repoWorkspace.openTerminal', safe((arg) => controller.onTerminalCommand(arg))),
    vscode.commands.registerCommand('repoWorkspace.copyProjectPath', safe((arg) => controller.onCopyPathCommand(arg))),
    vscode.commands.registerCommand('repoWorkspace.setBashPath', safe(() => controller.setBashPath())),
    vscode.commands.registerCommand('repoWorkspace.chooseWorkspace', safe(() => controller.chooseWorkspace())),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('repoWorkspace')) void controller.onConfigChanged(); }),
    vscode.window.registerWebviewPanelSerializer(PANEL_VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        if (controller.hasPanel()) { void panel.dispose(); return; }
        controller.restorePanel(panel);
        await controller.openDashboard();
      },
    }),
  );
  output.appendLine(`[activate] extension=${context.extensionPath} vscode=${vscode.version}`);
  await controller.initialize();
}

export function deactivate(): void { /* disposables handle cleanup */ }
