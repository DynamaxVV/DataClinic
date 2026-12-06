# DataClinic 桌面工作台

本目录提供 macOS 原生应用与 Windows 双击启动器，均不依赖 Electron、Tauri 或第三方打包框架，直接拉起本机 `DataClinic Local Studio` 并在关闭窗口后自动清理后台进程。

## 运行前提

- 已安装 Node.js 22.5+（推荐 22.13+ / 24+，因内核依赖内置 `node:sqlite`），并在仓库根目录执行过 `npm install`
- macOS 构建需系统自带 Xcode Command Line Tools（`swiftc`、`iconutil`、`codesign`），系统版本 macOS 12+
- Windows 需系统自带 PowerShell 与 Microsoft Edge 或 Google Chrome

## macOS（`DataClinic.app`）

使用系统 `swiftc` 编译为原生 AppKit + `WKWebView` 应用，产物输出到 `dist/DataClinic.app`（已被 `.gitignore` 忽略，不入仓）：

```bash
# 构建并做本地签名
npm run desktop:build

# 构建后直接启动
npm run desktop:open
```

构建完成后，双击 `dist/DataClinic.app` 即可打开工作台，无需打开终端。

### 桌面端行为说明

- **自动定位项目与 Node**：依次检查 `DATACLINIC_ROOT`、`.app` 上级目录、构建时写入的本地 `Info.plist` 路径以及上次用户选中的目录；找不到时弹出原生目录选择器。Node 路径依次排查 `DATACLINIC_NODE_BIN`、Homebrew、nvm、fnm、Volta 与 login shell `PATH`。
- **回环隔离与零残留**：Studio 绑定 `127.0.0.1` 随机空闲端口，页面导航仅放行当前回环源与 `blob:`/`data:`/`about:blank`，拦截外链跳转。后端以独立进程组启动，关闭主窗口或退出应用时先发 `SIGTERM`（最长等待 1.5 秒），超时再 `SIGKILL`，避免残留 Node 或 DuckDB 进程。
- **原生文件与打印桥接**：支持原生文件选择框（`.csv`/`.xlsx`/`.xls`/`.tsv`/`.jsonl`/`.ndjson`/`.parquet`）、`blob:` 与 HTTP 导出走系统保存面板（单文件上限 100 MB，保存后支持在访达中定位）、以及 `Cmd+P` 原生打印。
- **常用快捷键**：
  - `Cmd+R`：重新加载工作台
  - `Cmd+Shift+P`：切换演播大屏模式
  - `Cmd+Shift+D`：切换亮/暗主题
  - `Cmd+Shift+O`：在访达中打开 `runs/` 运行目录
  - `Cmd+P`：打印当前页面
  - `Ctrl+Cmd+F`：进入或退出全屏

### 常用构建参数

```bash
# 输出到指定目录或指定 .app 路径
bash scripts/build-macos-app.sh --out /tmp/DataClinic.app
```

若环境变量 `CRAFT_CACHE_ROOT` 已指向有效缓存目录，临时 `.iconset` 与中间编译文件会落在 `$CRAFT_CACHE_ROOT/DataClinic/` 下并在脚本退出时自动清理。

## Windows（双击启动器）

双击 `desktop/windows/Launch-DataClinic.bat` 即可运行：

1. 自动定位仓库根目录与本机 `node.exe`，在 `127.0.0.1` 随机端口后台启动 Studio；
2. 使用临时独立配置目录（`--user-data-dir`）以独立应用窗口模式拉起 Edge 或 Chrome（`--app=<url>`）；
3. 关闭应用窗口后自动终止 Node 进程树并清理临时浏览器目录。

## 排障

- **提示找不到 `node_modules`**：先在仓库根目录运行 `npm install`，再点击启动界面的「重试启动」。
- **自定义路径**：可通过环境变量 `DATACLINIC_ROOT` 指定仓库目录、通过 `DATACLINIC_NODE_BIN` 指定 Node 可执行文件路径；在 macOS 端也可通过菜单栏「文件 -> 重新选择项目目录…」切换目录。
