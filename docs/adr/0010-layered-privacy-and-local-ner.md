# ADR-0010：分层隐私检测、确定性假名与本地 NER 框架

状态：模块已实现；引擎/出域调用点接线与真实模型验收尚未完成。

## 决策

检测以列名门控、真实校验位和值规则为起点，再登记本次运行内已知值；UTF-8 少于 8 字节的值不传播。值规则保留 Magpie 的 markers/back/ahead/bound/ok/at 结构，排除编号、金额、哈希子串和数量表达。NER 仅扫描调用者声明的自由文本，阈值默认 0.8；其结果附 suspected，不能视为已确认事实。合并按 UTF-16 起点优先，同起点取最长。DetectionSchema 未变；suspected 是运行层复核元信息。

假名严格使用 HMAC-SHA256(kind + NUL + 原值) 前五字节的小写 Base32，不 trim，不建反查表。40 位截断存在碰撞可能，不能声称永不碰撞；整列接口发现碰撞便拒绝输出，避免改变 COUNT(DISTINCT)。force_exclude 返回不输出该列的指令；allow_expose 需要宿主提供能力校验回调，宿主须消费绑定案卷的单次令牌。此模块不代替引擎鉴权。

出域接口先遍历整份 JSON 登记已知值，再替换叶子值及键，复检完整序列化字符串与带列上下文的叶子。任一残留或异常统一返回无原文的 OUTBOUND_BLOCKED。成功才写脱敏 JSON、SHA-256 和仅含 kind/by/placeholder/len 的审计。调用方必须发送返回的 json，不得另行序列化原对象。allow_expose 不绕过出域闸门。

## 本地模型与实际分词格式

固定 QuantumNous/astrlink-guard revision `7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4`（v0.1.3，Apache-2.0）。三个文件约 39 MB（权重约 37 MB），清单包含大小及 SHA-256。来源：

- https://github.com/yetone/magpie/blob/main/internal/pii/astrlink.go
- https://huggingface.co/QuantumNous/astrlink-guard/tree/7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4

核对该 revision 的 tokenizer.json 后确认其实际为 Unigram + 预编译 SentencePiece normalizer，并非任务描述中的 WordPiece。因此提供 WordPiece 辅助实现，但禁止用它替代 AstrLink 分词。原生路径动态加载可选 onnxruntime-node，并要求宿主注入兼容的本地 tokenizer（返回原文 UTF-16 offsets）；缺失时清晰报错。尚未内置该 Unigram normalizer，因此当前框架不能声称开箱完成 AstrLink 原生端到端推理。标签顺序按同 revision config.json 固定，长文本采用重叠窗口。

pullAstrLinkModel 是供 models pull 命令接线的独立函数，不修改本轮范围外 CLI。offline 在调用下载器前拒绝，运行时永不自动下载。缓存命名空间由宿主绑定模型 revision/配置，文件名为文本 SHA-256，内容仅 span 类型、位置、置信度，不存原文。pf-serve 仅保留接口，不启动进程。重新分发模型时须保留上游许可证及 NOTICE；本仓库不分发权重。

## 验证及边界

tests/privacy.test.ts 覆盖真实身份证日期与校验位、Luhn、手机号段、11 位编号/金额与哈希负例、UTF-8 追踪阈值、span 优先序、TypeBox 假名契约、SQLite COUNT(DISTINCT)、密钥权限、三决策、整 JSON 漏检阻断、异常阻断、落盘无原值、离线注入推理、下载摘要拒绝和 BIO 聚合。GC-006 只含人工合成数据，NER 使用确定性注入，不代表真实模型精召率。

后续宿主接线必须完成：能力令牌消费、两处外发调用统一使用本接口、models pull CLI、兼容 Unigram tokenizer、真实模型自由文本验收。现有 redaction.ts 未被替换。
