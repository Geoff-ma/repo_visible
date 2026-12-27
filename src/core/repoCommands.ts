/**
 * Builds `repo` command arguments from structured, validated UI input.
 *
 * The UI never supplies raw shell text. Each command maps to a fixed set of
 * allowed options, values are validated, and the resulting argv is rendered as
 * a POSIX command line with selective quoting for Git Bash / terminal preview.
 */
import { shQuote } from './paths';

export type RepoCommandName = 'init' | 'sync' | 'upload' | 'status' | 'start';

export const REPO_COMMAND_NAMES: readonly RepoCommandName[] = ['init', 'sync', 'upload', 'status', 'start'];

export function isRepoCommandName(value: unknown): value is RepoCommandName {
  return typeof value === 'string' && (REPO_COMMAND_NAMES as readonly string[]).includes(value);
}

export interface RepoCommandContext {
  /** Known project names from the current manifest (or empty when unknown). */
  projects: readonly string[];
}

export type RepoCommandBuildResult =
  | { ok: true; command: RepoCommandName; args: string[]; line: string }
  | { ok: false; error: string };

type Options = Record<string, unknown>;
type StringRead = { ok: true; value: string } | { ok: false; error: string };

const SAFE_SHELL_ARG = /^[A-Za-z0-9_@%+=:,.\/-]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Quote only when needed, so previews and terminals show natural commands. */
export function formatCommandLine(argv: readonly string[]): string {
  return argv.map((arg) => (arg.length > 0 && SAFE_SHELL_ARG.test(arg) ? arg : shQuote(arg))).join(' ');
}

function isPlainObject(value: unknown): value is Options {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(options: Options, key: string, maxLength: number): StringRead {
  const raw = options[key];
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: `参数 ${key} 必须是字符串` };
  const value = raw.trim();
  if (CONTROL.test(value)) return { ok: false, error: `参数 ${key} 不能包含换行或控制字符` };
  if (value.length > maxLength) return { ok: false, error: `参数 ${key} 过长` };
  return { ok: true, value };
}

function readBoolean(options: Options, key: string): { ok: true; value: boolean } | { ok: false; error: string } {
  const raw = options[key];
  if (raw === undefined || raw === null) return { ok: true, value: false };
  if (typeof raw !== 'boolean') return { ok: false, error: `参数 ${key} 必须是布尔值` };
  return { ok: true, value: raw };
}

function readInt(options: Options, key: string, min: number, max: number): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const raw = options[key];
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  let num: number;
  if (typeof raw === 'number') num = raw;
  else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) num = Number(raw.trim());
  else return { ok: false, error: `参数 ${key} 必须是整数` };
  if (!Number.isInteger(num) || num < min || num > max) return { ok: false, error: `参数 ${key} 必须在 ${min}–${max} 之间` };
  return { ok: true, value: num };
}

/** Reject empty/control/leading-dash values that are passed as option arguments. */
function requireOptionValue(label: string, value: string, options: { allowEmpty?: boolean; maxLength?: number } = {}): string | null {
  const { allowEmpty = true, maxLength = 2048 } = options;
  if (!allowEmpty && !value) return `${label}不能为空`;
  if (CONTROL.test(value)) return `${label}不能包含换行或控制字符`;
  if (value.length > maxLength) return `${label}过长`;
  if (value.startsWith('-')) return `${label}不能以 - 开头`;
  return null;
}

/** Git ref/branch shape check used for `repo start` and branch-like options. */
export function validateGitBranchName(name: string): string | null {
  if (!name) return '分支名不能为空';
  if (name.length > 255) return '分支名过长';
  if (CONTROL.test(name) || /\s/.test(name)) return '分支名不能包含空白或控制字符';
  if (name.startsWith('-')) return '分支名不能以 - 开头';
  if (name === '@' || name === '.' || name === '..') return '分支名不合法';
  if (name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.includes('//')) return '分支名不合法';
  if (name.includes('..') || name.includes('@{') || /[~^:?*[\\]/.test(name)) return '分支名包含 Git 不允许的字符';
  if (name.split('/').some((part) => part === '' || part === '.' || part === '..' || part.startsWith('.'))) return '分支名不合法';
  return null;
}

function validateProject(options: Options, context: RepoCommandContext): { ok: true; value: string } | { ok: false; error: string } {
  const read = readString(options, 'project', 512);
  if (!read.ok) return read;
  const project = read.value;
  if (!project) return { ok: true, value: '' };
  if (project.startsWith('-')) return { ok: false, error: '仓库名不能以 - 开头' };
  if (!context.projects.includes(project)) return { ok: false, error: `未知仓库：${project}` };
  return { ok: true, value: project };
}

function rejectUnknownKeys(options: Options, allowed: readonly string[]): string | null {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) return `不支持的参数：${key}`;
  }
  return null;
}

function done(command: RepoCommandName, args: string[]): RepoCommandBuildResult {
  return { ok: true, command, args, line: formatCommandLine(['repo', ...args]) };
}

function buildInit(options: Options): RepoCommandBuildResult {
  const url = readString(options, 'url', 2048);
  if (!url.ok) return url;
  if (!url.value) return { ok: false, error: 'Manifest URL 不能为空' };
  const urlError = requireOptionValue('Manifest URL', url.value, { allowEmpty: false });
  if (urlError) return { ok: false, error: urlError };
  if (/\s/.test(url.value)) return { ok: false, error: 'Manifest URL 不能包含空白' };

  const branch = readString(options, 'branch', 255);
  if (!branch.ok) return branch;
  const manifest = readString(options, 'manifest', 255);
  if (!manifest.ok) return manifest;
  const groups = readString(options, 'groups', 1024);
  if (!groups.ok) return groups;
  const repoUrl = readString(options, 'repoUrl', 2048);
  if (!repoUrl.ok) return repoUrl;
  const depth = readInt(options, 'depth', 1, 1000);
  if (!depth.ok) return depth;

  for (const [label, value] of [['分支', branch.value], ['Manifest 文件名', manifest.value], ['Repo URL', repoUrl.value]] as const) {
    const error = requireOptionValue(label, value, { allowEmpty: true });
    if (error) return { ok: false, error };
  }
  if (groups.value.length > 1024) return { ok: false, error: 'Groups 过长' };
  // groups are attached with `=` so values such as "-foo" are not misread as options.
  if (branch.value) {
    const error = validateGitBranchName(branch.value);
    if (error) return { ok: false, error: `分支：${error}` };
  }
  const args = ['init', '-u', url.value];
  if (branch.value) args.push('-b', branch.value);
  if (manifest.value) args.push('-m', manifest.value);
  if (groups.value) args.push(`--groups=${groups.value}`);
  if (depth.value !== undefined) args.push(`--depth=${depth.value}`);
  if (repoUrl.value) args.push(`--repo-url=${repoUrl.value}`);
  return done('init', args);
}

function buildSync(options: Options, context: RepoCommandContext): RepoCommandBuildResult {
  const jobs = readInt(options, 'jobs', 1, 128);
  if (!jobs.ok) return jobs;
  const project = validateProject(options, context);
  if (!project.ok) return project;
  const flags = [
    ['currentBranch', '-c'],
    ['noTags', '--no-tags'],
    ['optimizedFetch', '--optimized-fetch'],
    ['detach', '-d'],
    ['forceSync', '--force-sync'],
    ['prune', '--prune'],
  ] as const;
  const args = ['sync'];
  const values: Record<string, boolean> = {};
  for (const [key] of flags) {
    const b = readBoolean(options, key);
    if (!b.ok) return b;
    values[key] = b.value;
  }
  if (jobs.value !== undefined) args.push(`--jobs=${jobs.value}`);
  for (const [key, flag] of flags) if (values[key]) args.push(flag);
  if (project.value) args.push(project.value);
  return done('sync', args);
}

function buildUpload(options: Options, context: RepoCommandContext): RepoCommandBuildResult {
  const project = validateProject(options, context);
  if (!project.ok) return project;
  const mode = options.branchMode === undefined || options.branchMode === null ? 'default' : options.branchMode;
  if (mode !== 'default' && mode !== 'current' && mode !== 'specific') return { ok: false, error: '无效的分支上传模式' };
  const branch = readString(options, 'branch', 255);
  if (!branch.ok) return branch;
  const reviewers = readString(options, 'reviewers', 1024);
  if (!reviewers.ok) return reviewers;
  const cc = readString(options, 'cc', 1024);
  if (!cc.ok) return cc;
  if (mode === 'specific') {
    const error = validateGitBranchName(branch.value);
    if (error) return { ok: false, error: `分支：${error}` };
  }
  for (const [label, value] of [['Reviewers', reviewers.value], ['CC', cc.value]] as const) {
    const error = requireOptionValue(label, value, { allowEmpty: true });
    if (error) return { ok: false, error };
  }
  const args = ['upload'];
  if (mode === 'current') args.push('-c');
  else if (mode === 'specific') args.push(`--br=${branch.value}`);
  if (reviewers.value) args.push(`--re=${reviewers.value}`);
  if (cc.value) args.push(`--cc=${cc.value}`);
  if (project.value) args.push(project.value);
  return done('upload', args);
}

function buildStatus(options: Options, context: RepoCommandContext): RepoCommandBuildResult {
  const jobs = readInt(options, 'jobs', 1, 128);
  if (!jobs.ok) return jobs;
  const project = validateProject(options, context);
  if (!project.ok) return project;
  const args = ['status'];
  if (jobs.value !== undefined) args.push(`-j${jobs.value}`);
  if (project.value) args.push(project.value);
  return done('status', args);
}

function buildStart(options: Options, context: RepoCommandContext): RepoCommandBuildResult {
  const branch = readString(options, 'branch', 255);
  if (!branch.ok) return branch;
  const error = validateGitBranchName(branch.value);
  if (error) return { ok: false, error: `分支：${error}` };
  const scope = options.scope === undefined || options.scope === null ? 'all' : options.scope;
  if (scope !== 'all' && scope !== 'project') return { ok: false, error: '无效的仓库范围' };
  const project = validateProject(options, context);
  if (!project.ok) return project;
  if (scope === 'project' && !project.value) return { ok: false, error: '请选择要应用分支的仓库' };
  const args = ['start', branch.value, scope === 'all' ? '--all' : project.value];
  return done('start', args);
}

export function buildRepoCommand(name: unknown, rawOptions: unknown, context: RepoCommandContext = { projects: [] }): RepoCommandBuildResult {
  if (!isRepoCommandName(name)) return { ok: false, error: '未知的 repo 命令' };
  if (!isPlainObject(rawOptions)) return { ok: false, error: '命令参数格式无效' };
  const options = rawOptions;
  const allowedByCommand: Record<RepoCommandName, readonly string[]> = {
    init: ['dir', 'url', 'branch', 'manifest', 'groups', 'depth', 'repoUrl'],
    sync: ['project', 'jobs', 'currentBranch', 'noTags', 'optimizedFetch', 'detach', 'forceSync', 'prune'],
    upload: ['project', 'branchMode', 'branch', 'reviewers', 'cc'],
    status: ['project', 'jobs'],
    start: ['branch', 'scope', 'project'],
  };
  const unknown = rejectUnknownKeys(options, allowedByCommand[name]);
  if (unknown) return { ok: false, error: unknown };
  switch (name) {
    case 'init': return buildInit(options);
    case 'sync': return buildSync(options, context);
    case 'upload': return buildUpload(options, context);
    case 'status': return buildStatus(options, context);
    case 'start': return buildStart(options, context);
  }
}
