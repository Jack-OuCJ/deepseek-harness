---
name: dsh-dev-workflow
description: 在 DeepSeek Harness 仓库验证功能改动时，用开发 Web 和 Ego Lite 测试；需要构建或更新本地 macOS Dock 应用时，按两步流程打包和安装。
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

1. **构建**：在仓库根目录运行 `pnpm run package:desktop:mac:local`；旧版可以继续运行。该命令不生成 DMG、不替换 App；等终端打印 `READY APP:`，才有验证通过的新包可装。构建失败就停在这一步。
2. **确认**：构建成功后问用户：“新包已就绪。要现在退出本地 DeepSeek Harness、安装并重新打开吗？退出可能中断正在运行的任务。” 等明确同意再继续；拒绝或跳过就保留暂存包，不退出 App。
3. **交给独立终端**：确认暂存包仍在、构建用的 Node 和 `pnpm` 可用。准备一次性 `.command`，用 `open -a Terminal` 交给 macOS 终端执行。脚本固定为同一 checkout 和同一 Node 环境，保留终端输出；没有全局 `pnpm` 时用 `./node_modules/.bin/pnpm`。不要用由当前 Harness 管理的后台任务执行退出后的步骤：退出会切断当前会话。无法交给独立终端时，保留旧版并给用户手动命令。
4. **退出、安装、打开**：独立终端按以下顺序执行，任何一步失败都停止并打印原因：
   1. 仅请求 `~/Applications/DeepSeek Harness Local Dev.app` 正常退出：通过 macOS `NSRunningApplication` 按实际 bundle 路径匹配，调用 `terminate`，等待该 App 不再运行。已退出则继续；出现退出确认请用户在 App 内批准。超时或取消则停止，不强杀，不退出官方版或其他副本。
   2. 运行 `pnpm run install:desktop:mac:local`。它不重新构建，只安装暂存包。必须同时看到退出码 `0` 和 `APP:` 才能继续。失败时保留旧版和暂存包，排除原因后可重试安装。
   3. 运行 `open "$HOME/Applications/DeepSeek Harness Local Dev.app"`，按路径打开新版。只在终端确认该路径的 App 已启动后报告成功；当前聊天可能断开，以独立终端的输出为准。

**复用 macOS Computer Use Helper**：本地重打包时保留独立的官方签名 Helper。`desktop` 配置中，`dsh-local-cua-helper-config` 必须在 `@deepseek-ai/dsh-cua-bundle` 之后加载，`cua-macos.helperPath` 使用 `~/Library/Application Support/DeepSeek Harness/Local Helpers/current/DSH Computer Use.app/Contents/MacOS/dsh-cua-native` 展开后的绝对路径。升级 DSH 时，将 `current` 软链接指向匹配版本的 Helper 目录。

启动选项见 [开发指南](../../../docs/development.zh.md#应用命令)；本地打包条件和异常见 [macOS 打包指南](../../../apps/desktop/packaging/README.zh.md#local-macos-dmg-without-release-signing)。
