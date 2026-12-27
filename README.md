# Repo Workspace

把 `repo init / sync / upload / status / start` 做成可视化操作，同时用一张表看每个仓库的状态。

适用于 Windows + Git Bash 下的 Google / Android `repo` 多仓库工作区。界面保持紧凑：一条命令栏、一张仓库状态表、一个命令配置弹窗和一块命令日志区。

## 界面

- **命令栏**：`repo init`、`repo sync`、`repo upload`、`repo status`、`repo start`。点击打开对应参数弹窗，确认后运行。
- **仓库表**：仓库 / 分支（上游、领先/落后）/ 状态 / 改动数量 / 最近提交 / 操作（新窗口打开、打开 Git Bash）。点击行展开查看改动文件、revision、remote、groups、来源与覆写标记。
- **筛选**：搜索、状态筛选、group 筛选；顶部指标（仓库、干净、有改动、冲突、缺失、失败）可点击筛选。
- **命令日志**：后台运行的命令实时显示输出、退出状态，可停止或复制日志；`repo upload` 在 Git Bash 终端中交互运行。
- 自动适配 VS Code 深色 / 浅色主题。

## 安装

环境要求：VS Code 1.95+、Git for Windows（Git Bash），以及可在 **Git Bash 登录环境**中执行的 `repo` 命令（`~/bin/repo` 等位置；可在 Git Bash 中运行 `repo help` 确认）。`repo` 启动器还需要可用的 `python3`。

本机已安装真实的 Google `repo` 启动器 **v2.75**：Git Bash 中执行 `repo --version` 可看到 launcher 版本与 Python 3.14；由于当前网络无法访问 `gerrit.googlesource.com`，`~/bin/repo` 包装脚本默认把 `REPO_URL` 指向 TUNA 镜像（`https://mirrors.tuna.tsinghua.edu.cn/git/git-repo`）下载 repo 工具源码，可通过环境变量 `REPO_URL` 覆盖。Git Bash 的 `~/bin` 不在 PATH 或 Python 不叫 `python3` 时，需要先安装 repo 并为 Git Bash 提供 `python3`。

```powershell
code --install-extension F:\AI研究\Repo可视化管理\repo-workspace-0.0.1.vsix --force
code --list-extensions --show-versions | Select-String repo-workspace
```

也可以在 VS Code 扩展面板的 `…` → **Install from VSIX…** 选择该文件。

打开包含 `.repo/` 的工作区根目录（或 `.repo` 目录本身），点击活动栏的 **Repo Workspace** 图标，或运行命令 **Repo Workspace: 打开仪表盘**。

没有现成工作区时，可以直接打开源码仓库中的合成演示工作区 `demo/workspace`（说明见 `demo/README.md`，演示目录不进入 VSIX）；也可以打开一个空目录，在仪表盘中点击 `repo init` 填写 Manifest URL 初始化。

## 命令弹窗

每个弹窗底部显示将要执行的完整命令（`repo ...`），点击“运行”才会执行。

| 命令 | 弹窗中可填写/勾选 | 执行方式 |
| --- | --- | --- |
| `repo init` | 工作区目录（可选文件夹）、Manifest URL（必填）、分支、Manifest 文件、Groups、Depth、Repo 工具 URL | 后台运行，实时日志，可停止；成功后自动切换到新工作区并扫描 |
| `repo sync` | 范围（全部/指定仓库）、并行数 `--jobs`、`-c`、`--no-tags`、`--optimized-fetch`、`-d`、`--force-sync`、`--prune` | 后台运行，实时日志，可停止；成功后自动刷新状态 |
| `repo upload` | 范围、分支模式（默认 / `-c` 当前分支 / `--br=<分支>`）、`--re`、`--cc` | 打开新的 Git Bash 终端执行，支持交互确认、SSH 等终端提示 |
| `repo status` | 范围、并行数 `-j` | 后台运行，实时日志；完成后刷新状态 |
| `repo start` | 新分支名（必填）、范围（全部 `--all` / 指定仓库） | 后台运行，实时日志；成功后刷新状态 |

说明：

- 后台命令通过 Git Bash 执行；非交互运行设置 `GIT_TERMINAL_PROMPT=0`，避免在无终端时卡在凭据提示。需要交互的 `repo upload` 请在终端中完成。
- 同一时间只运行一条后台命令；命令运行期间命令按钮禁用，可在日志区点击“停止”（Windows 使用 `taskkill /T /F` 终止进程树）。
- 命令输出保存在内存中并设有上限；新命令会替换上一次日志。重新打开 VS Code 后不会保留历史日志或凭据。
- 退出码为 0 视为成功并自动刷新清单与仓库状态；失败/取消时日志区显示退出状态与输出。

## 仓库状态表

每个仓库的 Git 状态由只读命令读取（不执行 `repo`）：

- `git status --porcelain=v2 --branch --untracked-files=normal -z`
- `git log -1 --format=...`

状态包括：干净、有改动、有冲突、领先/落后上游、detached HEAD、尚无提交（unborn）、非 Git、目录缺失、读取失败。改动数量按 Git 报告的改动条目计数，展开行可查看已暂存 / 未暂存 / 重命名 / 冲突 / 未跟踪明细。扫描并发、超时可配置，支持取消；取消或失败不会提交部分结果。

## 配置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `repoWorkspace.repoCommand` | `repo` | 命令前缀/路径；后台与终端命令使用它（默认 `repo`，由 Git Bash 的 PATH 查找） |
| `repoWorkspace.gitBashPath` | `""` | Git Bash 的 `bash.exe`；为空自动探测。命令栏提示未配置时可点击“设置路径” |
| `repoWorkspace.gitPath` | `git` | 读取仓库状态使用的 `git` |
| `repoWorkspace.maxConcurrency` | `8` | 状态扫描并发数，1–32 |
| `repoWorkspace.statusTimeoutSeconds` | `20` | 单仓库状态查询超时秒数，5–120 |

修改 `gitPath` / 并发 / 超时后点击右上角刷新按钮生效；修改 `repoCommand` 后下一条命令即使用新值。

## 命令入口

| 命令 | 说明 |
| --- | --- |
| `Repo Workspace: 打开仪表盘` | 打开或显示仪表盘 |
| `Repo Workspace: 刷新` | 重新读取清单并扫描仓库状态 |
| `Repo Workspace: 选择工作区` | 选择包含 `.repo` 的根目录（或其 `.repo` 目录） |
| `Repo Workspace: 设置 Git Bash 路径` | 指定/验证 `bash.exe`；留空恢复自动探测 |
| 项目树行内：打开项目 / Git Bash 终端 / 复制路径 | 针对当前选中的仓库 |

## 安全与边界

- **命令由固定模板生成**：Webview 只能发送命令名和受限制的选项字段；主进程用 `src/core/repoCommands.ts` 校验并生成 argv，拒绝未知命令、未知字段、非法分支名、非法数字和未知仓库。Webview 不能传入任意命令字符串或路径拼接到 shell 中。
- **结构化参数 + POSIX 引用**：所有参数经校验后选择性加引号，再交给 Git Bash。命令在指定工作目录下执行（`init` 使用所选目录，其他命令使用当前工作区根目录）。
- **只读扫描默认**：打开仪表盘、刷新状态只运行只读 Git 查询与版本探测，不会自动执行 `repo` 或写 Git 配置；`repo` 命令仅在用户点击弹窗“运行”后执行。
- **会修改工作区的操作**：`repo init`、`repo sync`（尤其 `--force-sync`、`--prune`）、`repo upload`（推送评审）、`repo start`（创建分支）由 `repo` 自身执行，可能修改目录、工作树、分支或与远端交互。`repo` 自身的网络、SSH、Gerrit 凭据与提示由 Git Bash/终端处理，本扩展不读取、不保存凭据，不修改 `safe.directory`。
- **Webview 隔离**：严格 CSP、随机 nonce、仅本地资源、无 `innerHTML` / `eval`；清单、提交信息、命令日志等所有文本使用 `textContent` 渲染。
- **清单解析**：静态解析 `.repo/manifest.xml`、include 与 `.repo/local_manifests/*.xml`，仅用于展示仓库、分组和 revision。支持 `project / remote / default / include / remove-project / extend-project` 的常用属性子集；其他标签与属性忽略（保留在解析模型中）。参考真实 `repo` 行为以官方工具为准。内置上限与防护：1 MiB/文档、16 层 include、250 个文件、拒绝 DTD/ENTITY、拒绝越界路径与指向工作区外的符号链接。

## 演示与测试

```powershell
npm test            # 63 项测试
npm run compile     # 编译到 out/
npm run package     # 生成 repo-workspace-0.0.1.vsix
node scripts/create-demo.mjs        # 重建合成 demo/workspace（真实本地 Git 仓库 + 合成 .repo）
node scripts/build-preview.mjs      # 用真实仪表盘资源 + demo 数据渲染预览截图
```

演示工作区包含 12 个合成项目：clean、dirty、staged、rename、untracked、ahead 2、behind 1、merge conflict、detached、unborn、readded、本地覆写、extend-project、本地 include、非 Git、缺失目录。仅用于展示界面，不含真实 Android 源码或凭据。

测试覆盖：

- 命令构建与校验：五个命令的参数映射、默认值、未知字段/仓库、分支与数字校验、注入/空格/引号/特殊字符的 POSIX 引用；
- 命令运行器：实时输出、退出码、输出截断、超时、取消、缺失可执行文件；在真实 Git Bash 中运行假 `repo` CLI 验证带 `&` 的 URL、带空格的 groups 等参数原样到达；另用真实 repo 2.75 在本地 manifest 工作区验证 `init / sync / start / status` 与 `upload --dry-run` 交互提示；
- 路径、清单解析、Git 状态、状态服务、环境探测（与上一版相同的真实 Git 临时仓库集成测试）；
- UI 静态检查（严格 CSP、无远程脚本/HTML sink、静态 id 对齐）以及在轻量伪 DOM 中实际执行 `media/dashboard.js` 的冒烟测试：表格、展开详情、搜索/状态/group 筛选、五个命令弹窗的参数与预览、命令日志/停止/本地关闭、`repo init` 目录选择与错误校验、不信任文本按字面显示。

**真实验证与限制**：

- 已安装真实 Google `repo` 启动器 v2.75（`~/bin/repo`，工具源码启动器 v2.75；Python 3.14）。已在一个临时测试工作区（本地 manifest Git 仓库 + 两个本地项目仓库）上用真实 `repo` 验证：`repo init -u <local-manifest> -b main`、`repo sync --jobs=2 -c --no-tags`、`repo start feature/demo --all`、`repo status -j2` 均成功；`repo upload -c --dry-run app/hello` 正确列出待上传分支并进入交互确认（非 TTY 下按预期中止）。真实 `repo` 2.75 的 `upload --help` 显示当前分支参数为 `-c/--current-branch`（扩展已使用 `-c`），`--br`、`--re`、`--cc` 为官方选项。
- 尚未对接真实 Gerrit / 完整 Android manifest 进行 `repo upload` 实际推送或大规模 `repo sync`；测试用 manifest 与项目均为本地夹具，`repo upload` 的交互输入在终端中完成。
- `repo upload` 仅提供终端交互方式（便于 Gerrit/SSH 提示）；不在内置日志面板中处理交互输入。
- 界面逻辑通过伪 DOM 测试，并用 Chromium 渲染截图；未做真实 Chromium 截图比对或 VS Code Extension Host 内自动化 UI 测试；VSIX 已本地安装与注册验证。
- 仅支持上表列出的命令与选项；不支持任意参数输入、多工作区并行命令、命令历史持久化、`repo sync` 的交互式输入；`repo sync` 预置选项以外的复杂场景请在终端中直接运行 `repo`。

## 开发结构

```text
src/core/       纯 Node 核心：清单解析、路径、Git 状态、repo 命令构建、命令运行器、环境探测
src/extension.ts VS Code 宿主：仪表盘宿主、消息白名单、命令执行/取消、工作区与项目动作、项目树
media/          仪表盘 CSS / JS 与图标（仅本地资源）
test/           node:test 测试（核心、真实 Git、命令、UI 冒烟）
scripts/        create-demo.mjs、build-preview.mjs
demo/           合成演示工作区与预览（不进入 VSIX）
```

## 许可

MIT，完整文本见 `LICENSE`。前期调研文档 `Google repo 可视化管理工具调研.md` 与 `GitHub仓库可视化管理工具调研.md` 保持原样，不进入扩展包。
