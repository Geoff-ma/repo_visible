/** Porcelain v2 parser and git runner (pure Node, no VS Code imports). */
import { spawn } from 'node:child_process';

export type WorktreeKind = 'normal' | 'renamed' | 'unmerged' | 'untracked';

export interface ChangedEntry {
  kind: WorktreeKind;
  /** Two-character XY index/worktree status, e.g. `M.`, `.M`, `R.`, `??`, `UU`. */
  xy: string;
  /** Canonical repository-relative path with forward slashes. */
  path: string;
  /** Original path for renamed/copied entries. */
  origPath?: string;
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

export interface ParsedPorcelain {
  isGitRepository: boolean;
  branch: {
    oid: string;
    head: string;
    detached: boolean;
    unborn: boolean;
    upstream: string;
  };
  aheadBehind: AheadBehind | null;
  changes: ChangedEntry[];
}

const UNKNOWN_BRANCH = {
  branch: { oid: '', head: '', detached: false, unborn: false, upstream: '' },
  aheadBehind: null as AheadBehind | null,
  changes: [] as ChangedEntry[],
};

function emptyParsed(isGitRepository: boolean): ParsedPorcelain {
  return { isGitRepository, ...UNKNOWN_BRANCH, branch: { ...UNKNOWN_BRANCH.branch }, changes: [] };
}

/** Split NUL-delimited records while keeping opt-in trailiaries attached to headers. */
export function splitNul(input: string): string[] {
  if (input === '') return [];
  const parts = input.split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/**
 * Parse `git status --porcelain=v2 --branch --untracked-files=normal -z`.
 * Never executes anything; treats every byte as untrusted display data.
 */
export function parsePorcelainV2(output: string): ParsedPorcelain {
  const parsed = emptyParsed(false);
  const records = splitNul(output);
  let i = 0;
  while (i < records.length) {
    const rec = records[i]!;
    i++;
    if (rec === '') continue;
    if (rec.startsWith('#')) {
      // With -z each header is its own record; trailing newlines are tolerated for fixtures.
      applyHeader(parsed, rec.replace(/[\r\n]+$/g, '').trim());
      continue;
    }
    parsed.isGitRepository = true;
    if (rec.startsWith('1 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const fields = rec.split(' ');
      if (fields.length < 9) continue;
      const xy = fields[1]!;
      const rest = fields.slice(8).join(' ');
      parsed.changes.push({ kind: 'normal', xy, path: normalizePath(rest) });
    } else if (rec.startsWith('2 ')) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path><NUL><origPath>
      const fields = rec.split(' ');
      if (fields.length < 10) continue;
      const xy = fields[1]!;
      const path = normalizePath(fields.slice(9).join(' '));
      const origRaw = records[i];
      i++;
      const origPath = normalizePath(origRaw ?? '');
      parsed.changes.push({ kind: 'renamed', xy, path, origPath });
    } else if (rec.startsWith('u ')) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const fields = rec.split(' ');
      if (fields.length < 11) continue;
      const xy = fields[1]!;
      parsed.changes.push({ kind: 'unmerged', xy, path: normalizePath(fields.slice(10).join(' ')) });
    } else if (rec.startsWith('? ')) {
      parsed.changes.push({ kind: 'untracked', xy: '??', path: normalizePath(rec.slice(2)) });
    } else if (rec.startsWith('! ')) {
      // Ignored files are never requested, but tolerate them if present.
      continue;
    }
  }
  return parsed;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

function applyHeader(parsed: ParsedPorcelain, line: string): void {
  if (!line.startsWith('#')) return;
  const parts = line.split(' ');
  switch (parts[0]) {
    case '#':
      break;
    default:
      return;
  }
  const kind = parts[1];
  if (kind === 'branch.oid') {
    const val = line.slice('# branch.oid '.length);
    parsed.isGitRepository = true;
    if (val === '(initial)') {
      parsed.branch.unborn = true;
      parsed.branch.oid = '';
    } else {
      parsed.branch.oid = val;
    }
  } else if (kind === 'branch.head') {
    const val = line.slice('# branch.head '.length);
    parsed.isGitRepository = true;
    if (val === '(detached)') {
      parsed.branch.detached = true;
      parsed.branch.head = '';
    } else {
      parsed.branch.head = val;
    }
  } else if (kind === 'branch.upstream') {
    parsed.isGitRepository = true;
    parsed.branch.upstream = line.slice('# branch.upstream '.length);
  } else if (kind === 'branch.ab') {
    parsed.isGitRepository = true;
    const m = line.match(/^# branch\.ab \+(\d+) -(\d+)$/);
    if (m) parsed.aheadBehind = { ahead: Number(m[1]), behind: Number(m[2]) };
  }
}

/** Human-readable XY classification used for counters and tooltips. */
export function classifyChange(entry: ChangedEntry): 'staged' | 'modified' | 'untracked' | 'conflicted' | 'renamed' {
  if (entry.kind === 'unmerged') return 'conflicted';
  if (entry.kind === 'untracked') return 'untracked';
  if (entry.kind === 'renamed') return 'renamed';
  const x = entry.xy[0] ?? '.';
  const y = entry.xy[1] ?? '.';
  if (x !== '.' && x !== ' ' && x !== '?' && (y === '.' || y === ' ')) return 'staged';
  return 'modified';
}

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  signal?: NodeJS.Signals | string | null;
}

export interface RunOptions {
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Extra environment variables merged over the inherited environment. */
  env?: NodeJS.ProcessEnv;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
}

export const GIT_OUTPUT_LIMITS = {
  maxStdoutBytes: 4 * 1024 * 1024,
  maxStderrBytes: 16 * 1024,
} as const;

/** Spawn without a shell, collect bounded output, and never reject for non-zero exits. */
export function runProcess(file: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    const maxStdout = options.maxStdoutBytes ?? GIT_OUTPUT_LIMITS.maxStdoutBytes;
    const maxStderr = options.maxStderrBytes ?? GIT_OUTPUT_LIMITS.maxStderrBytes;
    let stdoutLen = 0;
    let stderrLen = 0;
    let truncated = false;
    let settled = false;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let child;
    try {
      child = spawn(file, [...args], {
        cwd: options.cwd,
        shell: false,
        windowsHide: true,
        env: { ...process.env, ...(options.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ exitCode: null, stdout: '', stderr: errorText(e), truncated: false });
      return;
    }
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => {
      try { child.kill(); } catch { /* ignore */ }
      // Resolve promptly with a clear abort status; the exit is no longer observed.
      finish({ exitCode: null, stdout: decode(out), stderr: '已取消', truncated, signal: 'SIGTERM' });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ exitCode: null, stdout: decode(out), stderr: `执行超时（${Math.round(options.timeoutMs / 1000)} 秒）`, truncated, signal: 'SIGTERM' });
    }, options.timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) { onAbort(); return; }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutLen >= maxStdout) { truncated = true; return; }
      const remaining = maxStdout - stdoutLen;
      const buf = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.length > remaining) truncated = true;
      stdoutLen += buf.length;
      out.push(buf);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrLen >= maxStderr) { truncated = true; return; }
      const remaining = maxStderr - stderrLen;
      const buf = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.length > remaining) truncated = true;
      stderrLen += buf.length;
      err.push(buf);
    });
    child.on('error', (e) => {
      finish({ exitCode: null, stdout: decode(out), stderr: errorText(e), truncated });
    });
    child.on('close', (code, signal) => {
      finish({ exitCode: code, stdout: decode(out), stderr: decode(err), truncated, signal });
    });
  });
}

function decode(chunks: Buffer[]): string {
  return Buffer.concat(chunks).toString('utf8');
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
