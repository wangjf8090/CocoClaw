# CocoClaw P0 关联文档同步清单

核对日期：2026-11-29。当前发布范围为本地 P0 实现；真实模型双 Workspace 调用和人工产品验收尚未完成。

| 变更触发点 | 关联文档 | 本次核对 |
| --- | --- | --- |
| Company / Workspace 配置、运行恢复和独立验收 | [v2 设计](COCOCLAW_UPDATE_DESIGN_V2_2026-11-27.md) | 已对应薄配置组合、冻结输入、审批恢复、结果未知不重发和人工验收边界 |
| CLI 接线、模型资源限制和输出结构 | [P0 开发方案](COCOCLAW_P0_DEVELOPMENT_PLAN_2026-11-28.md) | 已同步原始 JSON 结构、Workspace ID、两份最终请求快照；明确先推送本地实现 |
| 技能目录与装配规则 | [技能索引](../../packages/skills/SKILLS_INDEX.md) | 已核对 8 个实际目录；技能通过名称、路径和内容哈希显式装配 |
| 新增架构与实施文档 | [文档索引](../README.md) | 已链接设计、开发方案和本清单 |

输出契约自检：`sections: Record<string, string>` 对应章节名到非空字符串；`obligations` 项严格包含 `id: string`、`addressed: boolean`、`evidence: string`；引用包含 `path`、正整数 `line`、`quote` 和 SHA-256。提示词、严格解析器与回归断言保持一致，独立 obligation card 和 semantic rubric 不注入模型。

模型文本输入以 `UTF8(systemPrompt).byteLength + UTF8(prompt).byteLength` 计量；HTTP body 字节数单独记录，不与模型文本输入混用。请求快照哈希使用键排序后的规范 JSON，不能解释为线上原始字节流哈希。

待跟进：

- [ ] 获得最终请求快照的调用批准并确认执行环境可读取 DeepSeek 凭证；A/B 各一次，失败与未知同样计数。
- [ ] 保存真实响应、usage 和确定性验收结果；完成人工 rubric 逐项核验后再记录 P0-B 产品验收结论。
- [ ] 如模型配置、提示词或资料变化，重新计算快照并同步设计与开发方案。

代码推送不代表 P0-B 产品验收通过。P0 聚焦门禁也不代表全仓 build 通过；开发方案保留既有全仓构建问题说明。测试明细和发布记录保留在本地任务日志，不写入 commit message。
