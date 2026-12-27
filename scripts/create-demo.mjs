#!/usr/bin/env node
/**
 * Rebuilds demo/workspace with REAL local Git repositories and a synthetic
 * Android-style repo manifest. Only files under demo/ are written. No network,
 * no credentials, no repo CLI execution.
 *
 * Usage: node scripts/create-demo.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');
const demoRoot = path.join(projectRoot, 'demo');
const workspace = path.join(demoRoot, 'workspace');
const origin = path.join(demoRoot, 'origin.git');

if (!demoRoot.startsWith(projectRoot + path.sep)) throw new Error('unexpected demo path');
for (const target of [workspace, origin]) {
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
fs.mkdirSync(demoRoot, { recursive: true });

const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_DATE: '2026-12-20T09:00:00+08:00',
  GIT_COMMITTER_DATE: '2026-12-20T09:00:00+08:00',
};
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function write(dir, rel, content) {
  const target = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}
function config(dir) {
  git(dir, 'config', 'user.name', 'Repo Workspace Demo');
  git(dir, 'config', 'user.email', 'demo@example.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'core.quotepath', 'false');
  git(dir, 'config', 'advice.detachedHead', 'false');
}
function init(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  config(dir);
}
function commitAll(dir, message) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', message);
}
const ws = (...parts) => path.join(workspace, ...parts);

// ---- bare origin + framework/native (ahead) + hardware (behind) ----------
git(demoRoot, 'init', '--bare', '-b', 'main', origin);
const framework = ws('frameworks', 'base');
init(framework);
write(framework, 'README.md', '# Framework (demo)\n\n这是合成示例，不是 AOSP 源码。\n');
write(framework, 'core/java/android/DemoService.java', 'package android.demo;\n\n/** Synthetic demo source. */\npublic final class DemoService {\n    public static String name() { return "demo"; }\n}\n');
commitAll(framework, '初始提交：Android 风格 framework 示例');
git(framework, 'remote', 'add', 'origin', origin.split(path.sep).join('/'));
git(framework, 'push', '-u', 'origin', 'main');

const native = ws('frameworks', 'native');
git(demoRoot, 'clone', origin.split(path.sep).join('/'), native);
config(native);
write(native, 'libs/ui/DemoSurface.cpp', '// Synthetic demo source\nint demo_surface_width() { return 1080; }\n');
commitAll(native, 'ui: 添加 DemoSurface 示例');
write(native, 'libs/ui/DemoSurface.cpp', '// Synthetic demo source\nint demo_surface_width() { return 1440; }\nint demo_surface_height() { return 2560; }\n');
commitAll(native, 'ui: 增加 DemoSurface 高度查询');
git(native, 'remote', 'set-url', 'origin', path.relative(native, origin).split(path.sep).join('/'));

const hardware = ws('hardware', 'libhardware');
git(demoRoot, 'clone', origin.split(path.sep).join('/'), hardware);
config(hardware);
git(hardware, 'remote', 'set-url', 'origin', path.relative(hardware, origin).split(path.sep).join('/'));

write(framework, 'core/java/android/DemoApi.java', 'package android.demo;\n\n/** Synthetic demo API added after cloning. */\npublic interface DemoApi { String version(); }\n');
commitAll(framework, 'api: 新增 DemoApi 示例');
git(framework, 'push', 'origin', 'main');
git(framework, 'remote', 'set-url', 'origin', path.relative(framework, origin).split(path.sep).join('/'));
git(hardware, 'fetch', 'origin');

// ---- dirty working tree: staged, unstaged, rename, untracked --------------
const settings = ws('packages', 'apps', 'Settings');
init(settings);
write(settings, 'README.md', '# Settings (demo)\n\n合成示例应用。\n');
write(settings, 'src/OldScreen.kt', 'package demo.settings\n\nclass OldScreen\n');
write(settings, 'src/Theme.kt', 'package demo.settings\n\nobject Theme\n');
commitAll(settings, 'settings: 初始界面与主题示例');
write(settings, 'README.md', '# Settings (demo)\n\n合成示例应用。\n\n- 未暂存的文档更新（演示用）。\n');
write(settings, 'src/NewFeature.kt', 'package demo.settings\n\nclass NewFeature\n');
git(settings, 'add', 'src/NewFeature.kt');
git(settings, 'mv', 'src/OldScreen.kt', 'src/RenamedScreen.kt');
write(settings, 'notes/待办.txt', '演示：这是一个未跟踪文件。\n');

// ---- merge conflict ---------------------------------------------------------
const bluetooth = ws('packages', 'modules', 'Bluetooth');
init(bluetooth);
write(bluetooth, 'src/stack.txt', 'LE audio: base (demo)\n');
commitAll(bluetooth, 'bluetooth: 初始协议栈示例');
git(bluetooth, 'checkout', '-b', 'feature/le-audio');
write(bluetooth, 'src/stack.txt', 'LE audio: broadcast is enabled (demo feature)\n');
commitAll(bluetooth, 'feature: 开启 LE Audio 广播');
git(bluetooth, 'checkout', 'main');
write(bluetooth, 'src/stack.txt', 'LE audio: unicast is enabled (demo main)\n');
commitAll(bluetooth, 'main: 开启 LE Audio 单播');
const merge = spawnSync('git', ['merge', '--no-edit', 'feature/le-audio'], { cwd: bluetooth, env, encoding: 'utf8' });
if (merge.status === 0) throw new Error('expected a merge conflict in demo Bluetooth repo');

// ---- detached, unborn, clean, readded, overridden replacement, local tool --
const detached = ws('vendor', 'partner', 'detached');
init(detached);
write(detached, 'driver.txt', 'Synthetic partner driver (demo)\n');
commitAll(detached, 'partner: 驱动示例');
git(detached, 'checkout', '--detach', 'HEAD');

const overlayLocal = ws('vendor', 'overlay-local');
init(overlayLocal);
write(overlayLocal, 'overlay/README.md', '# Local overlay (demo)\n\n被本地清单覆写后的示例项目。\n');
commitAll(overlayLocal, 'overlay: 本地覆写版本示例');

const legacy = ws('vendor', 'legacy');
init(legacy);
write(legacy, 'legacy.txt', 'Synthetic legacy component (demo)\n');
commitAll(legacy, 'legacy: 初始示例');
git(legacy, 'tag', 'v1.0');

const localTools = ws('vendor', 'local-tools');
init(localTools);
write(localTools, 'tools/hello.txt', 'Synthetic local-only tool (demo)\n');
commitAll(localTools, 'local-tools: 本地工具示例');

const unborn = ws('external', 'unborn-notes');
init(unborn);

const notGit = ws('external', 'not-a-repo');
fs.mkdirSync(notGit, { recursive: true });
write(notGit, 'README.md', '# Not a Git repository\n\n这个目录用于演示“非 Git 仓库”状态。\n');

// ---- synthetic .repo layout -------------------------------------------------
const manifestDir = ws('.repo', 'manifests');
const localDir = ws('.repo', 'local_manifests');
fs.mkdirSync(path.join(localDir, 'includes'), { recursive: true });
fs.mkdirSync(manifestDir, { recursive: true });
write(ws('.repo'), 'manifest.xml', `<?xml version="1.0" encoding="UTF-8"?>
<!-- Repo Workspace demo: synthetic manifest. Paths are NOT real Android projects. -->
<manifest>
  <notice>演示：notice 是 repo 的可选说明，本扩展只读静态解析，会忽略并提示不支持的子标签。</notice>
  <remote name="demo" fetch="https://example.invalid/demo/manifest" review="https://review.invalid/demo" />
  <default revision="main" remote="demo" groups="demo-base" />

  <project name="frameworks/base" path="frameworks/base" groups="platform" />
  <project name="frameworks/native" path="frameworks/native" groups="platform" />
  <project name="hardware/libhardware" path="hardware/libhardware" groups="hardware" />
  <project name="packages/apps/Settings" path="packages/apps/Settings" groups="apps" />

  <!-- 先移除、后重新声明：查看“重新声明”标记与移除记录 -->
  <project name="vendor/legacy" path="vendor/legacy" revision="refs/tags/v1.0" groups="legacy" />
  <remove-project name="vendor/legacy" />
  <project name="vendor/legacy" path="vendor/legacy" revision="demo-reborn" groups="legacy" />

  <!-- 该原始路径不存在；被 demo-local.xml 覆写为 vendor/overlay-local -->
  <project name="vendor/overlay" path="vendor/overlay" revision="demo-main" groups="partner" />

  <project name="vendor/partner/detached" path="vendor/partner/detached" groups="partner" />
  <project name="packages/modules/Bluetooth" path="packages/modules/Bluetooth" groups="modules" />

  <!-- 扩展 groups：查看 frameworks/base 的“已扩展”与 groups 详情 -->
  <extend-project name="frameworks/base" groups="demo-extra" />

  <include name="demo-extra.xml" />
  <!-- 故意引用不存在的 include：用于演示告警与 include 边 -->
  <include name="optional-not-present.xml" />
</manifest>
`);
write(manifestDir, 'demo-extra.xml', `<?xml version="1.0" encoding="UTF-8"?>
<!-- Included by .repo/manifest.xml. This file is synthetic demo data. -->
<manifest>
  <project name="external/unborn-notes" path="external/unborn-notes" revision="main" />
  <project name="external/not-a-repo" path="external/not-a-repo" revision="main" />
  <project name="vendor/omitted" path="vendor/omitted" revision="main" />
</manifest>
`);
write(localDir, 'demo-local.xml', `<?xml version="1.0" encoding="UTF-8"?>
<!-- Demo local manifest: overrides vendor/overlay and includes another local file. -->
<manifest>
  <include name="includes/local-extra.xml" />
  <project name="vendor/overlay" path="vendor/overlay-local" revision="demo-local" groups="local" />
</manifest>
`);
write(path.join(localDir, 'includes'), 'local-extra.xml', `<?xml version="1.0" encoding="UTF-8"?>
<!-- Only loaded through the include above (not a top-level local_manifests/*.xml file). -->
<manifest>
  <project name="vendor/local-tools" path="vendor/local-tools" revision="main" groups="local" />
</manifest>
`);

const summary = [
  ['frameworks/base', 'clean, synced, extended'],
  ['frameworks/native', 'clean, ahead 2'],
  ['hardware/libhardware', 'clean, behind 1'],
  ['packages/apps/Settings', 'dirty: unstaged, staged-new, renamed, untracked'],
  ['packages/modules/Bluetooth', 'dirty: unmerged conflict'],
  ['vendor/legacy', 're-added project (clean)'],
  ['vendor/overlay-local', 'overridden by local manifest (clean)'],
  ['vendor/partner/detached', 'detached HEAD (clean)'],
  ['vendor/local-tools', 'added by local include (clean)'],
  ['external/unborn-notes', 'unborn branch (clean, no commits)'],
  ['external/not-a-repo', 'not a Git repository'],
  ['vendor/omitted', 'missing directory'],
];
fs.writeFileSync(path.join(ws('.repo'), 'demo-summary.json'), JSON.stringify({ generatedBy: 'scripts/create-demo.mjs', note: 'Synthetic demo only; no real Android sources or credentials.', projects: summary.map(([name, expected]) => ({ name, expected })) }, null, 2) + '\n');
console.log(`Demo workspace generated at ${workspace}`);
for (const [name, expected] of summary) console.log(`  ${name} — ${expected}`);
