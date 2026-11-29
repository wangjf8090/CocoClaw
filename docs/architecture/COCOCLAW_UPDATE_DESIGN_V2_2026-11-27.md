# CocoClaw Update Design v2

> **设计日期**：2026-11-27\
> **Review 定稿**：2026-11-28，完成 contract v5 实施前复审、模型期限上下界和日志恢复用例核对\
> **状态**：设计已进入实施。P0-A 已实现、通过门禁并由 Owner 接受；P0-B 代码与 fake-adapter 产品闭环已通过本地门禁，真实模型双 Workspace 验收仍待单独批准。\
> **总目标**：CocoClaw 以轻量运行内核承载可配置的 Company + Workspace。先验证单工具的可靠执行，再验证同一工作配置跨 Workspace 的真实 Agent 任务。组合层采用配置引用和显式解析，复用现有执行接口；复杂权限继承、多 Agent 调度及通用 Provider 平台按实际需求扩展。\
> **P0 交付**：A 内核验收 + B 最小产品验收。两者均为确定交付项；只完成 A 不能宣称 P0 产品目标完成。

## 1. Review 结论

初稿将远期平台能力写进 P0；第一次收敛又把用户已明确要求的配置组合一起后置。本轮修正后，保留轻量内核，补回薄配置组合和确定的产品验收：

- **统一使用 Company + Workspace，Space 仅为 Workspace 的同义称呼。配置组合进入 P0-B**，组织树、Binding 数据库、权限继承和管理后台后置。
- **删除统一七类 provider 与 ProviderDescriptor 契约。优先使用现有类型、类和函数注入。**
- **P0-A 验内核**：固定请求 → 审批 → 真实本地只读工具 → 确定性验收 → 本地结果，支持有限的跨进程恢复。
- **P0-B 验产品**：一个 Company 模板 + 一个真实 Agent 执行实现 + 两个本地测试 Workspace，完成读取资料、生成带来源的检查清单、独立验收和本地交付。
- 正确交付评测卡随闭环一起生成；A/A 用于检查确定性和证据隔离，Context/Plan 消融实验放到真实模型接入以后。
- 内核新增本地运行控制器和具体文件存储；组合层只补配置解析与一个具体执行函数。事件追加落盘，恢复时折叠事件；不同时建设 snapshot、通用 event sourcing 框架和分布式 lease。
- 每个后续扩展必须有实际消费者、明确缺口和验收用例。可扩展性由现有接口边界和版本化输入保证。

本次替代初稿的“七类 provider”“完整 Company + Space Manifest”和无条件恢复承诺，也撤回第一次收敛版“Company 仅作标签、等待两个真实项目才提供组合”的限制。Memory 三阶段、独立验收和全过程成本原则继续保留。

### 1.1 实施核对（2026-11-28）

实现保持了本设计的轻量边界：Company 和 Workspace 是两份严格 JSON 配置，经一个解析函数冻结成 Run；没有 Company 服务、Binding 数据库、组织树、Graph、外部 Memory 或统一 Provider 平台。

| 设计点 | 实际落点 | 已验证状态 |
| --- | --- | --- |
| Company + Workspace 组合 | `packages/harness/src/pilot/config.ts` | 严格字段、未知技能、路径逃逸、同名技能隔离、配置变更只影响新 Run均有测试 |
| 逐份资料审批与恢复 | `packages/harness/src/pilot/pilot-runner.ts`、既有 ToolApprovalManager/FileRunStore | 两份资料使用不同 approvalId；旧 ID 不得批准下一份；started-only 不重发 |
| 单一模型接点 | 既有 ModelAdapter 增加可选 `ModelInvokeOptions`；Pilot 注入 harness 内具体 DeepSeek Messages 实现 | 共享 DeepSeekAdapter、Router/fallback 和其它 adapter 默认不变；Pilot 固定请求与旧单参数 adapter 兼容用例通过 |
| 资源和竞态控制 | `packages/harness/src/pilot/model-call-controller.ts` | 三项限制必填且非 null；65536 bytes、2048 tokens、60000 ms、started 落盘耗时、timer 上下界、截止点、慢 fsync、取消和晚到响应已覆盖 |
| 独立验收 | `product-oracle.ts` + `examples/cococlaw-pilot/oracle/` | Company requiredSections 与 obligation/rubric 随 Run 冻结；人工项目集合必须完全一致；伪造引用和遗漏义务失败；无人审记录保持 unverified |
| Skill 组合 | Workspace 显式 `name/path/sha256`，复用 `parseSkillMarkdown` | 不扫描全目录；同名 Skill 可随 Workspace 改变；冻结 hash 进入 Run |
| CocoCloud/CocoClaw Skill 随仓 | `packages/skills/` 与 `SKILLS_INDEX.md` | 8 个实际 Skill 被索引；`engineering-loop` 原版三文件已校验同 hash |

实现时确认 `packages/skills` 当前不是 workspace package，直接跨包消费 `SkillRegistry` 会引入新的包化和依赖问题。P0 因而复用其 `SkillStandard` 解析接点，而未把 Registry、热加载或插件分发带入内核；这是主动收敛，不改变 Company + Workspace 产品目标。

## 2. Review 发现与代码依据

| 发现 | 证据 / 风险 | 本次设计修正 |
| --- | --- | --- |
| Company/Workspace 的复杂模型过早，薄组合却被误删 | 初稿引入 RoleSpec、AgentProfile、WorkflowRecipe、两套 policy、Binding 和任意 overrides；第一次收敛又删掉已明确要求的产品能力 | 删除复杂管理模型；P0-B 用两份配置和一个解析函数组合成 Run |
| ProviderDescriptor 过于通用 | 幂等/对账属于具体动作，Memory、Model、Verifier 不共享生命周期；统一布尔值无法表达不同工具的副作用 | 删除通用 descriptor，逐个复用现有接口，能力声明在真实边界补 |
| 已存在 RunSpec / ToolAdapter | [harness types:462](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/types.ts:462)、[ToolAdapter:601](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/types.ts:601) | 不再另造同名 RunSpec 或 ToolProvider |
| CaseRunner 的真实链路未接通 | [executeRun:328](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/test-harness/case-runner.ts:328) 直接调用 simulateRun；仅把 tools.mode 改成 prod 仍不能证明执行 | 在既有 CaseRunner 增加显式执行函数注入，连接同一个本地控制器 |
| ToolRegistry 存在隐式重试和超时残留 | [registry:29](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/tools/src/registry.ts:29) 默认 maxRetries=2；[registry:161](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/tools/src/registry.ts:161) 的 Promise.race 不会取消 handler，也未清除成功后的定时器 | Pilot 实例显式 maxRetries=0；补 timer 清理和晚到结果回归；不承诺强制取消 |
| Registry 完成事件不是业务成功 | [registry:171](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/tools/src/registry.ts:171) 对 resolved ToolResult 无论 success 字段都计完成 | Runtime 读取 ToolResult.success，验收另查实际内容；不以 metrics/事件名决定终验 |
| EventBus 不能原样接入 | [event-bus:92](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/event-bus.ts:92) 覆盖 emit 后，在 115 行又调用 this.emit('claw_event', event)，没有调用父类分发 | 列入 P0 接线前的窄修复与回归；不另建一条通知总线 |
| 当前评分不能充当严格 oracle | [evaluator:80](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/test-harness/evaluator.ts:80) 用状态/字符串加分；[determinePass:310](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/test-harness/evaluator.ts:310) 按分数过门 | 复用报告结构，P0 另加内容/hash/调用数硬断言；旧综合分保留作诊断 |
| VerificationModel 存在，但尚不能视为接好 | [verify:376](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/evolution/src/verification-model.ts:376) 返回 Promise；[orchestrator:1075](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/evolution/src/skill-orchestrator.ts:1075) 未 await；[fallback:583](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/evolution/src/verification-model.ts:583) 可 passed=true 且 requireHumanReview=true | P0 使用确定性 oracle；真实 LLM judge 接入时再修异步调用和回退口径 |
| TrustworthyExecutor 名称易误导 | [execute:71](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/trustworthy-executor.ts:71) 实际执行 understand/findEvidence/makeJudgment，没有真实 ToolRegistry/Sandbox 调用 | 不把它当成通用工具执行器，也不在其“底层替换 E2B” |
| A/A 可能混入旧事件 | [case-runner:119](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/test-harness/case-runner.ts:119) 复用 spec.runId，读取 previousEvents 但未隔离 | 独立实验每次新 runId；恢复才复用同一 runId，不能靠清空共享 EventBus 修复 |
| 模型调用缺少资源边界 | 共享 DeepSeekAdapter 原实现只返回占位错误，没有真实 HTTP、signal、输入限制或调用证据 | 共享实现保持不变；harness 内增加 Pilot 专用官方 Messages 接点，显式限定输入、输出和期限并传递 AbortSignal，见 5.7 与 7.2 |
| 既有测试脚本不能证明兼容 | model-router 的 `test` 脚本引用不存在的 `tests/router.test.js` | 不把该脚本记作通过；P0 noEmit 类型检查覆盖接口，另运行真正 await 的现有 Kimi 单参数 adapter 用例 |

以上为静态代码核查，不代表已运行回归。复用的是已确认的接口和局部逻辑，不能将“文件存在”写成“能力已验收”。

## 3. Company + Workspace：薄配置组合进入 P0

### 3.1 概念与 P0 边界

Workspace 是本文唯一的工作空间概念，Space 不再增加一层。Company 可包含单个 Agent，不要求组织层级、常驻进程或多 Agent。

| 概念 | 最小职责 | P0-B 落点 |
| --- | --- | --- |
| Company | 可复用的工作配置：Agent 指令、技能引用、工作顺序和交付要求 | 本地配置；首版工作顺序固定为读取、生成、验收、交付，不引入流程 DSL |
| Workspace | 具体项目、Context 文件、可用技能和已授权资源范围、运行记录及产物位置 | 两个独立本地测试项目，各一份配置；不是文件系统路径的另一个标签 |
| Run | 本次选定 Company + Workspace + 用户任务，记录执行事实 | 固定解析后的配置、来源内容/hash、模型配置及会话身份；审批、执行、验收与交付关联同一 Run |

P0-A 可直接接收 projectRoot 和固定工具请求；P0-B 必须经过配置组合入口。两者共用控制器，不把 Company/Workspace 做成服务、注册表或 N×M Binding 数据表。projectRoot 和现有 sessionId/userId 不自动提供多租户隔离或认证；P0 的操作者为本机用户，不开放远端审批入口。

### 3.2 最小配置与解析

组合需求已明确，P0-B 必须提供。以下为拟定配置示意，字段校验在实施确认时定稿，不是现有 API：

```yaml
company:
  id: project-review
  instructions: 从项目资料生成检查清单，每项附来源与引用。
  skillRefs: [source-checks]
  requiredSections: [检查项, 来源]
workspace:
  id: project-a
  projectRoot: /local/fixtures/project-a
  contextFiles: [requirements.md]
  skills:
    source-checks: .coco/skills/source-checks/SKILL.md
    handoff-checks: .coco/skills/handoff-checks/SKILL.md
  runRoot: /local/pilot-runs/project-a
```

Company 和 Workspace 分别保存在配置文件，入口显式选择；示意路径不作为默认值。`runRoot/<runId>` 下保存日志与产物，两个测试 Workspace 使用不重叠目录。P0-B 固定一个执行实现，模型与凭证由宿主的显式运行配置注入，不藏在 Company 模板里。

一个解析函数完成：配置校验 → 校验 Company 所选技能均在 Workspace 可用集合内 → 绑定资料引用和已批准的本地技能版本/hash → 组装现有 RunSpec 与局部执行输入。Company 的 skillRefs 按 Workspace.skills 的显式文件映射解析，P0 路径均相对于该项目根目录且不得越界；复用 [SkillStandard.instructions](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/skills/src/skill-standard.ts:30)。配置不得指定任意可执行脚本。资料内容/hash 在受控读取后记录，再保存真正进入模型的内容和来源，不把“列入 contextFiles”当作“已经注入”。

不做任意 overrides、隐式合并或全仓自动扫描。必需字段缺失/null、类型错误、未知字段、未知技能或越界引用均在运行前报错；空 skillRefs 表示不加载技能，固定读取任务的空资料列表则无效。Workspace 的可用技能字典不直接注入模型，只注入 Company 明确选择且任务需要的内容。模板组合仅覆盖既有能力；新增能力仍需接实现与验收。

解析后冻结配置和实际输入；修改 Company 的技能选择或交付栏目影响新 Run，不改写已开始 Run。每个 Run 使用独立会话与实例内的技能注册，防止同名技能或上下文从另一 Workspace 混入。调用复用 [SkillExecutor](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/skills/src/skill-registry.ts:71) 与 [executeCommand](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/skills/src/skill-registry.ts:494)，无需先定义 RoleSpec、WorkflowRecipe、TrustGrant 等整套对象。

### 3.3 权限不能从组合配置中推导出来

Company 是模板，不授予能力；Workspace 中的路径、技能和资源引用也不等于授权。实际授权由宿主和受控工具入口核验，模板只能在已授权范围内选择能力。更换 Company 不得扩大 Workspace 的访问范围。

初稿“全局 ∩ Company ∩ Space ∩ Run”的公式不足以表达主体认证、审批条件、deny 和预算，撤回其可直接实现的含义。P0 只实现固定工具 allowlist、固定本地资源和实际审批检查；完整 policy 组合需独立场景验收。

冻结输入保证可追溯，不冻结过期或已撤销的授权。恢复前仍须核对当前 Workspace、资源和审批有效性；审批不能跨 Workspace 使用。模型只得到受控读取的资料，不获得文件系统或任意网络工具权限。未来 secret、Memory、MCP session 的共享，必须在开放对应能力前补齐隔离验收。

## 4. Provider：使用已有边界

| 能力 | 当前可复用实现 | P0 做法 | 何时扩展 |
| --- | --- | --- | --- |
| 工具执行 | ToolRegistry / ToolCall / ToolResult / ToolExecutionContext | 直接调用 execute，只注册 read_file | 出现远端工具时在已有 ToolAdapter 上做窄接线 |
| Harness adapter | ProdToolAdapter 的 realTools 注入、mock/replay | 本次直接接 Registry；不同时搭第二套工具注册表 | 真实调用方确需 prod/mock/replay 可互换时复用 |
| 模型调用 | ModelAdapter / ModelRouter | A 不依赖模型；B 显式绑定一个真实 ModelAdapter 调用 | 后续确需路由再用 ModelRouter；不新增统一模型接口 |
| Agent 执行 | SkillExecutor / executeCommand | B 注入一个具体的资料检查执行函数，组合受控工具、技能指令和真实模型调用 | 第二个执行实现需要时再提取共有契约；不建设 Agent provider 平台 |
| Memory | MemoryManager / MemoryStorage | 不启动 Memory 服务 | 有跨 Run 知识需求时补保存/检索/注入证据 |
| Sandbox | SandboxLayer | 本次没有任意代码执行，故不接沙箱 | 第一个不受信代码场景出现时定义必要接口 |
| 验收 | Evaluator / EvalResult、VerificationModel | A 用确定性验收；B 增加来源与义务检查，必要时独立人工核验；共用报告字段 | 主观任务需要模型 judge 时修复并复用 VerificationModel |
| 观测 | ClawEvent / EventBus / EventSink、TelemetryAdapter | 持久化事件后投影到 EventBus | OTel 接入现有 TelemetryAdapter，不建新端口体系 |
| 输入/交付 | 本地脚本、现有 Gateway/飞书 sender | 本地显式 start/resume + 稳定结果路径 | 第二个真实入口/交付目标出现时提取公共代码 |

CaseRunner 增加执行函数注入，输入/输出复用 RunSpec 和 RunResult；Company/Workspace 的解析结果作为局部执行输入，不重造公共运行协议。FileRunStore 先是具体类，oracle 先是普通函数，不建立存储 adapter 或 Judge 注册中心。

**模型、工具和 Agent 执行是三个边界。** [ModelAdapter:22](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/types.ts:22) 只有文本请求/响应，没有 Agent 会话、工具事件或恢复协议。SkillRegistry 也只是执行入口：没有注入 executor 时 [executeCommand:523](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/skills/src/skill-registry.ts:523) 会失败；注册技能不等于运行 Agent。

P0-B 补一个有界的单 Agent 工作流：控制器经 Registry 读取已批准资料，具体 SkillExecutor 组装 Company 指令、选定技能与来源上下文，通过一个真实 ModelAdapter 生成结构化结果；控制器保存结果、调用独立验收器并写本地产物。工作顺序固定，不宣称自主规划或通用工具循环。`executeCommand` 当前不会自动拼入 `SkillStandard.instructions`，这部分必须在具体执行函数显式接线。

模型实现需先做真实调用检查。共享 DeepSeekAdapter 保持占位实现；P0-B 由 harness 内的 DeepSeek Messages adapter 按官方 Anthropic-compatible 格式发请求，GPTAdapter 和 ClaudeAdapter 不进入本次 P0。这不代表 DeepSeek 凭证或端点当前可用。B 固定并冻结明确模型契约与实际 HTTP 请求摘要；认证失败、空输出、配置不一致或不可达不能用模拟结果验收，也不隐式切模型。

以后接外部 CLI 时，逐项核实 target/cwd、会话归属、工具事件、取消和恢复。只返回最终文本的实现只能证明整次执行的输入/输出，不能继承 A 的工具级审批与恢复承诺。Agent 产出内容，Coco 宿主负责交付与回执。

外部 OpenViking、E2B、AgentKit 等继续是候选，没有自动进入 P1 的承诺。第二种实现出现时只抽象两者真实共有的行为，幂等、取消和 reconcile 按操作定义，不能用 provider 级别两个布尔值代替。

## 5. P0：两个连续且确定的验收点

### 5.1 P0-A：内核场景

单机用户提交一个明确 ToolCall，读取专用测试项目里的 UTF-8 文件，经过人工审批后产生原始结果及验收记录。

```text
start(spec, toolCall, projectRoot)
 → 校验工具/输入/路径
 → 持久化审批请求 → 进程可退出
resume(runId, approvalId, decision)
 → 校验同一请求、资源与审批 → 持久化决定
 → ToolRegistry.execute(read_file)
 → 持久化 ToolResult
 → 独立 oracle 检查真实内容
 → 固定路径生成结果/评测卡 → 可重复读取
```

这里的“真实”指实际调用现有 readFileHandler 读取文件，不是由模拟器制造 success。A 验收运行控制闭环；通过 A 后继续 B，不能以单工具成功替代 Company + Workspace 产品验收。

### 5.2 请求和复用类型

复用 [RunSpec / RunResult / ToolInvocation / ClawEvent](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/types.ts:437) 与 [ToolCall / ToolResult](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/tools/src/types.ts:27)。仅给 pilot 入口组合必要字段，不建立第二个公共 RunSpec：

```typescript
type PilotRequest = {
  spec: RunSpec;
  toolCall: ToolCall;
  projectRoot: string;
};
```

以上类型已在 harness Pilot 局部入口实现并导出；它们仍不是通用 Provider API。B 由解析函数生成 RunSpec 和具体执行输入，复用同一受控工具路径。调用工具来自明确请求，allowlist 只负责许可，不能把允许列表当作执行计划；RunSpec.expectations 和已知答案只给验收器，不传给工具或模型执行输入。

start 时固定请求、工具参数、规范化项目路径、审批配置和实现版本摘要。运行开始后拒绝以同一个 runId 替换输入；重复同一请求返回已有状态。

RunResult.status 保留现有执行含义。等待审批和中断位置由持久化控制记录表达；pass/fail/unverified 写入评测卡，不把“执行成功”和“验收通过”合成一个状态枚举。CaseRunner 只在获得实际执行结果后运行终验，等待审批不能被包装成已完成测试。

### 5.3 工具与审批

- 复用 readFileDefinition/readFileHandler，只注册这一项。当前 handler 的 normalize/“..”检查不足以保证项目范围，见 [builtins:38](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/tools/src/builtins.ts:38)；入口限定文件 realpath 位于明确 projectRoot，执行前再次核对。P0 不接受运行中被并发修改的输入或符号链接目标。
- Pilot 的 ToolRegistry 显式设置 maxRetries=0，防止一次 Run 隐含多次执行；全局默认暂不修改。超时不代表 handler 已停止，晚到结果不能推进超时 Run。
- 复用 ToolApprovalManager 的规则、状态和 approve/reject 逻辑。现有 read_file 属低风险；仅在 pilot 显式配置精确匹配的高优先级 customRule，使本次只读调用可以验证审批链。
- 补充最小审批序列化/恢复能力，持久化原 approvalId、createdAt、截止时间、请求摘要和决定，不序列化 timer，也不在恢复时重新 checkTool 生成新审批。
- 审批必须绑定 runId、toolCall.id 和请求摘要；重复决定不再次调用工具，过期或输入变化的决定不放行。保留当前 timeoutMs > 0 才启用超时的口径，恢复不能重置到一个新的完整超时窗口。
- 本次审批操作者只取已知本机身份，不把调用参数中的任意 approver 字符串当作远端认证。

read_file 审批规则、pilot 重试配置、路径约束与恢复行为的具体接线，实施前纳入用户要求的两次确认。

### 5.4 持久化只做一份事实记录

P0 增加具体 FileRunStore：每个 Run 一个追加日志，复用 ClawEvent 外形，补充必要的 Run 控制事件。只有控制记录写入并完成必要落盘后，才启动后续业务步骤或确认该状态已保存。超时/取消时的内存阻断与 abort 立即执行，不等待磁盘；但落盘失败不能声称该终态已持久化。

恢复按单调序号折叠日志得到当前状态；先不另写 snapshot。完整记录中的 schema、序号和输入 hash 必须可校验，尾部截断或损坏时保留文件并阻断写入，不能默默跳过。

同一 Run 只允许一个活跃写者，采用本地所有权锁；不引入分布式 lease 或自动过期抢锁。锁的持有者状态不明时不抢占。Pet 的原子文件写和私有目录模式可参考，但不直接照搬其 stale-time 抢锁策略或业务状态机。

跨进程恢复必须验证前一 writer 已退出；所有权记录绑定本机进程身份，不能仅凭 PID 或锁年龄判断。正常释放和确认原持有者退出后的锁回收是恢复用例的一部分，避免遗留锁让“可恢复”停留在文档层面。

业务输出可单独保存为 artifact；日志记录内容/hash/路径。结果和评测卡是已提交事实的投影，丢失时可重建，不成为第二份可编辑状态。

### 5.5 恢复承诺

| 中断位置 | 恢复行为 |
| --- | --- |
| 审批请求已保存 | 恢复同一 approvalId 和原截止时间 |
| 审批决定已保存，工具未开始 | 按已保存决定和当前资源检查继续 |
| tool_call_started 已保存，ToolResult 尚未保存 | 标为结果未知并停止自动执行；P0 不做通用 reconcile |
| ToolResult 已保存，尚未验收 | 用保存的结果继续 oracle，不重跑工具 |
| 验收已保存，结果文件尚未写好 | 重建同一结果文件，不重跑工具 |
| 已完成 | 返回同一结果；stdout 重复显示不视为第二次业务交付 |

“工具开始前写日志”和“工具结束后写结果”之间存在不可消除的崩溃窗口。P0 不承诺 exactly-once：已知完成不重做，未知结果不自动重试。仅支持上述范围的恢复。

等待审批时支持拒绝/取消；执行中的取消只停止后续推进，不能宣称当前 Promise 或任意子进程已被终止。任意代码、外部业务写入、远端通知和无人值守恢复仍在后续范围；B 仅增加显式允许的模型请求。

### 5.6 P0-B：Company + Workspace 最小产品场景

固定交付一个 Company 模板、一个实际调用模型的 Agent 执行函数、两个独立的本地测试 Workspace。任务为“读取项目资料，生成带来源的检查清单”。两个项目放不同资料，并设置同名文件但内容不同的用例，避免只证明换路径还能返回相同文本。

```text
Company 配置 + Workspace 配置 + 用户任务
 → 显式解析并冻结本次配置
 → 沿 A 的受控路径审批、读取配置列出的资料
 → 保存实际 Context 与来源/hash
 → SkillExecutor 使用选定技能和真实模型生成结果
 → 保存模型结果 → 独立验收 → 宿主写本地产物与评测卡
```

首版只做配置明确的有限次读取和一次模型生成，无自动纠错重试、动态子任务或自主选工具。模型不可直接访问文件、shell、MCP 或其它 Workspace。只加载本机明确批准的模板和技能；Context 作为资料输入，不能改变宿主权限或恢复判定。

复用 A 的同一事件日志，加上模型调用前后的最小记录。B 恢复时核对 Workspace、runId、sessionId 与原 Run 保存的配置摘要，使用已冻结的请求和来源快照，不按当前 Company 文件重新组装输入；当前授权仍需核对。每条工具/模型调用与审批均有各自关联 ID。已存工具结果不重读；模型调用已有派发意图而没有正式终结记录时标为结果未知/成本待核对，不自动重发；只有成功的正式终结记录才可继续验收，晚到证据不算正式结果。暂不承诺外部 Agent 会话续接。

允许用户修改模板的已支持技能组合、指令或交付栏目后创建新 Run，Runtime 代码不变。实现新工具或新增步骤语义不属于“只改配置”的承诺。P0-B 的真模型接通、组合生效、隔离和独立验收必须全部通过；缺模型访问条件时仅报告 B 未完成，不降级成纯文本模拟演示。

### 5.7 模型调用资源边界（Pilot 显式配置，已实现）

这组限制放在宿主 Pilot 运行配置中，与解析后的 Company/Workspace 一起冻结到 Run。Company 可配置指令、技能组合、资料和交付要求，不能覆盖资源限制；读取 → 生成 → 验收 → 交付的顺序固定。以下数值是针对两个小型测试项目的候选预算，不是现有默认值或性能结论：

| 配置 | 候选值 | 口径与执行位置 |
| --- | --- | --- |
| maxInputBytes | 65,536 bytes（64 KiB） | 最终 systemPrompt 与 prompt 的 UTF-8 字节总和，包含任务、指令、所选技能、实际资料、来源标记及组装分隔符；发请求前检查 |
| maxOutputTokens | 2,048 tokens | 显式写入 ModelRequest.maxTokens，再由所选 adapter 映射到请求体 max_tokens；单位为该模型的输出 token |
| modelTimeoutMs | 60,000 ms（60 秒） | 允许整数范围为 1–2,147,483,647 ms；从控制器准备派发起计时，至完整响应体读取、解析并返回控制器；不把拿到响应头当完成，不包含此前的人工审批等待 |

三项都必须显式配置为正的安全整数；modelTimeoutMs 另须不大于 2,147,483,647 ms。缺参、null、空串、false、0、负数、小数、数字字符串和非有限数均拒绝，不回填上述候选值，也不以 0 表示无限制。Node 的 setTimeout 对超出该范围的 delay 会改用 1 ms，且不保证回调精确触发，故“安全整数”仍不足以验证期限。[Node timers 文档](https://nodejs.org/api/timers.html#settimeoutcallback-delay-args)

Pilot model/baseUrl 也必须明确；所选端点的上下文窗口与输出额度需在接线时核实。字节上限不是 token 上限，`adapter.maxTokens` 这个成员本身也未在当前 invoke 中执行约束，不能拿它证明请求可用。

拟实现的口径自检：

```text
inputBytes = Buffer.byteLength(systemPrompt ?? '', 'utf8')
           + Buffer.byteLength(prompt, 'utf8')
inputBytes <= maxInputBytes
request.maxTokens = maxOutputTokens = HTTP body.max_tokens
Number.isSafeInteger(modelTimeoutMs)
1 <= modelTimeoutMs <= 2_147_483_647
deadlineAtMs = startedAtMs + modelTimeoutMs
elapsedMs = monotonicNowMs - monotonicStartMs
remainingMs = modelTimeoutMs - elapsedMs
remainingMs > 0 时：timerDelayMs = Math.ceil(remainingMs)
1 <= timerDelayMs <= 2_147_483_647
```

以上输入计算覆盖真正送入模型的文本，不含 HTTP JSON 外壳或未发送的日志字段。Pilot 三项限制必须显式、非 null 且合法；具体 Messages 实现只接受 `request.maxTokens=2048` 和 `temperature=0`，不从共享 adapter 默认值兜底。记录实际 inputBytes、限制值、ModelRequest 与 HTTP body 摘要、起止时间及 usage；usage 缺失不填 0。

- **输入计量绑定同一份最终请求。** 先完成技能、任务、资料及来源标记组装，再计算最终两个 prompt 字段的 UTF-8 字节与 hash，冻结该请求并原样交给首个 adapter。检查后不能追加文字、重读资料或重新生成 prompt；只能附加不进入请求体的 signal。否则会出现“检查的是小输入、实际发送的是大输入”。超限不截断、不压缩、不删来源；缩小输入需创建新 Run。
- **文件预检与模型输入计量分开。** Pilot 只接收根目录内固定的普通 UTF-8 测试文件，拒绝目录、FIFO、设备等；每个配置/技能/资料文件的原始大小也不得超过 maxInputBytes，再沿受控路径读取并核对。这是额外的保守加载限制，不能用原始文件大小之和代替最终文本计量；即使只选一小段技能指令，过大的原文件仍拒绝。现有 readFileHandler 是全量读取，stat 不是防并发增长的硬内存边界；P0 仍以固定不并发修改的 fixture 为前提，不宣称已支持不受信文件的有界读取。最终检查计入模板和分隔符，并拒绝输入变更。
- **输出上限不替代验收。** 请求显式带 max_tokens；若响应报告的输出 usage 超出请求上限，记录契约异常并阻断交付。到达上限本身不证明完整或残缺，仍按格式、来源和义务验收；残缺结果不自动续写或再调用模型。
- **超时信号必须到达 HTTP 调用。** 在现有 ModelAdapter.invoke 增加可选第二参数 `options?: { signal?: AbortSignal }`，harness 内的 Pilot DeepSeek Messages adapter 将有效 signal 传给 fetch。共享 DeepSeekAdapter 与其它 adapter 不变，单参数调用继续兼容；不把 Pilot 校验移到通用 adapter，不新增 invoke 默认 timer。后续换 adapter 必须实测信号传播，不能凭相同类型声称支持取消。
- **控制器拥有一个调用期限。** 在保存派发意图前同时取墙钟 startedAtMs 和进程内 monotonicStartMs。先持久化现有 model_call_started 事件，记录 modelCallId、输入摘要、startedAtMs/deadlineAtMs 和限制；它表示“准备调用”，不证明网络已发出。落盘后按同一个单调起点计算剩余时间，未过期才调用；不能再启动一个完整 60 秒 timer。剩余量小于等于 0 就不 fetch；大于 0 用向上取整的剩余毫秒设 timer，回调仍重核对耗时，未到期限则按剩余量重设。墙钟期限用于审计，不用于重启后重建可调用窗口。
- **先同步裁决，再异步落盘。** 每个 modelCallId 只有一个进程内 active 状态。响应、错误、超时、取消都进入同一裁决函数，在第一次 await 前检查并关闭 active；已关闭不再改判。active 时若实际耗时已达期限，优先判 timeout；否则按收到的响应/错误/取消裁决。裁决后清理 timer/监听器并把唯一终结记录排入串行写队列，再等待提交；timeout/cancel 立即 abort。成功响应仅在正式终结记录落盘后推进；HTTP 错误、返回的 error 和抛错也必须保存失败终结，不能只保存成功。adapter 将 abort 转成 error 值时仍保留控制器已选的 timeout/cancel，不能降格成普通错误。
- **响应接受与持久化分开计时。** 完整响应在期限内被接受后，本次模型期限结束；后续 fsync 慢于原 deadline 不补判模型超时。落盘失败/崩溃则不能推进，恢复只能读持久事实，不能重建内存中的成功。响应已接受后若又取消 Run，保存单独的 run_cancelled 并在下一步前阻断；不改写已结束调用的结果，也不继续验收/交付。期限只约束模型等待，不承诺操作系统阻塞时精确按秒返回。
- **晚到回调不能突破写者边界。** 超时后不在 finally 等待仍未结束的模型 Promise；保留成功/拒绝观察器以消费晚到结果。只有当前 Run 写者仍拥有锁且存储未关闭时，才能在同一追加队列记证据；不得由回调重开文件、重抢锁或跨进程写入。锁已释放时丢弃晚到载荷，继续保留已提交的未知结果/成本记录；晚到证据是尽力采集，不是最终状态的必要条件。

正式结果与观察证据使用不同记录语义，复用 [ClawEventType:405](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/types.ts:405) 的 model_call_started/finished/failed；下表新增的晚到记录由 FileRunStore 的局部联合类型容纳，不冒充现有 ClawEventType，也不投影为调用完成事件：

| 记录/恢复事实 | 唯一解释与允许动作 |
| --- | --- |
| model_call_started，无正式 finished/failed | 派发意图可能尚未发出，也可能服务端已执行；标记 blocked + MODEL_RESULT_UNKNOWN、unverified，费用待核对；即使当前墙钟越过 deadline，也不补造“已观察超时”，不重发 |
| model_call_finished（正式成功终结） | 必须绑定原 modelCallId、输入 hash、完整响应/hash 和期限内的接受耗时；持久化后才可继续验收，且不得已有 run_cancelled 阻断 |
| model_call_failed（正式失败终结） | payload 记录 outcome=error/timeout/cancelled；映射 RunResult 为 failed/timeout/blocked，均不进成功交付。timeout/cancel 的远端结果与费用仍未知；普通 error 也不能推定零费用 |
| model_call_late_observed（拟定的本地证据记录） | 绑定同一 modelCallId，仅补 usage/错误等证据；既不能当 finished，也不能改变先前 timeout/cancel 或单独解除 unknown |
| 同一 modelCallId 出现冲突的正式终结、引用/hash 不匹配或日志损坏 | 视为日志不一致并阻断，不能采用“最后一条覆盖”或自行选成功记录 |

同一调用最多一个正式终结，所有记录经同一串行追加队列提交。超时记录落盘失败时停止并保留现场；重启只有 started 仍按 unknown 处理，不借缺失记录重发。只有能够证明未调用且该决定已提交时才记模型调用数 0/无本次模型费用；单独的 started 或 abort 不能作为该证明。

P0-B 直接调用一个显式 Pilot DeepSeek Messages adapter，不接 `routeWithFallback`、FallbackChain 或周期健康检查，也不在每次 Run 前隐式发模型 ping。[router.ts:67](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/router.ts:67) 与 [fallback.ts:39](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/fallback.ts:39) 的遍历路径按原样保留。Run 冻结 endpoint、model、thinking、stream、tools、temperature、三项资源限制、oracle/rubric 和 HTTP 请求摘要；不做 Provider 自动检测、地域/端点切换或认证回退。环境变量缺失时采用冻结值，相同值可接受，不同或空值在调用前拒绝。

## 6. 最小正确交付评测卡

P0 复用 RunResult、EvalResult 和真实事件，增加一份简单 JSON 记录即可，不独立建设评测服务。每次记录：

| 字段组 | 内容 |
| --- | --- |
| 请求身份 | caseId、runId、toolCall.id、项目路径、输入摘要、实现/配置摘要；B 另记 Company/Workspace 标识、sessionId、实际技能与 Context 摘要 |
| 授权 | approvalId、批准/拒绝、操作者、截止时间、与请求匹配结果 |
| 执行 | ToolResult.success、真实输入/输出或受控 artifact 引用、内容 hash、调用次数与耗时；B 另记真实模型请求/响应、实际配置、inputBytes、三项限制、原期限、超时/abort/晚到结果记录 |
| 验收 | oracle 版本、逐项断言、pass/fail/unverified、证据引用 |
| 恢复 | 本次从哪个事件续跑、是否存在未知结果、是否重执行 |
| 交付 | 本地结果路径/hash；区别于 CLI 是否打印成功 |
| 成本 | 全部尝试累计耗时和调用数；A 模型 token 为 0，B 按实际 usage 记录；缺失 usage、未知请求费用和未测人工成本不得填 0 |

A 的确定性 oracle 独立读取冻结 fixture 的预期字节或预先固定 hash，并核对工具产物、审批与调用次数。B 使用独立准备的项目义务清单，核对预期检查项覆盖、必需栏目、引用路径/行号、引用原文与来源 hash，以及没有另一 Workspace 的内容。证据必须对应实际模型输入，不能只检查“有一个引用”。

来源匹配仍不代表检查建议正确；B 中无法用预设断言证明的语义，由独立人工按冻结的 rubric 核对后记录 verdict，不能让 executor 自己生成预期答案或自报通过。至少注入一次伪造引用和一次遗漏义务，确认验收器会拒绝。新增模板的必需栏目既进入生成要求，也进入独立验收，不能只改 prompt；模板不能覆盖用户任务已固定的来源和验收义务。

三条判定：工具/模型执行成功仅代表返回了结果；oracle 明确不匹配为 fail；oracle 异常、证据缺失、结果未知或必要语义核验未完成为 unverified。只有执行成功且独立验收全部通过，才记录 pass。现有五维分数作为辅助信息，不覆盖这些判定。

A/A 在 A 先做相同 fixture 和配置的两次独立 Run，使用不同 runId 和独立证据目录；比较内容、事件次序和 verdict（忽略 ID、时间等预期差异）。B 不要求模型输出逐字相同，而按同一冻结义务验收。Baseline/Context/Plan/Context+Plan 的统计实验不作为 P0 新前置条件。

后续完整成本指标按不同单位分别计算：

```text
某单位的正确交付成本 = 全部尝试在该单位的总成本 / 独立终验通过的交付数
```

token、货币、人工时间分别报告；墙钟记录端到端与累计执行时间，避免并行耗时重复计量。零通过报告 N/A；缺失项不按 0 填充。

## 7. 实施边界与任务顺序

P0-A、P0-B 为连续验收点，均列入确定交付范围。A 通过后按已确认的 B 范围继续；总体 P0 必须等 B 通过。评测卡、Runtime 和配置组合共用同一实现，不分成三套平台。

| 顺序 | 改动位置（均为拟定） | 最小交付 |
| --- | --- | --- |
| 1 | 现有 harness types、CaseRunner、EventBus、focused test 配置 | 复用现有类型；执行函数注入；修复事件分发入口；确定可运行的聚焦测试命令 |
| 2 | harness 内新增 runtime/run-controller.ts、runtime/file-run-store.ts；现有 tool-approval.ts | 单工具控制器、事件文件、原审批持久化/恢复 |
| 3 | 现有 ToolRegistry 和 builtins 调用入口 | 精确注册 read_file；pilot 显式参数；必要 timer 清理；返回结果检查 |
| 4 | 既有 test-harness 内补 oracle 与本地入口 | 固定 fixture 硬断言、评测卡、本地 start/resume、两进程恢复与 A/A |
| 5 | 本地 Company/Workspace 配置、harness 内一个解析函数 | 一个 Company、两个 Workspace；显式技能选择、资料来源和运行目录绑定 |
| 6 | 现有 SkillStandard 解析/ModelAdapter 接点及具体执行函数 | 固定资料检查流程；真实模型接通，结果持久化，复用受控工具执行 |
| 7 | 同一 test-harness 的产品验收用例 | 跨 Workspace 运行、模板变更生效、隔离、引用与义务验收、真实产物 |

1–4 形成 A；5–7 形成 B。新增文件数量服从这两条路径的实际需要，不以“只新增两个文件”限制已确认产品能力。

只补使这条路径可运行的构建/类型问题。仓库有根 Vitest 配置，但 harness package 尚无 test script 或独立 tsconfig；这些不等于现成测试命令已验证，实施时需先确定窄入口。不得借此顺带重构全仓 TS/JS 或部署结构。

P0 不新增 package、微服务、数据库、配置中心、provider registry 或 Company 管理后台。现有生产入口继续使用原路径，Pilot 使用显式本地入口；无需为设计阶段先引入全局环境开关。

### 7.1 具体接线与当前调用方

下表记录设计时核对的基线和拟定接线；实际实施结果及差异以 §1.1 和开发方案 §10 为准。设计时在仓库 TS/JS 源码中核对到的模型调用方为 ModelRouter 的 route/routeWithFallback、createFallbackChain，未找到现成的 Company/Workspace → SkillExecutor → ModelAdapter 产品入口。

| 接线位置 | 当前事实 | 拟定改法与影响面 |
| --- | --- | --- |
| 本地 Pilot 入口及配置解析函数 | 设计时 §3 的配置尚无运行入口 | 已实现 Company/Workspace 校验和冻结；仅显式 run/status/resume/review 走新路径 |
| [CaseRunner.executeRun:302](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/harness/src/test-harness/case-runner.ts:302) | 仍调用 simulateRun | 增加显式执行函数注入，A/B 接同一控制器；旧入口不自动改成真实执行，Pilot 缺注入则报错，不能退回模拟 |
| [ToolRegistry:161](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/tools/src/registry.ts:161)、[readFileHandler:33](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/tools/src/builtins.ts:33) | 工具可重试；文件全量读取，无输入字节预算 | Pilot 只注册 read_file，显式 maxRetries=0；入口核对路径、普通文件类型、单文件原始大小和审批，读取后复核；固定 fixture 前提不变，全局重试和编码默认不改 |
| [parseSkillMarkdown](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/skills/src/skill-standard.ts) 及具体 executor | SkillRegistry 未形成可跨包直接消费的 workspace package | P0 通过显式 path/hash 解析 SkillStandard 指令；全部组装后检查 inputBytes 并冻结请求。Registry 包化和热加载后置 |
| [ModelAdapter](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/types.ts)、共享 [DeepSeekAdapter](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/adapters/deepseek.ts)、Pilot Messages adapter | 共享 DeepSeek 只有占位返回 | 接口仅增加可选 options.signal；共享 DeepSeek 默认地址、模型、占位 invoke 和不联网 healthCheck 保持基线。harness 内具体实现固定官方 Messages 契约并把 signal 附到 fetch，不向其它 adapter 自动推广支持声明 |
| RunController/FileRunStore（待新增，沿用 A） | 尚无持久化调用期限 | 用一个单调起点管理期限，异步落盘前同步裁决唯一终结；正式 finished/failed 与晚到观察分离，串行追加并校验写者身份。恢复只折叠持久记录，error 值与抛错都保存，不靠错误字符串识别超时 |
| [ModelRouter.route:56](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/router.ts:56)、[routeWithFallback:77](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/router.ts:77)、[createFallbackChain:49](/Users/bytedance/Desktop/WorkPlace/MagiOne/source-research/coco-claw/packages/model-router/src/fallback.ts:49) | 均以 invoke(request) 单参数调用 | 保持调用及默认配置；Pilot 绕过这些路由，直接注入一个已验证实现。其它 adapter 不因签名兼容就获得 Pilot 准入 |
| test-harness 验收器/宿主产物输出 | 综合分不足以证明交付；旧 router.test.ts 的 helper 未 await | 使用同一 RunResult 与独立义务核验；聚焦用例必须等待所有断言/落盘完成。超限、超时、未知响应无业务产物发布；诊断日志/评测卡保留 |

contract v5 已按本表完成本地实现；完整 diff、精确测试收集清单和失败证据仍须在真实调用前后继续复核，不能以设计表代替代码审查。

### 7.2 行为对照（Pilot 新路径已实现；真实模型仍待批准）

| 输入/事件 | 当前代码或上一版设计 | Pilot 拟定行为；旧调用方保持项 |
| --- | --- | --- |
| 三项限制缺参/null | 共享 adapter 不承担 Pilot 资源边界 | Pilot 控制器构造时拒绝，不使用候选值或共享默认值兜底；共享 adapter 行为不改 |
| 限制为 `false`、空串、0、负数、小数、字符串或非有限数 | 当前 invoke 无运行时范围校验，maxTokens 的非 null 值直接写入请求体 | Pilot 严格拒绝，不做 truthy 判断或类型转换；0 不代表关闭限制；不扩大修改旧调用的校验行为 |
| 三项为显式有效整数 | 上一版只要求安全整数，未覆盖 timer 范围 | modelTimeoutMs 还须 <=2147483647；超出拒绝。冻结候选 65536 bytes / 2048 tokens / 60000 ms 或另行批准值，不从模板覆盖 |
| modelTimeoutMs 为 1 / 2147483647 / 2147483648 | Node 原生 timer 对超过 2147483647 的 delay 改用 1 ms | 前两个通过配置范围校验，仍按实际剩余预算决定派发；2147483648 即使是安全整数也在创建 timer 和 fetch 前拒绝，不截断、取模或钳制成合法值 |
| 最终输入等于上限 / 多 1 byte | 当前 invoke 都可发送 | 源文件预检也合法时，等于上限可调用；多 1 byte 在调用前拒绝、模型调用数 0；中文按 UTF-8 字节而非 string.length |
| 原始单文件超限 / 非普通文件 / 检查后追加输入 | 当前全量 readFile 无这些约束 | 前两者预检拒绝；输入检查后必须冻结并发送同一文本。单文件预检与最终文本计量分别记录，不混用口径或声称硬内存隔离 |
| systemPrompt、技能或来源标记将总量推过上限 | 上一版未定义汇总口径 | 按最终两个 prompt 字段合计，不能仅限制 Context 文件或用户任务；不自动删减输入 |
| 输出 token 上限 | 共享 DeepSeekAdapter 不发真实请求 | Pilot 总是显式传 maxOutputTokens=2048；具体实现拒绝缺参/null/其它值。超限 usage 为契约异常，残缺输出验收不通过、不自动续写；共享实现不改 |
| signal 缺省 / 调用前已取消 | 当前无该参数；5 秒 timer 仅用于 healthCheck | 旧 invoke 无新增期限；Pilot 必须传入有效 signal，派发前取消则不 fetch；取消本身不映射为“超时” |
| 正常返回 / HTTP 错误 / Promise 拒绝 | adapter 将多种错误转为 ModelResponse.error；上一版只强调保存成功 | 同一裁决入口记录正式 finished 或 failed；只有期限内被接受且成功提交的完整响应可进验收；失败也保存，无重发/切换 |
| 无响应 / 响应头已到但 body 未结束 | invoke 无显式应用期限 | 同一个 60 秒候选期限覆盖整个 invoke；到期 abort、停止等待及后续推进，status=timeout、unverified，结果未知且成本待核对 |
| 响应与期限竞争 / 响应已接受但 fsync 尚未完成 | 上一版未说明内存裁决与落盘边界 | 第一次 await 前关闭 active；active 时 elapsed>=期限判 timeout。期限内已接受的响应不因后续慢 fsync 改为 timeout；提交前不推进，失败不补造成功 |
| 超时后成功/失败响应，或旧写者收到回调 | 上一版要求保留晚到证据，但未定义写者生命周期 | 仅当前写者且存储仍打开时串行追加 late_observed；退出后不重开/抢锁。证据不改变正式终结，也不允许恢复进入验收 |
| 运行中取消 / 成功响应接受后取消 Run | 旧模型路径无取消信号 | active 且未到期时判取消，映射 blocked；已到期则 timeout。已接受响应保留调用结果，但另记 run_cancelled 阻断后续步骤；不新增 RunResult 状态枚举 |
| 调用意图已落盘，尚未 fetch 就崩溃 / 已发请求后崩溃 | 上一版把 started 当实际调用开始 | 只凭 started 无法区分，统一 unknown、blocked、不重发；未实际发出证明必须另有已提交决定，不能把未知费用记 0 |
| 正式成功/正式失败已落盘 / 仅有晚到观察 | 上一版“响应已落盘则直接验收”过宽 | 仅正式成功且 Run 未取消可继续验收；正式失败保留失败；晚到观察不构成成功。使用原配置和请求快照，不读取新版模板重建输入 |
| 改 Company 或切换 Workspace / 显式关闭某功能 | 已规定新 Run 生效、现有输入冻结 | 同规则覆盖三项资源配置；没有“关闭预算”开关。Company 不授予资源，Runtime 不动态改变执行顺序 |
| 地域、端点、模型或认证失败 | 共享 adapter 有原默认配置，路由另有遍历路径 | Pilot 固定端点、模型和宿主凭证；缺省环境覆盖使用冻结值，显式相同值接受，空值或不同值拒绝。不做地域推断、自动切换或认证回退；共享默认/路由保持原样 |

### P0-A 验收用例

| 用例 | 通过标准 |
| --- | --- |
| 正常批准 | 真实读文件一次；结果与 fixture 一致；卡与产物可读取 |
| 拒绝/等待期取消 | 工具执行次数为 0；决定持久化 |
| 等待审批后退出并重启 | 同一审批、同一期限；批准后继续 |
| 重复 resume / 错误审批 ID / 变更参数 | 不二次执行，不串到另一个 Run |
| tool_call_started 后中断且无结果 | 恢复结果未知，不自动重跑 |
| ToolResult 后中断 | 继续验收和产物投影；调用数不增加 |
| 工具 success=false 或结果内容错误 | 不通过，不被“完成”事件或旧评分掩盖 |
| oracle 抛错 / 必要证据缺失 | unverified，不能报告业务成功 |
| 工具超时或晚到返回 | 无隐式重试、无后续推进；必要 timer 已清理 |
| 同一 Run 并发写 / 日志损坏 | 明确拒绝并保留现场 |
| A/A 两次独立执行 | 不混入上次事件或审批；产物/verdict 一致 |

使用真实临时文件和真实 readFileHandler 作为主验收；mock 只用于精确故障注入，不拿 mock 成功声称真实闭环通过。Stage A 当前 7 个冻结测试文件共 115 个用例通过，Owner 已接受。

### P0-B 验收用例

| 用例 | 通过标准 |
| --- | --- |
| 同一 Company 依次选择 Workspace A/B | 模板不改，真实读取各自资料；两份有来源的产物分别通过独立验收 |
| 修改 Company 的已支持技能选择或交付栏目 | 新 Run 的实际模型输入和结果按配置变化，Runtime 不改；旧 Run 保持原输入 |
| 同名资料、同名技能、切换项目后恢复 | Context、技能内容、session、审批、日志与产物不串用；检查实际输入和目录归属，不仅看最终文本 |
| 越界资料/技能引用、另一 Workspace 的审批 | 在对应读取、注入或执行前拒绝；Company 不能扩大访问范围 |
| 模型错误/空输出/不可达/响应未知 | 不隐式换模型、不自动重发、不报告 pass；已产生费用和未知费用保留记录 |
| JSON 结构正确性与 Markdown 围栏 | 提示词明确只返回单个原始 JSON 对象；`sections` 为 required section 到非空字符串的映射，`obligations` 为严格的 `{id, addressed, evidence}` 数组；缺失、`null`、空值、额外字段或围栏输出仍由解析器拒绝，不做默认填充或修复 |
| 伪造引用、遗漏义务、执行器自报成功 | 独立验收不通过；必要的人工语义核验未完成时为 unverified |
| 正式成功结果保存后退出再恢复 | 不再次调用模型；核对未取消后继续验收和交付，使用原配置快照，产物绑定原 Workspace |
| 限制缺参/非法值，输入恰好上限及多 1 byte（含中文与 systemPrompt） | 非法或超限时模型调用数为 0；合法边界实际请求携带约定 max_tokens；不截断、不兜默认值 |
| 无响应、响应体停滞、截止点竞争、晚到成功/失败、运行中取消 | fetch 实际收到 signal；超时/取消后无推进、重发或切换，记录原因和未知成本；timer/监听器清理，晚到 Promise 被观察 |
| 旧单参数 invoke 与显式值 | 未注入 signal 的调用保留旧行为；maxTokens 的缺参/null、显式值与 temperature=0 不被本次接线改写 |
| modelTimeoutMs 为 1 / 2147483647（合法上下界） | 配置校验通过并保存原值；用受控时钟验证剩余时间大于 0 时 timer 参数为其向上取整值且不越界；最大值不得溢出为 1 ms，预算已耗尽则不 fetch |
| modelTimeoutMs 为 0 / 2147483648 / Number.MAX_SAFE_INTEGER（非法边界） | 配置校验拒绝，timer 创建数和模型 fetch 次数均为 0；不得依赖 Node 的自动转换或修正非法输入 |
| 剩余预算已用完、墙钟跳变 | 落盘消耗预算后不重置计时；派发前已过期不 fetch；同进程使用单调耗时，恢复不重建新期限 |
| 期限内响应接受，deadline 后才完成 fsync / 提交中崩溃 | 前者只有一个正式成功，持久化后才可推进；后者恢复 unknown，不能把内存成功补入日志 |
| timeout 后 late_observed 落盘并重启 / 写者释放后回调 | 前者保持 timeout、不验收；后者不重开日志、不争抢新写者，仅消费 Promise；未知成本记录仍在 |
| 已收到 error 后重启 / 两条冲突正式终结 | 已提交错误保留失败，不变回可执行；冲突日志阻断，不能按最后一条或成功优先恢复 |
| 检查后尝试追加 prompt、修改模板后恢复、原始文件超限或为 FIFO | 未检查的内容不能发出；恢复用旧快照；加载前拒绝超限/非普通文件；最终字节计量与原始文件预检各自可核对 |

定时器上下界、截止点竞争和慢落盘用例使用受控单调时钟、定时器及可注入 HTTP/存储响应；最大期限用例只验证调度参数和状态推进，不实际等待该期限。故障注入不能替代两个 Workspace 的真实模型交付验收。

这些要求已进入 contract v5 实现和冻结测试：Stage B 的 5 个精确文件共 61 个用例通过，覆盖固定 DeepSeek Messages 请求、缺 Key 零调用、三项限制缺参/null 拒绝、started 落盘耗尽预算零 fetch、合法最大 timer 与剩余时间向上取整、响应/错误/取消截止点竞态、晚到响应、请求快照校验、四个恢复中断点、Company requiredSections 与精确人工 rubric 集合。现有 Kimi 单参数 adapter 用例另有 11 个通过，共享 DeepSeekAdapter 与基线无 diff。该证据仍不能代替两个 Workspace 的真实模型交付验收。

固定交付物为 Company 配置、两个测试 Workspace 配置与资料、执行入口、两组真实 Run 的结果/评测卡，以及上述失败用例证据。无需管理后台、远端交付或可视化编辑器。

## 8. 后续扩展按触发条件排期

| 能力 | 开始条件 | 第一件事 |
| --- | --- | --- |
| Company/Workspace 管理能力 | P0-B 之后确有多人共享、编辑或发现需求 | 在已验收配置上增加必要管理入口；不重做运行协议 |
| 第二个 Agent 执行实现/外部 CLI | 首个真实执行实现已验收且出现替换需求 | 按真实会话、工具事件、取消与恢复能力接线，避免虚报能力 |
| LLM judge | 出现确定性断言不能覆盖的主观义务 | 修 await 和错误口径；实注入 LLMClient，验证已知好/坏样本 |
| Memory | 有明确跨 Run 检索需求 | 复用 MemoryManager；分别记录保存、检索和最终注入来源/版本/hash |
| 外部 Memory/Sandbox | 本地实现无法满足已确认需求 | 单一候选适配 + 契约检查；厂商能力重新核验 |
| Skill 分发/克隆分支 | P0-B 的本地技能版本/hash 固定之后出现分发需求 | 复用 SkillRegistry，补分发与升级验收；不把运行中冻结推迟到这里 |
| OTel/远端交付 | 出现真实运维或第二交付通道 | 接既有 TelemetryAdapter/飞书 sender，验证身份与交付回执 |
| 多 Agent/Graph | 单 Agent 不能满足依赖或独立信息需求 | 先证明授权、预算、交接、取消和恢复可靠，再做固定总预算收益对照 |

初稿“采用条件至少满足一项”撤回：可并行只能说明值得试验，不能替代身份传播、交接和预算等必备条件。P0 无 child Run。

Coze 生命周期消息保留为外部风险线索；只有确认该部署存在受影响的运行依赖时，才开启官方公告核验和迁移任务。已有兼容格式/市场链接不足以证明运行依赖，此事不再成为 P0 闭环的前置阻塞。

## 9. 设计原则与实施确认

继续保留：引用不授予权限；计划不宣告事实；记忆命中不证明实际注入；恢复不证明外部动作只发生一次；工具完成不等于独立终验通过。模板、provider 或模型升级不得默默改变已开始 Run 的输入，也不得使当前撤销的授权继续有效。

2026-11-28 按用户要求完成整体检查并定稿，A/B 与 Company + Workspace 的设计范围不再重复确认。既有 Pilot 行为和 contract v5 的前后对照均已完成两次确认；用户已明确批准四项修复并把迭代上限扩到 26。全局模型路由、共享 DeepSeekAdapter 默认、Judge fallback、Memory 默认配置等不属于 P0 修改项；两次真实 DeepSeek 调用仍是独立外部 gate。

定稿复审已将输入快照/文件预检、调用裁决/落盘、晚到证据/写者退出、正式终结/重启恢复以及可选参数/旧调用方逐一对齐，并补齐 timer 上下界、上限加 1、超大安全整数及异步测试证据要求。模型期限范围与 Node 官方 timer 约束一致，资源表、口径自检、行为矩阵和验收用例使用同一边界。固定预算为 64 KiB / 2048 tokens / 60 秒；P0 noEmit 类型检查、A 115 个、B 61 个和 Kimi 11 个用例已通过。仓库包级 build 仍受 P0 外既有 evolution/UI 语法错误阻断，旧 model-router test 脚本路径缺失；均未冒充通过，也未扩架构修复。该失败 build 产生的 578 个未跟踪产物和 10 个 tracked JS 已按精确 manifest 可恢复处理，清理后再次门禁通过。

实施按 engineering-loop 保留阶段 receipt、失败证据与 owner 验收；当前契约迭代上限为 26。P0 回退为停止使用新本地入口并保留所有运行记录；不删除用户现场。是否完成仍由完整 diff、两次真实调用、独立人工验收与交付卡决定。

## 10. 参考与证据边界

- 本文代码链接来自 2026-11-28 本地 review；§1.1 和开发方案 §10 记录已验证实现，真实模型交付仍保持待验收状态。
- [Pet FileOncallControlPlaneStore](/Users/bytedance/Desktop/WorkPlace/openclaw-desktop-pet/packages/agent-runtime/src/oncaller-store.ts:76)：借鉴私有目录、原子写和单写者模式；不直接搬业务模型或 stale-lock 策略。
- [近三个月 Agent 简报总结](</Users/bytedance/Magi/magibook_monorepo/.local.agent/MB-000388/agent-research/reports/近三个月 Agent 简报总结.md>)：保存/检索/实际输入分离、恢复/交接/完成分验、评测器自检、正确交付成本。
- 本次不做外部平台选型；初稿所列产品日期、版本与厂商能力均不作为实现依据。

MagiBook 与 AeolusAbot 的借鉴明确落到本次范围：

| 来源与代码证据 | 已核实的行为 | Coco 落点与边界 |
| --- | --- | --- |
| MagiBook [skills/loader:203](/Users/bytedance/Magi/magibook_monorepo/be/magibook/intelligence/magi_team_v2/skills/loader.py:203)、[runtime/turn:262](/Users/bytedance/Magi/magibook_monorepo/be/magibook/intelligence/magi_team_v2/runtime/turn.py:262) | 按 origin 与 workspace 加载技能，运行时组装索引；DB 不可用时保留 bundled 技能 | B 按 Workspace 选择可用技能，并记录实际注入内容；不复制其 fail-open 或 DB 依赖 |
| MagiBook [book_context:29](/Users/bytedance/Magi/magibook_monorepo/be/magibook/intelligence/magi_team_v2/context/book_context.py:29) | 按当前 Book 和全量/变更模式组装资料消息 | B 使用显式 Context 文件和来源快照；不能据此称版本化业务 Context 方案已全部接线 |
| MagiBook [persist_pending:231](/Users/bytedance/Magi/magibook_monorepo/be/magibook/intelligence/magi_team_v2/runtime/persistence.py:231)、[turn:1342](/Users/bytedance/Magi/magibook_monorepo/be/magibook/intelligence/magi_team_v2/runtime/turn.py:1342) | 记录工具/interaction 关联，持久化成功后才发 pending 交互 | A/B 共用审批先落盘、精确关联的时序；不搬 BookDoc/Redis |
| AeolusAbot [delegate:86](/Users/bytedance/.codex/artifacts/aeolusabot-space-20261105/source/.agents/skills/model-routing/scripts/delegate.mjs:86) | 桥接请求显式传 target/cwd/model 配置；TRAE 路径检查 sessionMode | B 明确区分工作配置与执行实现；以后接 CLI 再验证会话与工具控制，不复制关键词路由、fallback 或安装补丁 |
| AeolusAbot [lark-delivery:103](/Users/bytedance/.codex/artifacts/aeolusabot-space-20261105/source/apps/oncaller-adapter/src/lark-delivery.ts:103) | 宿主检查话题绑定，发送后验证 message_id 回执 | B 先由宿主交付本地产物；未来接飞书沿用这一职责边界，不能由 Agent 文本声称发送成功 |
| AeolusAbot [knowledge-governance:151](/Users/bytedance/.codex/artifacts/aeolusabot-space-20261105/source/packages/agent-runtime/src/knowledge-governance.ts:151)、[review:271](/Users/bytedance/.codex/artifacts/aeolusabot-space-20261105/source/packages/agent-runtime/src/knowledge-governance.ts:271) | 知识按 Space 限定来源，审核后使用，并核对来源版本/hash/时效 | B 仅用显式 Context 与版本/hash；持久知识审核、撤销与失效机制后续有知识复用需求再接 |

AeolusAbot 引用为本地归档源码，不能代表当前部署状态。上述只借鉴已核实的职责与数据流，不把原项目的默认值、鉴权或回退行为移植到 Coco。
