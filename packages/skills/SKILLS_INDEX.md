# CocoClaw / CocoCloud Skills Index

本索引以 `packages/skills/*/SKILL.md` 的实际文件为准，不记录仓库中不存在的技能。Skill 与运行时保持解耦：Company 只引用技能名，Workspace 决定本次 Run 可见的具体版本和内容哈希。

## 已纳入仓库的技能

| 目录 | Skill 名称 | 版本 | 主要用途 | 格式状态 |
| --- | --- | --- | --- | --- |
| `agent-self-evolution/` | `self-improvement` | 未声明 | 记录错误、纠正和可复用经验 | 兼容 frontmatter，缺少 version |
| `engineering-loop/` | `engineering-loop` | 未声明 | 证据门禁、持久状态、恢复与工程交付循环 | 原版包，含 agent 元数据和 runtime reference |
| `medical-advisor/` | `medical-advisor` | 1.1.0 | 通用医疗信息与多数据源适配 | 标准 SKILL.md |
| `news-aggregator-skill/` | `news-aggregator` | 1.0.0 | 科技、金融和 AI 新闻聚合 | 标准 SKILL.md |
| `pharmacy-operations-advisor/` | Pharmacy Operations Advisor | 1.0.0 | 药店库存、合规和用药辅助 | 旧版章节格式 |
| `stock-analysis/` | `stock-analysis` | 1.0.0 | 股票技术分析和多数据源查询 | 标准 SKILL.md |
| `wind-stock-analyzer/` | Wind Stock Analyzer | 1.0.0 | Wind 数据驱动的股票分析 | 旧版章节格式 |
| `zhongkang-medical-advisor/` | Zhongkang Medical Advisor | 1.0.0 | 中康数据源医疗辅助 | 旧版章节格式 |

## P0 装配规则

- Company 配置只保存 `skillRefs`，不保存凭证，也不扩大 Workspace 权限。
- Workspace 通过 `name + path + sha256` 显式提供技能；同名技能可在不同 Workspace 使用不同内容。
- P0 读取并校验指定 SKILL.md 的内容哈希，使用现有 `parseSkillMarkdown` 提取指令；不扫描或自动加载整个目录。
- 修改技能或 Company 配置只影响新 Run；已创建 Run 使用事件日志中的冻结快照。
- `engineering-loop` 从当前已验证的本地包逐文件复制，三个文件的 SHA-256 与来源完全一致。

## 当前边界

`packages/skills` 目前不是独立 workspace package，因此 P0 不为接入 `SkillRegistry` 额外引入包化、热加载或通用插件平台。后续若确有运行时注册需求，再单独补 package manifest、依赖和兼容测试。

最后核对：2026-11-28，共 8 个实际 Skill 目录。
