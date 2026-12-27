/** Discovery of Git and Git Bash. Never invokes a command shell or modifies PATH. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RunOptions, RunResult, runProcess } from './git';

export type ToolSource = 'configured' | 'path' | 'git-sibling' | 'common' | 'not-found';

export interface ToolInfo {
  ok: boolean;
  /** Resolved executable path when available; otherwise the value that was attempted. */
  path: string;
  version?: string;
  source: ToolSource;
  error?: string;
}

export interface ToolProbe {
  (file: string, args: readonly string[], options: RunOptions): Promise<RunResult>;
}

const defaultProbe: ToolProbe = (file, args, options) => runProcess(file, args, options);

function cleanVersion(stdout: string, stderr = ''): string {
  return (stdout || stderr).split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function looksLikePath(value: string): boolean {
  return path.isAbsolute(value) || /[\\/]/.test(value) || /^[a-zA-Z]:/.test(value);
}

function pathDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env.Path ?? '';
  return raw.split(platform === 'win32' ? ';' : ':').map((s) => s.replace(/^"|"$/g, '').trim()).filter(Boolean);
}

async function whichAll(name: string, probe: ToolProbe, env: NodeJS.ProcessEnv): Promise<string[]> {
  const found: string[] = [];
  if (process.platform === 'win32') {
    const where = await probe('where.exe', [name], { timeoutMs: 3000, maxStdoutBytes: 64 * 1024, env });
    if (where.exitCode === 0) {
      for (const line of where.stdout.split(/\r?\n/)) {
        const p = line.trim();
        if (p && isFile(p) && !found.includes(p)) found.push(p);
      }
    }
  }
  if (found.length === 0) {
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const dir of pathDirectories(env, process.platform)) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        if (isFile(candidate) && !found.includes(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

function commonGitRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  if (process.platform === 'win32') {
    const drives = ['C:', 'D:', 'E:'];
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs') : undefined]) {
      if (base) roots.push(path.join(base, 'Git'));
    }
    for (const drive of drives) {
      roots.push(`${drive}\\Git`, `${drive}\\Program Files\\Git`, `${drive}\\Program Files (x86)\\Git`);
    }
  }
  return [...new Set(roots.map((r) => path.normalize(r)))];
}

/** Resolve the Git executable: configured value, PATH, then common install locations. */
export async function detectGit(configured = 'git', env: NodeJS.ProcessEnv = process.env, probe: ToolProbe = defaultProbe): Promise<ToolInfo> {
  const candidates: { file: string; source: ToolSource }[] = [];
  const want = configured.trim() || 'git';
  if (looksLikePath(want)) {
    if (isFile(want)) candidates.push({ file: path.resolve(want), source: 'configured' });
  } else {
    candidates.push({ file: want, source: want === 'git' ? 'path' : 'configured' });
  }
  if (want === 'git') {
    for (const p of await whichAll('git', probe, env)) candidates.push({ file: p, source: 'path' });
    for (const root of commonGitRoots(env)) {
      for (const rel of ['cmd\\git.exe', 'bin\\git.exe', 'mingw64\\bin\\git.exe']) {
        const p = path.join(root, rel);
        if (isFile(p)) candidates.push({ file: p, source: 'common' });
      }
    }
  }
  const tried = new Set<string>();
  let lastError = '';
  for (const c of candidates) {
    const key = c.file.toLowerCase();
    if (tried.has(key)) continue;
    tried.add(key);
    const res = await probe(c.file, ['--version'], { timeoutMs: 5000, maxStdoutBytes: 16 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
    if (res.exitCode === 0) {
      return { ok: true, path: c.file, version: cleanVersion(res.stdout, res.stderr), source: c.source };
    }
    lastError = cleanVersion(res.stderr) || lastError;
  }
  return { ok: false, path: want, source: 'not-found', error: `无法启动 Git（${want}）${lastError ? `：${lastError}` : ''}。请确认已安装 Git，或在设置 repoWorkspace.gitPath 中指定 git.exe。` };
}

/**
 * Resolve Git Bash. A Windows Git for Windows installation ships bash.exe under
 * <root>/bin; we derive that root from the resolved git.exe and exec-path.
 */
export async function detectGitBash(options: {
  configured?: string;
  gitPath?: string;
  env?: NodeJS.ProcessEnv;
  probe?: ToolProbe;
  platform?: NodeJS.Platform;
} = {}): Promise<ToolInfo> {
  const env = options.env ?? process.env;
  const probe = options.probe ?? defaultProbe;
  const platform = options.platform ?? process.platform;
  const configured = (options.configured ?? '').trim();
  const candidates: { file: string; source: ToolSource }[] = [];
  if (configured) {
    if (isFile(configured)) candidates.push({ file: configured, source: 'configured' });
  } else {
    // Only auto-discover when the user has not pinned an explicit bash.exe.
    const roots: string[] = [];
    if (platform === 'win32') {
    const gitExe = options.gitPath && looksLikePath(options.gitPath) ? options.gitPath : (await whichAll('git', probe, env))[0];
    if (gitExe) {
      const gitRoot = path.resolve(path.dirname(gitExe), '..');
      roots.push(gitRoot);
      if (isFile(gitExe)) {
        const exec = await probe(gitExe, ['--exec-path'], { timeoutMs: 4000, maxStdoutBytes: 8192, env });
        if (exec.exitCode === 0) {
          const p = exec.stdout.trim();
          if (p) roots.push(path.resolve(p, '..', '..', '..'));
        }
      }
    }
    for (const p of await whichAll('bash', probe, env)) {
      if (/git/i.test(p)) candidates.push({ file: p, source: 'path' });
    }
    roots.push(...commonGitRoots(env));
    for (const root of roots) {
      for (const rel of ['bin\\bash.exe', 'usr\\bin\\bash.exe']) {
        const p = path.join(root, rel);
        if (isFile(p)) candidates.push({ file: p, source: roots.indexOf(root) < 2 && gitExe ? 'git-sibling' : 'common' });
      }
    }
  } else {
    for (const p of await whichAll('bash', probe, env)) candidates.push({ file: p, source: 'path' });
  }
  }
  const tried = new Set<string>();
  let lastError = '';
  for (const c of candidates) {
    const key = c.file.toLowerCase();
    if (tried.has(key)) continue;
    tried.add(key);
    if (!isFile(c.file)) continue;
    const res = await probe(c.file, ['--noprofile', '--norc', '-c', 'printf "%s" "$BASH_VERSION"'], { timeoutMs: 5000, maxStdoutBytes: 8192, env });
    if (res.exitCode === 0 && res.stdout.trim()) {
      return { ok: true, path: c.file, version: `GNU bash ${res.stdout.trim()}`, source: c.source };
    }
    lastError = cleanVersion(res.stderr) || lastError;
  }
  return {
    ok: false,
    path: configured || '',
    source: 'not-found',
    error: configured
      ? `配置的 Git Bash 路径不可用：${configured}${lastError ? `（${lastError}）` : ''}。请确认它指向 Git for Windows 的 bash.exe。`
      : `未找到可用的 Git Bash${lastError ? `：${lastError}` : ''}。请安装 Git for Windows，或在设置 repoWorkspace.gitBashPath 中指定 bash.exe。`,
  };
}

/** Candidate root directories discovered from the user's environment (informational). */
export function homeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE || env.HOME || os.homedir();
}
