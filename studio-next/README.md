# DataClinic Next（`studio-next/` · 默认治数工作台）

DataClinic `v0.4.0` 默认本地可视化治数工作台：基于 **Vite + SolidJS + TypeScript** 与模块化 **L1 缓存高速本地网关** 构建，已接管根仓库 `npm start`、macOS 原生桌面端 `dist/DataClinic.app`（及独立桌面壳 `studio-next/dist/DataClinic Next.app`）与 Windows 双击启动器 `desktop/windows/Launch-DataClinic.bat`，同时 100% 复用 DataClinic 核心 DuckDB 引擎、AST 语义护栏、AstrLink 本地 NER 与规则飞轮能力（原 `src/surfaces/studio/` 仍通过 `npm run studio` 保留以兼容 CLI 与自动化测试）。

## 核心架构

```text
studio-next/
├── shared/
│   └── types.ts                  # 前后端共享领域类型契约
├── server/
│   ├── index.ts                  # 本地 HTTP/SSE 网关主入口（默认回环端口 4318）
│   ├── config.ts                 # CLI 参数与路径配置
│   ├── middleware/
│   │   ├── cache.ts              # 内存 LRU + 弱 ETag/304 + 预压缩 Gzip + Server-Timing
│   │   └── security.ts           # 本地回环 Origin + 常量时间访问凭据校验
│   ├── services/
│   │   └── engine-bridge.ts      # 复用 DataClinic 核心引擎、平等多表队列与 SSE 自动失效缓存
│   └── routes/
│       ├── api.ts                # 缓存加速 GET / 500 MB 流式上传 / 写入自动失效代理
│       └── static.ts             # 内存预缓存静态资源与 immutable Hash 缓存
├── web/
│   ├── styles/{tokens,app}.css   # 暖档案纸 + 陶土红 + 深青色系（支持浅色/深色/演示模式）
│   ├── api/client.ts             # 会话注入、Server-Timing 采样、SSE 订阅
│   ├── state/store.ts            # SolidJS 细粒度信号中心 + 相邻案卷证据后台预取
│   ├── components/
│   │   ├── Topbar.tsx            # 单行紧凑顶栏 + 多表/多 Sheet 即时切换 + 实时响应耗时指示器
│   │   ├── HealthGauge.tsx       # SVG 健康分仪表盘 + 四维质量条 + 四元组守恒
│   │   ├── VirtualTable.tsx      # 窗口化虚拟滚动数据表（仅渲染可见行）
│   │   ├── ProgressOverlay.tsx   # 实时 SSE 进度遮罩与取消控制
│   │   └── SettingsModal.tsx     # LLM 隐私模式、预设、连通测试与本地 NER 状态
│   └── views/
│       ├── LauncherView.tsx      # 拖拽多表队列（最多 11 张表）/ 路径直开 / 内置示例 / 历史任务
│       ├── OverviewView.tsx      # 健康体检 / 字段隐私矩阵 / 三态虚拟化表格预览
│       ├── ReviewView.tsx        # 键盘驱动 (A/Q/R/U/J/K) 复核队列 + 试算对比 + 规则飞轮
│       └── DeliveryView.tsx      # 闸门编译 / SQL 红绿盾 5 级 AST 管道 / 防篡改演练 / 5 客户端 MCP 与交付包导出
├── desktop/
│   └── macos/DataClinicNextApp.swift # 原生 Swift + WKWebView 外壳（含 blob: 面板保存桥与打印桥）
└── scripts/
    ├── build-web.ts              # Vite + SolidJS 生产静态构建脚本（产物落盘 web/dist/）
    └── build-macos-app.sh        # 独立构建 DataClinic Next.app 脚本
```

## 快速启动

`studio-next/web/dist/` 已随仓库预构建，根仓库执行 `npm install` 后即可直接启动：

```bash
# 从仓库根目录启动默认浏览器版工作台（默认 127.0.0.1:4318，端口占用自动回退）
npm start

# 或构建并启动 macOS 原生桌面应用（产物 dist/DataClinic.app）
npm run desktop:build
npm run desktop:open

# 修改前端源码后重新构建静态产物
npm run studio:build
```

亦可在 `studio-next/` 子目录独立开发调试：

```bash
cd studio-next
npm install
npm run build
npm start
# 或直接打开内置示例数据
npm run start:demo
```

支持参数：`--port <port>`、`--host <host>`、`--input <path>`、`--rules <path>`、`--sheet <name>`、`--open`。
