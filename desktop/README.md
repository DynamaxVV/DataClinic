# DataClinic 桌面工作台（默认搭载 DataClinic Next）

本目录提供 macOS 原生应用与 Windows 双击启动器，均不依赖 Electron、Tauri 或第三方打包框架，默认直接拉起本机新一代 **`DataClinic Next`**（`studio-next/server/index.ts`，SolidJS + L1 缓存网关）可视化治数工作台，并在关闭窗口后自动清理后台进程。

## 运行前提

- 已安装 Node.js 22.5+（推荐 22.13+ / 24+，因内核依赖内置 `node:sqlite`），并在仓库根目录执行过 `npm install`（仓库已自带预构建 `studio-next/web/dist/`，无需额外单独安装前端依赖即可开箱运行）
- macOS 构建需系统自带 Xcode Command Line Tools（`swiftc`、`iconutil`、`codesign`），系统版本 macOS 12+
- Windows 需系统自带 PowerShell 与 Microsoft Edge 或 Google Chrome

## macOS（`DataClinic Next.app`）

使用系统 `swiftc` 编译为原生 AppKit + `WKWebView` 应用，产物位于 `studio-next/dist/DataClinic Next.app`，默认安装到 `/Applications/DataClinic Next.app`。如果 `/Applications` 不可写，则装到 `~/Applications/DataClinic Next.app`。

```bash
# 构建、签名并安装 DataClinic Next.app
npm run desktop:build

# 构建安装后直接从应用目录启动 DataClinic Next 工作台
npm run desktop:open
```

安装后可从「应用程序」双击 **DataClinic Next**。App 通过本机 Node 和仓库依赖启动，保留克隆目录与根目录的 `node_modules`。兼容用的 `DataClinic.app` 仍可通过 `bash scripts/build-macos-app.sh` 构建。

### 桌面端行为说明

- **自动定位项目与 Node**：依次检查 `DATACLINIC_STUDIO_NEXT_ROOT`、`DATACLINIC_ROOT`、`.app` 上级目录、构建时写入的本地 `Info.plist` 路径以及上次用户选中的目录；找不到时弹出原生目录选择器（校验 `package.json`、`src/cli.ts` 与 `studio-next/server/index.ts`）。Node 路径按 SemVer 数值排序依次排查 `DATACLINIC_NODE_BIN`、Homebrew、nvm、fnm、Volta 与 login shell `PATH`（优先选择 Node 22 及以上版本）。
- **回环隔离与零残留**：`DataClinic Next` 绑定 `127.0.0.1` 随机空闲端口，页面导航与下载重定向仅放行当前回环端口与 `blob:`/`data:`/`about:blank`，硬阻断外链跳转。后端以独立进程组（`POSIX_SPAWN_SETPGROUP`）启动，关闭主窗口、异常退出或超时时向整个 `-pgid` 先发 `SIGTERM`（最长等待 1.5 秒），超时再 `SIGKILL`，杜绝残留 Node、`tsx` 或 DuckDB 子进程。
- **MCP 生命周期提醒**：桌面端每 4 秒检测当前工程由外部 AI 客户端拉起的 stdio MCP 进程，数量变化时在窗口内提示。关闭窗口或退出应用前会再次确认，并明确说明关闭 App 只停止本地 Studio 工作台，外部 MCP 仍由对应 AI 客户端独立管理；本应用不会越权终止客户端拥有的进程。
- **原生文件与打印桥接**：支持原生文件选择框（`.csv`/`.xlsx`/`.xls`/`.tsv`/`.jsonl`/`.ndjson`/`.parquet`）、直接 `Blob` 通道（`__dataclinicSaveBlob`）与 `blob:` / HTTP 导出走系统保存面板（单文件上限 100 MB，原子落盘后支持在访达中定位）、以及 `Cmd+P` 原生打印。
- **常用快捷键**：
  - `Cmd+R`：重新加载工作台
  - `Cmd+Shift+P`：切换演示放大模式（联动 `#presenter-toggle`）
  - `Cmd+Shift+D`：切换亮/暗主题（联动 `#theme-toggle`）
  - `Cmd+Shift+O`：在访达中打开 `runs/` 运行目录
  - `Cmd+P`：打印当前页面
  - `Ctrl+Cmd+F`：进入或退出全屏

### 常用构建参数

```bash
# 输出到指定目录或指定 .app 路径（不触发自动安装到系统应用目录）
npm run desktop:build -- --out "/tmp/DataClinic Next.app"

# 仅构建 studio-next/dist/DataClinic Next.app
npm run desktop:build -- --no-install

# 构建并安装覆盖到指定应用目录
npm run desktop:build -- --install-dir ~/Applications
```

若环境变量 `CRAFT_CACHE_ROOT` 已指向有效缓存目录，临时 `.iconset` 与中间编译文件会落在 `$CRAFT_CACHE_ROOT/DataClinic/` 下并在脚本退出时自动清理。

### 本地调试与日志接口

体检失败时，进度遮罩支持查看与复制当前任务的结构化诊断、错误阶段和最近日志。所有调试接口均受本机回环地址、`Host`/`Origin` 校验和 `X-Studio-Token` 保护：

```bash
# 任务、会话、已注册调试入口的摘要
curl -H "X-Studio-Token: <token>" http://127.0.0.1:<port>/api/debug/status

# 当前任务进度、结构化错误与诊断详情
curl -H "X-Studio-Token: <token>" http://127.0.0.1:<port>/api/debug/progress

# 最近一次出域隐私拦截（不包含待出域原值）
curl -H "X-Studio-Token: <token>" http://127.0.0.1:<port>/api/debug/privacy

# 支持 limit 与 since 过滤；scope 可为 progress 或 events
curl -H "X-Studio-Token: <token>" "http://127.0.0.1:<port>/api/logs?scope=progress&limit=100&since=0"
curl -H "X-Studio-Token: <token>" "http://127.0.0.1:<port>/api/logs?scope=events&limit=100&since=0"
```

出域隐私错误会带 `category=outbound_privacy`、真实参照文件名、参照别名、列名、检测类别与检测层；绝不记录被拦截列的原值。

## Windows（双击启动器）

安装 Node.js 22.5+ 和仓库依赖后，双击 `desktop/windows/Launch-DataClinic.bat`。启动器使用已安装的 Edge 或 Chrome。

1. 自动定位仓库根目录与本机 `node.exe`，在 `127.0.0.1` 随机端口后台启动 `DataClinic Studio Next`（`studio-next/server/index.ts`）；
2. 使用临时独立配置目录（`--user-data-dir`）以独立应用窗口模式拉起 Edge 或 Chrome（`--app=<url>`）；
3. 关闭应用窗口后自动终止 Node 进程树并清理临时浏览器目录。

## 排障

- **提示找不到 `node_modules`**：先在仓库根目录运行 `npm install`，再点击启动界面的「重试启动」。
- **自定义路径**：可通过环境变量 `DATACLINIC_ROOT` 指定仓库目录、通过 `DATACLINIC_NODE_BIN` 指定 Node 可执行文件路径；在 macOS 端也可通过菜单栏「文件 -> 重新选择项目目录…」切换目录。
