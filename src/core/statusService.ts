/** Bounded-concurrency, cancellable git status scanner with generation fencing. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AheadBehind,
  ChangedEntry,
  RunOptions,
  RunResult,
  classifyChange,
  parsePorcelainV2,
  runProcess,
} from './git';
import { ManifestModel } from './types';

export type ProjectState = 'clean' | 'dirty' | 'not-git' | 'missing' | 'error' | 'cancelled';

export interface CommitInfo {
  hash: string;
  shortHash: string;
  authoredAt: string;
  author: string;
  subject: string;
}

export interface ProjectStatus {
  id: string;
  name: string;
  path: string;
  absPath: string;
  state: ProjectState;
  /** Short machine-readable classification for error messages. */
  errorKind?: 'not-found' | 'not-git' | 'dubious-ownership' | 'timeout' | 'cancelled' | 'git-unavailable' | 'git-error' | 'log-error';
  error?: string;
  branch: {
    oid: string;
    head: string;
    detached: boolean;
    unborn: boolean;
    upstream: string;
  };
  aheadBehind: AheadBehind | null;
  changes: ChangedEntry[];
  commit: CommitInfo | null;
  commitError?: string;
  scannedAt: string;
  durationMs: number;
}

export interface WorkspaceSummary {
  total: number;
  clean: number;
  dirty: number;
  ahead: number;
  behind: number;
  diverged: number;
  staged: number;
  modified: number;
  untracked: number;
  untrackedFiles: number;
  conflicted: number;
  renamed: number;
  missing: number;
  notGit: number;
  errors: number;
  unborn: number;
  detached: number;
}

export interface ScanSnapshot {
  generation: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** Counters for the full manifest, including projects whose scan was cancelled. */
  summary: WorkspaceSummary;
  statuses: Record<string, ProjectStatus>;
  cancelled: boolean;
}

export interface ScanProgress {
  generation: number;
  completed: number;
  total: number;
  running: number;
  last?: { id: string; state: ProjectState };
}

export type StatusRunner = (file: string, args: readonly string[], options: RunOptions) => Promise<RunResult>;

export interface StatusServiceOptions {
  gitPath?: string;
  timeoutMs?: number;
  maxConcurrency?: number;
  runner?: StatusRunner;
  /** Extra environment variables merged over the read-only git defaults below. */
  env?: NodeJS.ProcessEnv;
}

export interface ScanOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
}

function emptyBranch(): ProjectStatus['branch'] {
  return { oid: '', head: '', detached: false, unborn: false, upstream: '' };
}

function unknownSummary(total: number): WorkspaceSummary {
  return {
    total, clean: 0, dirty: 0, ahead: 0, behind: 0, diverged: 0, staged: 0, modified: 0, untracked: 0,
    untrackedFiles: 0, conflicted: 0, renamed: 0, missing: 0, notGit: 0, errors: 0, unborn: 0, detached: 0,
  };
}

export function computeSummary(statuses: Record<string, ProjectStatus>, total = Object.keys(statuses).length): WorkspaceSummary {
  const s = unknownSummary(total);
  for (const st of Object.values(statuses)) {
    if (st.state === 'clean') s.clean++;
    else if (st.state === 'dirty') s.dirty++;
    else if (st.state === 'missing') s.missing++;
    else if (st.state === 'not-git') s.notGit++;
    else if (st.state === 'error') s.errors++;
    if (st.state === 'clean' || st.state === 'dirty') {
      const ab = st.aheadBehind;
      if (ab && ab.ahead > 0) s.ahead++;
      if (ab && ab.behind > 0) s.behind++;
      if (ab && ab.ahead > 0 && ab.behind > 0) s.diverged++;
      if (st.branch.unborn) s.unborn++;
      if (st.branch.detached) s.detached++;
      let hasStaged = false;
      let hasUnstaged = false;
      for (const ch of st.changes) {
        const cls = classifyChange(ch);
        if (cls === 'conflicted') { s.conflicted++; continue; }
        if (cls === 'untracked') { s.untrackedFiles++; continue; }
        if (cls === 'renamed') s.renamed++;
        // XY: first char = index (staged), second char = worktree (unstaged).
        const x = ch.xy[0] ?? '.';
        const y = ch.xy[1] ?? '.';
        if (x !== '.' && x !== ' ' && x !== '?') hasStaged = true;
        if (y !== '.' && y !== ' ' && y !== '?') hasUnstaged = true;
      }
      if (hasStaged) s.staged++;
      if (hasUnstaged) s.modified++;
      if (st.changes.some((c) => classifyChange(c) === 'untracked')) s.untracked++;
    }
  }
  return s;
}

function sanitizeGitError(raw: string): string {
  // Strip control characters except newlines and cap length; never mark up stderr as HTML.
  const text = raw.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return text.length > 700 ? `${text.slice(0, 700)}…` : text;
}

export function classifyGitFailure(stderr: string, timedOut: boolean): { kind: ProjectStatus['errorKind']; message: string } {
  const text = sanitizeGitError(stderr);
  if (timedOut) return { kind: 'timeout', message: `git 执行超时${text ? `：${text}` : ''}` };
  if (/dubious ownership/i.test(text)) {
    return { kind: 'dubious-ownership', message: `Git 拒绝读取该仓库（dubious ownership）。请自行检查目录归属，本扩展不会自动修改 safe.directory。${text ? `\n${text}` : ''}` };
  }
  if (/not a git repository/i.test(text)) {
    return { kind: 'not-git', message: `该目录不是 Git 工作树，或无法向上找到 .git。${text ? `\n${text}` : ''}` };
  }
  if (/ENOENT|not recognized as an internal or external command|系统找不到指定的文件/i.test(text)) {
    return { kind: 'git-unavailable', message: `无法启动 Git：${text || '未找到可执行文件'}` };
  }
  if (/EACCES|Permission denied|permission denied|拒绝访问/i.test(text)) {
    return { kind: 'git-error', message: `没有权限读取该目录或 .git。${text ? `\n${text}` : ''}` };
  }
  return { kind: 'git-error', message: text || 'git 返回了非零退出码' };
}

const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  LC_ALL: 'C',
};

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export class RepoStatusService {
  private generation = 0;
  private controller: AbortController | null = null;
  private snapshot: ScanSnapshot | null = null;
  private readonly gitPath: string;
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly runner: StatusRunner;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: StatusServiceOptions = {}) {
    this.gitPath = options.gitPath?.trim() || 'git';
    this.timeoutMs = Math.max(100, options.timeoutMs ?? 20_000);
    this.maxConcurrency = Math.max(1, Math.min(32, options.maxConcurrency ?? 8));
    this.runner = options.runner ?? runProcess;
    this.env = { ...GIT_ENV, ...(options.env ?? {}) };
  }

  getSnapshot(): ScanSnapshot | null {
    return this.snapshot;
  }

  getGeneration(): number {
    return this.generation;
  }

  cancel(): void {
    this.controller?.abort();
  }

  private async inspectOne(id: string, name: string, relPath: string, absPath: string, signal: AbortSignal, maxStdoutBytes?: number): Promise<ProjectStatus> {
    const started = Date.now();
    const base: ProjectStatus = {
      id, name, path: relPath, absPath, state: 'clean', branch: emptyBranch(), aheadBehind: null, changes: [], commit: null,
      scannedAt: new Date(started).toISOString(), durationMs: 0,
    };
    const finish = (patch: Partial<ProjectStatus>): ProjectStatus => ({ ...base, ...patch, durationMs: Date.now() - started, scannedAt: new Date().toISOString() });

    if (!isDirectory(absPath)) {
      return finish({ state: 'missing', errorKind: 'not-found', error: '项目目录不存在，可能尚未 sync，或清单路径不正确。' });
    }
    if (signal.aborted) return finish({ state: 'cancelled', errorKind: 'cancelled', error: '扫描已取消。' });

    const common = { timeoutMs: this.timeoutMs, signal, env: this.env, maxStdoutBytes, maxStderrBytes: 16 * 1024 };
    const statusArgs = [
      '--no-optional-locks', '-C', absPath,
      '-c', 'color.status=false', '-c', 'core.quotepath=false',
      'status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z',
    ];
    let res: RunResult;
    try {
      res = await this.runner(this.gitPath, statusArgs, common);
    } catch (err) {
      return finish({ state: 'error', errorKind: 'git-error', error: errorMessage(err) });
    }
    if (signal.aborted) return finish({ state: 'cancelled', errorKind: 'cancelled', error: '扫描已取消。' });
    if ((res.signal === 'SIGTERM' || res.exitCode === null) && /超时|timed out|ETIMEDOUT/i.test(res.stderr)) {
      return finish({ state: 'error', errorKind: 'timeout', error: classifyGitFailure(res.stderr, true).message });
    }
    if (res.exitCode !== 0) {
      const failure = classifyGitFailure(res.stderr, false);
      if (failure.kind === 'not-git') return finish({ state: 'not-git', errorKind: 'not-git', error: failure.message });
      return finish({ state: 'error', errorKind: failure.kind, error: failure.message });
    }
    const parsed = parsePorcelainV2(res.stdout);
    if (!parsed.isGitRepository) {
      return finish({ state: 'error', errorKind: 'log-error', error: 'git 输出缺少预期的分支头，无法解析状态。' });
    }
    if (res.truncated) {
      return finish({ state: 'error', errorKind: 'git-error', error: 'git status 输出超过上限，已截断，无法可靠判断工作树状态。' });
    }
    const status: ProjectStatus = finish({
      state: parsed.changes.length > 0 ? 'dirty' : 'clean',
      branch: parsed.branch,
      aheadBehind: parsed.aheadBehind,
      changes: parsed.changes,
    });
    // Unborn branches have no commit to describe.
    if (!parsed.branch.unborn && parsed.branch.oid) {
      const logArgs = ['--no-optional-locks', '-C', absPath, '-c', 'core.quotepath=false', 'log', '-1', '--format=%H%x00%h%x00%aI%x00%an%x00%s', '--'];
      try {
        const logRes = await this.runner(this.gitPath, logArgs, { ...common, maxStdoutBytes: 64 * 1024 });
        if (logRes.exitCode === 0 && !logRes.truncated) {
          const parts = logRes.stdout.replace(/\r?\n$/, '').split('\0');
          if (parts.length >= 5) {
            status.commit = { hash: parts[0] ?? '', shortHash: parts[1] ?? '', authoredAt: parts[2] ?? '', author: parts[3] ?? '', subject: parts.slice(4).join('\0') };
          } else {
            status.commitError = '最近提交输出格式不符合预期。';
          }
        } else {
          status.commitError = logRes.truncated ? '最近提交输出被截断。' : sanitizeGitError(logRes.stderr) || '无法读取最近提交。';
        }
      } catch (err) {
        status.commitError = errorMessage(err);
      }
    }
    if (signal.aborted) return finish({ state: 'cancelled', errorKind: 'cancelled', error: '扫描已取消。' });
    return status;
  }

  /**
   * Scan every manifest project with bounded concurrency. The returned snapshot
   * is committed atomically only when this call still owns the latest generation
   * and was not cancelled. Failures never reuse stale success for a project.
   */
  async scan(model: ManifestModel, options: ScanOptions = {}): Promise<ScanSnapshot | null> {
    this.controller?.abort();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.controller = controller;
    const external = options.signal;
    const onExternalAbort = (): void => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', onExternalAbort, { once: true });
    }
    const started = Date.now();
    const projects = model.projects;
    const total = projects.length;
    const statuses: Record<string, ProjectStatus> = {};
    const progress: ScanProgress = { generation, completed: 0, total, running: 0 };
    let cursor = 0;
    const workerCount = Math.min(this.maxConcurrency, Math.max(1, total));
    const report = (id: string, state: ProjectState): void => {
      progress.running--;
      progress.completed++;
      progress.last = { id, state };
      if (generation === this.generation) {
        try { options.onProgress?.({ ...progress }); } catch { /* listener errors must not abort the scan */ }
      }
    };
    const worker = async (): Promise<void> => {
      for (;;) {
        if (controller.signal.aborted || generation !== this.generation) return;
        const idx = cursor++;
        if (idx >= total) return;
        const p = projects[idx]!;
        if (progress.running < workerCount) progress.running++;
        let status: ProjectStatus;
        try {
          status = await this.inspectOne(p.id, p.name, p.path, path.resolve(model.root, ...p.path.split('/')), controller.signal);
        } catch (err) {
          status = {
            id: p.id, name: p.name, path: p.path, absPath: path.resolve(model.root, ...p.path.split('/')), state: 'error', errorKind: 'git-error',
            error: errorMessage(err), branch: emptyBranch(), aheadBehind: null, changes: [], commit: null, scannedAt: new Date().toISOString(), durationMs: 0,
          };
        }
        statuses[p.id] = status;
        report(p.id, status.state);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (external) external.removeEventListener('abort', onExternalAbort);
    const finished = Date.now();
    if (generation !== this.generation) return null;
    const cancelled = controller.signal.aborted;
    if (cancelled) return null;
    if (total === 0) {
      try { options.onProgress?.({ generation, completed: 0, total: 0, running: 0 }); } catch { /* ignore */ }
    }
    const snapshot: ScanSnapshot = {
      generation,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      // Include placeholder counts for not-yet-reported projects only if a runner misbehaves.
      summary: computeSummary(statuses, total),
      statuses,
      cancelled: false,
    };
    this.snapshot = snapshot;
    if (this.controller === controller) this.controller = null;
    return snapshot;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
