# Repo Workspace 演示工作区

本目录是**完全合成的演示数据**，不包含任何真实 Android/AOSP 源码、账户、令牌或公司信息。
`workspace/` 是一个可以直接用 VS Code 打开的 repo 风格工作区：`.repo/` 布局与清单是手写的，
项目目录则是由 `scripts/create-demo.mjs` 创建的真实本地 Git 仓库（仅含示例文本文件）。
它用于查看仓库状态表；里面的 `https://example.invalid/...` 是保留域名且缺少真实项目，不能用来实际运行 `repo sync/upload`，试用命令请使用真实的 repo 工作区。

重新生成（会先删除并重建本目录下的 `workspace/` 与 `origin.git/`）：

```powershell
node scripts/create-demo.mjs
```

## 打开方式

1. 在 VS Code 中打开 `demo/workspace` 文件夹（不是 `demo`，也不是 `.repo`）。
2. 点击活动栏的 **Repo Workspace** 图标，或运行命令 **Repo Workspace: 打开仪表盘**。
3. 扩展会自动扫描一次；也可以点击仪表盘右上角的 **刷新状态**。
4. `scripts/create-demo.mjs` 需要本机有 `git`；扩展运行需要 VS Code 1.95+ 和 Git for Windows（Git Bash）。

## 预期状态

| 项目 | 预期状态 | 演示要点 |
| --- | --- | --- |
| `frameworks/base` | 干净、与上游同步 | 被 `extend-project` 扩展过，groups 含 `demo-extra`；`origin/main` 同时用于 ahead/behind 演示 |
| `frameworks/native` | 干净、领先上游 2 个提交 | 本地提交未推送 |
| `hardware/libhardware` | 干净、落后上游 1 个提交 | 在 clone 之后 fetch 了新的远端提交 |
| `packages/apps/Settings` | 有改动 | 未暂存修改 `README.md`、已暂存新增 `src/NewFeature.kt`、重命名 `src/OldScreen.kt` → `src/RenamedScreen.kt`、未跟踪目录 `notes/` |
| `packages/modules/Bluetooth` | 有改动、1 个冲突 | `main` 与 `feature/le-audio` 合并冲突，`src/stack.txt` 为 `UU` |
| `vendor/legacy` | 干净、已重新声明 | 先被 `remove-project` 移除，随后再次声明（旧标签与移除记录保留） |
| `vendor/overlay-local`（`vendor/overlay`） | 干净、本地覆写 | `.repo/local_manifests/demo-local.xml` 把路径从 `vendor/overlay` 覆盖为 `vendor/overlay-local` |
| `vendor/partner/detached` | 干净、detached HEAD | 指针不在任何分支上 |
| `vendor/local-tools` | 干净 | 只通过 `local_manifests/includes/local-extra.xml` 加入（展示本地 include 链） |
| `external/unborn-notes` | 干净、尚无提交 | 空仓库，默认分支 `main` 还没有任何 commit |
| `external/not-a-repo` | 非 Git 仓库 | 目录存在但不是 Git 工作树 |
| `vendor/omitted` | 目录缺失 | 清单声明了，但目录不存在（模拟尚未 sync） |

工作区根目录 `.repo/manifest.xml` 共声明 12 个**生效**项目。`origin.git/` 是位于工作区之外的裸仓库，
仅用于本地 `clone`/`push`/`fetch` 生成 ahead/behind 状态；url 使用相对路径，不含网络地址（清单里的
`https://example.invalid/...` 是保留域名，仅作为展示文本，扩展不会访问它）。

## 故意留下的告警

- `<notice>`：repo 的可选说明元素；本扩展的静态解析器不应用它，会给出 `unsupported-feature`。
- `<include name="optional-not-present.xml" />`：故意引用不存在的文件，静态解析器会记录一条 `include-missing` 告警，不会影响仓库表。

新界面的预览截图在 `demo/preview/`（`node scripts/build-preview.mjs` 重新生成）；截图由真实仪表盘资源 + 本演示工作区的状态数据在 Chromium 中渲染，用于查看界面外观。

## 真实验证示例

`npm test` 之外，可用扩展本身扫描演示工作区得到：

```text
总项目 12 · 干净 8 · 有改动 2 · 缺失 1 · 非 Git 1 · 错误 0
领先 1 · 落后 1 · 已暂存 1 · 未暂存 1 · 未跟踪 1 · 冲突文件 1 · 重命名 1 · 尚无提交 1 · detached 1
```

这些数字来自真实 `git status --porcelain=v2 --branch` / `git log` 的本地只读查询，不包含任何网络请求。
