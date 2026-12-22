---
name: dsh-dev-workflow
description: 在 DeepSeek Harness 仓库验证功能改动时用开发 Web 和 Ego Lite；构建或部署 macOS 本机 Desktop（Dock 应用）、编写安装接续脚本时使用。
---

# DSH 开发验证与本地安装

## 功能验证：先用 Web

1. 从当前 checkout 构建并验证 Web。优先复用同一 checkout 的开发服务；需要另启时，先确认用户已授权，再把以下命令作为受管后台任务运行。它先构建产物，再启动服务和构建监听。用终端打印的 URL 验证，别把已打包的 Desktop 窗口当成本次改动的预览。

   ```sh
   pnpm run dev:web --no-open --port 0 --patch apps/web/tests/pin-browse-picker.overlay.yml
   ```

   测试原生目录选择器时去掉 `--patch`。客户端插件改动等待监听器重建；Web 外壳或普通包改动重建后刷新，Host 改动重启开发服务后再测。同一 checkout 内，先停 Web 监听器，再单独运行 `build`、`build:artifacts` 或 Desktop 打包。

2. 通过 `route-ego` 加载浏览器指引，用 **Ego Lite** 打开该 URL，实际走一遍改动涉及的用户操作，核对预期界面或状态。报告已观察到的结果；Web 验证不替代仓库要求的针对性测试。
3. 遇到难以用 Web 或 Ego Lite 验证的项，**发现就告诉用户**，不要等到交付。说清哪一步没验证、原因，以及是否需要用户在 macOS Desktop 手测。原生窗口、菜单、系统权限、安装和自动更新不能用 Web 结果代替。

## macOS 本地版：构建与安装分开

只在用户需要本地 Desktop 产物时构建，不因功能测试打包。只有用户在本次构建成功后确认，才退出旧版并安装。

1. **构建**：核实本机原仓库的根目录、远端和默认分支，不从工单 worktree 打包。确认工作树干净，在默认分支快进到获准部署的提交，记录完整 SHA。在根目录运行 `pnpm run package:desktop:mac:local`，旧版可继续运行。仅在退出码为 `0` 且输出 `READY APP:` 时记录暂存包路径和文件标识，构建不生成 DMG、不替换 App。构建失败或缺少暂存路径就停止；从暂存到安装完成，同一 checkout 不再并行打包。
2. **确认**：构建成功后问用户：“新包已就绪。要现在退出本地 DeepSeek Harness、安装并重新打开吗？退出可能中断正在运行的任务。” 等明确同意再继续；拒绝或跳过就保留暂存包，不退出 App。
3. **接续**：把下列步骤写成一次性可执行的 `.command`，检查语法后用 `/usr/bin/env -u ELECTRON_RUN_AS_NODE /usr/bin/open -g -a Terminal "$script"` 把脚本交给独立终端。当前 Harness 退出会切断会话，不能由其后台任务接续。交接失败就保留旧版，给用户手动运行脚本的命令。

### 独立终端脚本

用 Bash 的 `set -Eeuo pipefail` 保留管道错误，`umask 077` 保护日志。为本次安装独占创建记录目录，已存在则拒绝重复执行。用 `tee` 同步显示并保存进度。任一步失败、取消、超时或状态不明，打印阶段和原因，非零退出，不强杀、不继续后续步骤。

1. **核对构建**：固定构建时的仓库、Node 和 `pnpm`（可用 `./node_modules/.bin/pnpm`），复查 HEAD、暂存包路径和文件标识。目标 `app` 为 `"$HOME/Applications/DeepSeek Harness Local Dev.app"`。从暂存包和已有安装包的 `Contents/Resources/app.asar` 根 `package.json` 读取 `version` 和 `dshBuildCommit`。暂存提交须匹配目标 SHA；已装同一版本和提交则结束，不退出。
2. **退出前判断数据库影响**：对照已装与目标提交间的迁移、结构和数据写入逻辑，结合实际配置检查启动时是否会改写或清理已有数据库。确认无变更就记录依据并跳过备份。有影响时先核实实际库路径和备份目录权限，完成一致性备份（SQLite 可用 `.backup`），验证备份可读且完整性检查通过。无法判定或备份验证失败时让旧版继续运行。
3. **正常退出**：用 `NSRunningApplication` 按解析软链接后的 bundle 路径精确匹配本地版，不碰官方版和其他副本。未运行则跳到安装前复查。仅有一个匹配时记录原 PID，核实主可执行文件路径，在调用 `terminate` 前复核 PID 未变。多实例、PID 变化或请求被拒都要停止。提示用户批准应用内退出确认，等待期间不要手动重开。
4. **等待原 PID 消失**：在 shell 中用 `kill -0 "$pid"` 探测原进程，不依赖同一次应用枚举的缓存结果。每两秒打印原 PID 和已等待秒数，例如最多等 180 秒。区分进程不存在和无权探测。
5. **复查并安装**：再次核对 HEAD、暂存包文件标识、版本和提交，任一与本次确认的构建不符就停止。紧贴安装命令重新枚举目标 bundle，再用 `ps` 精确比对主可执行文件完整路径。任一检查发现残留进程或新实例就停止，不退出新实例。运行 `pnpm run install:desktop:mac:local`，只装暂存包。须同时取得安装退出码 `0` 和本次输出的完整行 `APP: $app`。从安装目录重新读取版本和提交，两者都与暂存包一致才继续。
6. **自动重开**：已有的 Terminal 可能仍带有 Node 模式标志，每次打开都用 `/usr/bin/env -u ELECTRON_RUN_AS_NODE /usr/bin/open -g "$app"`。每秒报告启动等待时间并重新查询目标路径，例如最多等 90 秒。确认唯一新 PID 不同于原 PID、仍存活、主可执行文件路径相符且 `isFinishedLaunching` 为真。
7. **验证桌面服务**：`open` 成功不代表桌面就绪。限时等待新 PID 的直接子进程 `dsh-desktop-host/lib/index.js` 和桌面服务就绪（例如共 150 秒）。只探测该宿主监听的 `127.0.0.1` 端口，禁用代理，限时请求 `GET /`。仅接受 HTTP 200 且正文含 `__DSH_BOOT__`，或 HTTP 401 且正文含 `/pairing/client.js`。复核同一主进程和宿主仍存活、父子关系及端口归属未变，才写入成功回执（路径、新 PID、实测版本和提交）。会话恢复后以本次回执核对结果。重开或验证失败时不写成功回执，提示用户查看日志，确认目标未运行后才手动打开一次，不反复重开。

**复用 macOS Computer Use Helper**：本地重打包时保留独立的官方签名 Helper。`desktop` 配置中，`dsh-local-cua-helper-config` 必须在 `@deepseek-ai/dsh-cua-bundle` 之后加载，`cua-macos.helperPath` 使用 `~/Library/Application Support/DeepSeek Harness/Local Helpers/current/DSH Computer Use.app/Contents/MacOS/dsh-cua-native` 展开后的绝对路径。升级 DSH 时，将 `current` 软链接指向匹配版本的 Helper 目录。

启动选项见 [开发指南](../../../docs/development.zh.md#应用命令)；本地打包条件和异常见 [macOS 打包指南](../../../apps/desktop/packaging/README.zh.md#local-macos-dmg-without-release-signing)。
