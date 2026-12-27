/** Path safety and Git Bash quoting helpers. Pure functions, no VS Code imports. */
import * as path from 'node:path';

export interface ContainedPath {
  ok: true;
  /** Canonical relative path with forward slashes, no leading `./`. */
  rel: string;
  /** Platform absolute path. */
  abs: string;
}

export interface RejectedPath {
  ok: false;
  reason: string;
}

export type ContainResult = ContainedPath | RejectedPath;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

/**
 * Validate a manifest-supplied relative path and resolve it below `baseDir`.
 * Rejects absolute/POSIX/UNC/drive-relative paths, backslashes, option-like
 * leading dashes, control characters and any `..` segment. `.` segments and
 * duplicate slashes are normalized away.
 */
export function resolveProjectPath(baseDir: string, rawPath: string): ContainResult {
  const raw = rawPath.trim();
  if (!raw) return { ok: false, reason: '项目路径为空' };
  if (CONTROL_CHARS.test(raw)) return { ok: false, reason: '路径包含控制字符或换行' };
  if (raw.includes('\\')) return { ok: false, reason: '路径必须使用正斜杠 /' };
  if (raw.startsWith('/') || raw.startsWith('~')) return { ok: false, reason: '不允许绝对路径或主目录路径' };
  if (DRIVE_PREFIX.test(raw) || raw.startsWith('//')) return { ok: false, reason: '不允许盘符、UNC 或驱动器相对路径' };
  if (raw.startsWith('-')) return { ok: false, reason: '不允许以 - 开头的类选项路径' };
  const segments = raw.split('/');
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return { ok: false, reason: '路径不允许包含 .. 段' };
    if (segment.startsWith('-')) return { ok: false, reason: '路径段不允许以 - 开头（可能是注入的选项）' };
    out.push(segment);
  }
  if (out.length === 0) return { ok: false, reason: '路径不能指向工作区根目录本身' };
  if (out[0] === '.repo') return { ok: false, reason: '项目路径不能位于 .repo 内' };
  const rel = out.join('/');
  const abs = path.resolve(baseDir, ...out);
  const relative = path.relative(path.resolve(baseDir), abs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { ok: false, reason: '路径越出工作区根目录' };
  }
  return { ok: true, rel, abs };
}

/** Normalize a relative include/manifest filename using POSIX form. */
export function normalizeIncludePath(raw: string): ContainResult {
  const value = raw.trim();
  if (!value) return { ok: false, reason: 'include 名称为空' };
  if (CONTROL_CHARS.test(value)) return { ok: false, reason: 'include 路径包含控制字符' };
  if (value.includes('\\')) return { ok: false, reason: 'include 路径必须使用正斜杠 /' };
  if (value.startsWith('/') || DRIVE_PREFIX.test(value) || value.startsWith('~')) {
    return { ok: false, reason: 'include 必须是相对路径' };
  }
  const parts = value.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return { ok: false, reason: 'include 路径越出允许的目录' };
      out.pop();
      continue;
    }
    out.push(part);
  }
  if (out.length === 0) return { ok: false, reason: '无效的 include 路径' };
  return { ok: true, rel: out.join('/'), abs: out.join('/') };
}

/** True when `candidate` is `root` or a lexically contained descendant. */
export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Convert a Windows drive path to the POSIX form seen by Git Bash (MSYS2).
 * Non-Windows paths are returned normalized. UNC paths have no faithful
 * `/f/...` equivalent, so callers get `unsupported: true` and should use the
 * Windows path or a mapped drive instead of guessing.
 */
export function windowsToGitBashPath(input: string): { ok: true; path: string } | { ok: false; reason: string } {
  if (!input) return { ok: false, reason: '路径为空' };
  if (/[\u0000\r\n]/.test(input)) return { ok: false, reason: '路径包含非法控制字符' };
  if (/^\\\\[?.]\\/.test(input)) return { ok: false, reason: '不支持 Windows 设备路径' };
  const unc = input.match(/^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(.*)$/);
  if (unc) return { ok: false, reason: 'UNC 网络路径无法在 Git Bash 中可靠转换，请映射为盘符' };
  if (/^[A-Za-z]:/.test(input) && !/^[A-Za-z]:[\\/]/.test(input)) {
    return { ok: false, reason: '驱动器相对路径（如 F:foo）含义不明确，请使用绝对路径' };
  }
  const drive = input.match(/^([A-Za-z]):([\\/].*)?$/);
  if (drive) {
    const letter = drive[1]!.toLowerCase();
    const restRaw = drive[2] ?? '\\';
    const rest = restRaw.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
    const resolved: string[] = [];
    for (const seg of rest) {
      if (seg === '..') resolved.pop();
      else resolved.push(seg);
    }
    return { ok: true, path: `/${letter}/` + resolved.join('/') };
  }
  if (/^[\\/]/.test(input)) {
    // Already a POSIX-looking absolute path: normalize duplicate separators but keep it POSIX.
    const normalized = path.posix.normalize(input.replace(/\\/g, '/'));
    return { ok: true, path: normalized };
  }
  return { ok: true, path: path.win32.normalize(input).replace(/\\/g, '/') };
}

/**
 * Quote one argument for POSIX shells (Git Bash). Always uses single quotes so
 * command substitutions, backticks, globs, redirections and newlines are inert.
 * Embedded single quotes become `'\''`.
 */
export function shQuote(value: string): string {
  if (value.includes('\u0000')) throw new Error('无法为包含 NUL 的参数生成 shell 引用');
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Render an argv vector as a display-only shell-quoted command line. */
export function formatPosixCommand(argv: readonly string[]): string {
  return argv.map(shQuote).join(' ');
}

export function displayPathForProject(root: string, projectPath: string): string {
  return path.join(root, ...projectPath.split('/'));
}
