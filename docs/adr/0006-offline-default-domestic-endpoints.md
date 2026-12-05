# ADR-0006：默认离线，联网只许本地或境内端点

- 状态：已采纳
- 日期：2026-12-04

## 背景

政务表格默认不能出境。工具一旦默认连海外模型，或者在离线声明下偷偷发请求，合规口径就站不住。

## 决策

- `--mode` 默认 `offline`。离线模式下只允许 `non-ai` 策略，传入任何需要模型的策略都直接报错。
- 联网模式（`redacted` / `local-llm`）构造客户端前要校验端点：只放行回环地址、私网地址和境内厂商域名白名单；`openrouter/`、`gpt-`、`claude-`、`gemini-` 等模型名一律拒绝。
- 发给模型的列画像和工具结果先经过 PII 脱敏。

## 实现与验证

- [src/cli.ts](../../src/cli.ts)：`--mode` 解析，离线模式拦截 LLM 策略。
- [src/llm.ts](../../src/llm.ts)：`assertCompliantLlmConfig()` 与境内域名白名单。
- [src/redaction.ts](../../src/redaction.ts)：列级和行内 PII 脱敏。
- [tests/hardening.test.ts](../../tests/hardening.test.ts)："enforces local/domestic LLM endpoints and blocks overseas models"、"redacts PII columns and inline phone/ID numbers"。

## 已知局限

还没有出域前的二次复检（Fail-Closed），也没有 `outbound_payload.json` 留档。见黄金骨架第 6.3 节。
