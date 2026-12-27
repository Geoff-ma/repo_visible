/** Long-running child-process runner with streamed output, cancellation and bounded buffers. */
import { ChildProcess, spawn } from 'node:child_process';

export interface ShellRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  cancelled: boolean;
  timedOut: boolean;
  truncated: boolean;
  error?: string;
}

export interface ShellRunHandle {
  readonly pid?: number;
  cancel(): void;
  readonly done: Promise<ShellRunResult>;
}

export interface ShellRunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Maximum bytes of stdout+stderr forwarded; later output is dropped and flagged. Default 2 MiB. */
  maxOutputBytes?: number;
  /** Optional safety timeout for the whole command. */
  timeoutMs?: number;
}

const DEFAULT_MAX_OUTPUT = 2 * 1024 * 1024;

/** Remove common ANSI SGR / OSC escape sequences so logs stay plain and readable. */
export function stripTerminalEscapes(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '');
}

function killTree(child: ChildProcess, platform: NodeJS.Platform): void {
  const pid = child.pid;
  if (!pid) return;
  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { try { child.kill(); } catch { /* ignore */ } });
      killer.unref();
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
  }
}

/**
 * Spawn a program directly (no intermediate shell) and stream decoded chunks.
 * Cancellation kills the whole process tree where the platform allows it.
 */
export function runShellCommand(
  file: string,
  args: readonly string[],
  options: ShellRunOptions,
  onOutput?: (chunk: string) => void,
): ShellRunHandle {
  const maxOutput = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT);
  const platform = process.platform;
  let child: ChildProcess;
  let resolveDone!: (result: ShellRunResult) => void;
  const done = new Promise<ShellRunResult>((resolve) => { resolveDone = resolve; });
  let settled = false;
  let cancelled = false;
  let timedOut = false;
  let truncated = false;
  let forwarded = 0;
  let fallbackTimer: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    child = spawn(file, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      windowsHide: true,
      detached: platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const result: ShellRunResult = { exitCode: null, signal: null, cancelled: false, timedOut: false, truncated: false, error: err instanceof Error ? err.message : String(err) };
    return { cancel() { /* already failed */ }, done: Promise.resolve(result) };
  }

  const finish = (result: ShellRunResult): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (fallbackTimer) clearTimeout(fallbackTimer);
    resolveDone(result);
  };
  const forward = (chunk: Buffer): void => {
    if (forwarded >= maxOutput) { truncated = true; return; }
    if (!onOutput) { forwarded += chunk.length; return; }
    let text = stripTerminalEscapes(chunk.toString('utf8')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!text) return;
    let bytes = Buffer.byteLength(text, 'utf8');
    if (forwarded + bytes > maxOutput) {
      const remaining = Math.max(0, maxOutput - forwarded);
      text = Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8');
      bytes = Buffer.byteLength(text, 'utf8');
      truncated = true;
    }
    if (!text) return;
    forwarded += bytes;
    try { onOutput(text); } catch { /* consumer errors must not break the process lifecycle */ }
  };

  child.stdout?.on('data', (chunk: Buffer) => forward(chunk));
  child.stderr?.on('data', (chunk: Buffer) => forward(chunk));
  child.on('error', (err) => {
    finish({ exitCode: null, signal: null, cancelled, timedOut, truncated, error: err.message });
  });
  child.on('close', (code, signal) => {
    finish({ exitCode: code, signal: signal ?? null, cancelled, timedOut, truncated });
  });

  const triggerCancel = (): void => {
    if (settled) return;
    killTree(child, platform);
    // If a grandchild keeps pipes open or taskkill is unavailable, resolve soon anyway.
    if (!fallbackTimer) {
      fallbackTimer = setTimeout(() => {
        finish({ exitCode: null, signal: null, cancelled, timedOut, truncated, error: cancelled ? '命令已取消' : '命令进程未正常退出' });
      }, 4000);
      fallbackTimer.unref?.();
    }
  };

  timer = options.timeoutMs !== undefined && options.timeoutMs > 0
    ? setTimeout(() => { timedOut = true; triggerCancel(); }, options.timeoutMs)
    : undefined;

  return {
    get pid() { return child.pid; },
    cancel() {
      if (settled) return;
      cancelled = true;
      triggerCancel();
    },
    done,
  };
}
