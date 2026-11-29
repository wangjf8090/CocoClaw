# CocoClaw P0 开发方案

> 日期：2026-11-28
> 状态：Stage A 已由 Owner 接受；Stage B 代码、fake-adapter 产品闭环和全部本地门禁已通过。2026-11-29 Owner 授权复核后先提交并推送本地实现；真实模型双 Workspace 调用与人工产品验收仍待完成，不因代码推送视为通过
> 设计基线：[COCOCLAW_UPDATE_DESIGN_V2_2026-11-27.md](./COCOCLAW_UPDATE_DESIGN_V2_2026-11-27.md)
> 仓库基线：`main` / `b2be51ad94ce7338eec0379e6e7b092b17fcffe8`
> Harness：Harnessed delivery，单一实现者，任务级独立复核
> 迭代上限：26 次 controller iteration；单任务最多 2 轮 rework

## 1. 开发契约

### 1.1 目标

在本地、单机、单写者约束下交付两个连续验收点：

- **P0-A 内核验收**：固定 `read_file` 请求经过持久化审批，支持进程退出后恢复，真实读取文件，生成独立验收卡；结果未知时不盲目重试。
- **P0-B 产品验收**：一个 Company 模板、一个具体单 Agent 执行函数、两个本地测试 Workspace，真实调用一个明确配置的模型，生成带来源的检查清单并独立验收。

只完成 A 不算总体 P0 完成。A、B 分别设置 Owner `accept | rework | reject` 门槛。

### 1.2 非目标

- 不建设 Company 服务、组织树、管理后台、Binding 数据库或通用策略引擎。
- 不建设统一 Provider/插件平台，不增加模型自动路由、fallback、自动重试或地域切换。
- 不加入多 Agent、Graph、外部 Memory、沙箱、MCP、远端交付或任意代码执行。
- 不改变全局 ToolRegistry、ModelRouter、ClaudeAdapter、ToolApprovalManager 的现有默认值。
- 不承诺 exactly-once，不把 abort 解释为服务端停止或零成本。
- 不处理当前 P0 固定步骤之外的自定义步骤、分支和循环。

### 1.3 权限、风险与停止规则

| 项 | 契约 |
| --- | --- |
| Owner | 用户；负责 A、B 阶段验收和真实模型调用批准 |
| 代码实施副作用 | 本地可逆；当前在 `cococlaw-p0-20261128` feature branch。2026-11-29 Owner 授权本地门禁与最终 review 通过后先提交并推送该专用远端分支；真实模型调用仍单独审批，不清理工作区 |
| 测试副作用 | 本地可逆；只运行下文列出的聚焦构建/测试，产物写入临时目录或 `.local.agent/COCOCLAW-P0-20261128/` |
| 外部副作用 | 真实模型调用可能产生网络访问和费用，代码就绪后另行给出模型、端点、预算和请求摘要，获得明确批准才执行 |
| Stop rule | A 或 B 的必需断言通过并等待 Owner 验收；出现重复失败 3 次、迭代达 26、日志不一致、权限/模型配置缺失时停止写入并转只读诊断 |
| 回滚 | 停止使用 Pilot 入口；只反向应用本任务的明确 patch。保留运行日志和用户既有文件，不执行 reset/clean/批量删除 |

## 2. 基线与工作区策略

当前工作区不是 clean baseline：

```text
M  docs/README.md
?? docs/architecture/COCOCLAW_P0_DEVELOPMENT_PLAN_2026-11-28.md
?? docs/architecture/COCOCLAW_UPDATE_DESIGN_V2_2026-11-27.md
?? .DS_Store
?? 调研日报/20260825-AI日报核验与Harness借鉴.md
```

本次先在既有工作区取得单写者 lease，Stage A 验收后从基线创建 `cococlaw-p0-20261128` feature branch；未切换目录、未创建 worktree，也未丢弃工作区内容。实施期间持续用 `git status --short` 核对保护清单：

- 允许继续编辑本任务拥有的 v2 设计、开发方案和 `docs/README.md`。
- 不读取、移动、stash、删除或覆盖 `.DS_Store` 和调研日报。
- 若任何待修改运行文件在实施前出现已有改动，停止该资源 claim，先报告冲突。

Durable state 计划写入 `.local.agent/COCOCLAW-P0-20261128/loop_state.md`；实现和测试记录分别追加到 `dev.log`、`test.result`，不进入 commit message。本方案不创建这些运行文件，等实施批准后再初始化。

## 3. 第二次实施确认的行为对照

以下是第二次实施确认需要批准的具体行为。只作用于显式 Pilot 入口的项目标为“Pilot”；其余调用方保持现状。

| 行为 | 当前 | 实施后 |
| --- | --- | --- |
| ToolRegistry 重试 | 缺参默认 `maxRetries=2` | 全局默认不变；Pilot 实例显式 `maxRetries=0` |
| ToolRegistry timer | Promise.race 的 timer 成功返回后未清理 | 清理当前 attempt 的 timer；不宣称 handler 被取消，不改变全局 timeout 默认 |
| `read_file` 风险 | 预定义规则判断为 low，无审批 | 全局规则不变；Pilot 注入精确 custom rule，固定请求必须审批 |
| 文件范围 | handler 只做 normalize/`..` 检查 | handler 不改默认；Pilot wrapper 要求普通 UTF-8 文件、realpath 位于 projectRoot、固定 fixture 不并发修改 |
| 审批过期 | 进程内 timer；恢复会丢失会话 | Pilot 持久化原 ID、创建时间、截止时间和请求摘要；恢复只使用剩余期限，不生成新审批 |
| CaseRunner | 默认调用 simulateRun | 旧构造和默认模拟路径不变；新构造可注入 `RunExecutor`。Pilot 入口缺少 executor 时直接失败，不回退模拟 |
| EventBus 通用事件 | `this.emit('claw_event', event)` 递归进入自有签名 | 改为父类分发；现有类型订阅和 buffer 行为保持 |
| 模型输入预算 | 无 Pilot 校验 | Pilot 显式 `maxInputBytes=65536`，最终 systemPrompt + prompt 按 UTF-8 字节计量，等于上限允许，多 1 byte 拒绝 |
| 模型输出预算 | 共享 DeepSeekAdapter 仍为原占位实现 | Pilot 的具体 Messages 实现固定 `maxTokens=2048`；三项限制必须显式、非 null 且合法，不得用缺参/null/0/false 表示关闭或触发默认值 |
| 模型期限 | 共享 DeepSeekAdapter 没有 HTTP 调用 | Pilot 固定 60000 ms，合法范围 1–2147483647 ms；计时从写 `model_call_started` 前开始，落盘已耗尽预算时零 fetch，signal 只在 Pilot 具体实现传入 DeepSeek fetch |
| 模型路由 | Router/fallback 可遍历 adapter | 原路径不改；Pilot 绕过路由，只注入一个明确 adapter，不自动切换 |
| 超时竞态 | 未定义 | 单调时钟裁决；`elapsedMs >= modelTimeoutMs` 为 timeout。期限内接受的响应不因后续 fsync 变慢而改判 |
| 晚到响应 | 未定义 | 只作尽力采集的 `late_observed` 证据；不改正式结果、不重开日志、不触发验收/交付 |
| 重启恢复 | 无 Pilot 状态机 | 只有正式成功终结可继续验收；只有 started 为 unknown/blocked，不重发；正式失败保持失败 |
| 取消 | 无模型 signal | active 且未超期时 blocked + abort；已到期仍判 timeout；已接受响应后取消 Run，保留调用结果但阻断后续步骤 |
| 模板变化 | 无组合入口 | 只影响新 Run；恢复使用原冻结配置、模型契约、oracle/rubric 和 HTTP 请求快照，不重新读取新模板组装输入 |

## 4. 架构切片与 DAG

```mermaid
flowchart LR
  T0["T0 验证入口与基线"] --> A1["A1 事件存储与 EventBus"]
  A1 --> A2["A2 审批、受控读取与 Controller"]
  A2 --> A3["A3 CaseRunner 接线与 P0-A 验收"]
  A3 --> GA{"Owner Gate A"}
  GA -->|accept| B1["B1 Company + Workspace 解析"]
  B1 --> B2["B2 模型资源控制与兼容"]
  B2 --> B3["B3 单 Agent 产品闭环"]
  B3 --> GB{"Owner Gate B"}
  GB -->|accept| F["全量 review 与最终 receipt"]
```

所有写任务串行执行。共享文件 `packages/harness/src/index.ts`、`packages/harness/package.json`、`pnpm-lock.yaml` 只有当前任务持有 claim；无并行 writer。

## 5. 可执行任务

### T0：建立可信验证入口

**依赖**：实施批准。
**目的**：现有 harness 无测试脚本，model-router 旧 helper 未等待异步用例；先建立能证明失败和成功的入口。

**文件 claim**：

- `packages/harness/package.json`
- `packages/harness/scripts/run-p0-tests.mjs`（新增，固定测试根并核对收集集合）
- `packages/harness/vitest.p0.config.mjs`（新增，仅承载 P0 测试环境；不改变根配置）
- `packages/harness/tsconfig.p0.json`（新增，仅 P0 noEmit 类型检查）
- `pnpm-lock.yaml`
- `.local.agent/COCOCLAW-P0-20261128/{loop_state.md,dev.log,test.result}`（新增、本地记录）

**改动**：

1. 给 harness 增加精确版本的开发依赖：`vitest=3.0.0`、`tsx=4.22.3`。当前仓库只有 `packages/observability/package.json` 声明 `vitest ^3.0.0`，lockfile 中没有 Vitest；tsx 已解析为 4.22.3。P0 不顺带升级到其它版本。
2. 增加 `test:p0:collect:preflight`、`test:p0:a`、`test:p0:b`、`test:p0`、`typecheck:p0`、`pilot:p0` 六个显式脚本；`test:p0` 只串行执行前两个聚焦入口，不修改根 `test` 和其它 package 脚本。
3. `tsconfig.p0.json` 以 `noEmit=true` 覆盖新增 Pilot Runtime、CLI、审批和 tools 直接接点；CaseRunner、EventBus 及测试文件由冻结的 Vitest 清单编译执行。当前基线的 `types.ts` 重复声明及旧 Evaluator/ToolAdapter 类型错误不在 P0 中顺带修复，也不允许借排除掩盖新增 Runtime 的类型错误。
4. 修改 package 后先用 filtered lockfile-only install 写入 harness importer 和 Vitest 必需依赖图；检查完整 lock diff，若出现既有 package 的版本变化则停止。当前基线还漏记了已经存在于 manifest 的空 `packages/model-router` importer 和 `packages/observability` importer；pnpm 11 为满足 frozen workspace 校验会一并补齐这两项及 observability 已声明的依赖图，必须在 receipt 中与 P0 新依赖分开列出，不能借机改 manifest 或升级版本。随后用 frozen install 证明 manifest 与 lock 一致。
5. 记录 Node/pnpm 版本、baseline commit、dirty allowlist 和命令入口。安装依赖时不更新未声明版本，不运行生命周期外的清理脚本。
6. `run-p0-tests.mjs` 始终把 Vitest `root` 设为仓库根，测试清单也全部使用仓库根相对路径。它先执行 `vitest list --filesOnly`，将规范化后的实际集合与冻结 manifest 做集合相等比较，再决定是否运行测试；数量相等但文件不同同样失败。

**锁文件与工具入口验证命令**：

```bash
pnpm --filter @selfclaw/harness install --lockfile-only --registry=https://registry.npmjs.org
git diff -- packages/harness/package.json pnpm-lock.yaml
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @selfclaw/harness exec vitest --version
pnpm --filter @selfclaw/harness exec tsx --version
pnpm --filter @selfclaw/harness run test:p0:collect:preflight
```

预期 Vitest 输出 3.0.0、tsx 输出 4.22.3，frozen install 退出 0。`--ignore-scripts` 仅用于 T0 的锁定图与入口验证，避免因 workspace 中既有 `protobufjs` 生命周期脚本触发 build-policy；不修改全局 `allowBuilds`，也不把该命令当作生产安装验收。lock diff 只允许三类新增：harness 的两个显式依赖、Vitest/observability 已声明依赖的解析图、两个基线缺失 importer；既有解析项不得删除或改版本。指定公共 registry 仅用于避免把本机私有镜像 tarball URL 批量写入 lock，不改变项目安装时使用的 registry。preflight 使用现有 `packages/harness/src/tool-approval.test.ts` 与 `packages/model-router/src/adapters/kimi-k3.test.ts` 验证仓库根发现和跨 package 收集，必须精确收集 2 个文件；它不替代 Stage A/B 的 7/5 文件门禁，也不运行测试正文。首轮 P0 测试文件尚未全部存在，不把 `test:p0` 的缺文件或编译失败记为通过。A1 的 EventBus 回归测试先落测试并确认当前实现返回非零，再修复到返回 0；该 red/green 证明异步断言被真正等待。测试文件必须使用独立临时目录，不依赖单线程执行顺序。

**测试脚本清单**：

| 脚本 | 必须显式列出的文件 | 阶段门禁 |
| --- | --- | --- |
| `test:p0:a` | `packages/harness/src/event-bus.p0.test.ts`、`packages/harness/src/tool-approval.test.ts`、`packages/tools/src/registry.p0.test.ts`、`packages/harness/src/runtime/file-run-store.test.ts`、`packages/harness/src/runtime/run-controller.test.ts`、`packages/harness/src/runtime/pilot-a.integration.test.ts`、`packages/harness/src/test-harness/case-runner.p0.test.ts` | Stage A；实际收集集合必须恰好等于这 7 个文件，之后全部执行通过 |
| `test:p0:b` | `packages/harness/src/pilot/config.test.ts`、`packages/harness/src/pilot/model-call-controller.test.ts`、`packages/harness/src/pilot/product-oracle.test.ts`、`packages/harness/src/pilot/pilot-product.test.ts`、`packages/harness/src/pilot/deepseek-messages-adapter.test.ts` | Stage B；实际收集集合必须恰好等于这 5 个文件，之后全部执行通过 |
| `test:p0` | 依次运行 `test:p0:a` 和 `test:p0:b` | Stage B 和最终 review；不得用目录筛选替代 |

`packages/harness/package.json` 中的目标命令固定为：

```json
{
  "test:p0:collect:preflight": "node scripts/run-p0-tests.mjs preflight --collect-only",
  "test:p0:a": "node scripts/run-p0-tests.mjs a",
  "test:p0:b": "node scripts/run-p0-tests.mjs b",
  "test:p0": "pnpm run test:p0:a && pnpm run test:p0:b"
}
```

runner 显式传入仓库根绝对路径作为 `--root`，使用 harness 内不依赖 `vitest/config` 导入的 `vitest.p0.config.mjs`，再传入上表的仓库根相对路径；这避免把 Vitest 提升为根依赖，也不改变根配置。配置显式保持 `passWithNoTests=false`。runner 打印排序后的 expected/actual 文件集合和计数，集合不完全相等即在测试执行前退出非零。实施时在 receipt 保存这段输出，不能只记录 Vitest exit code。

### A1：追加日志、单写者与 EventBus 窄修复

**依赖**：T0。
**用户行为**：创建 Run 后，事实记录可跨进程读取；损坏或冲突日志拒绝继续写。

**文件 claim**：

- `packages/harness/src/runtime/pilot-events.ts`（新增）
- `packages/harness/src/runtime/file-run-store.ts`（新增）
- `packages/harness/src/runtime/file-run-store.test.ts`（新增）
- `packages/harness/src/event-bus.ts`
- `packages/harness/src/event-bus.p0.test.ts`（新增）
- `packages/harness/src/index.ts`

**接口**：

```typescript
type PilotControlEvent =
  | RunCreated | ApprovalRequested | ApprovalDecided
  | ToolCallStarted | ToolCallFinished | ToolCallFailed
  | VerificationFinished | ArtifactProjected;

interface FileRunStore {
  append(event: PilotControlEvent): Promise<void>;
  read(runId: string): Promise<PilotControlEvent[]>;
  fold(runId: string): Promise<PilotRunState>;
  close(): Promise<void>;
}
```

`ClawEvent` 继续承载现有标准事件；`ModelCallLateObserved` 是 FileRunStore 局部记录，不扩展全局 `ClawEventType`。日志按序号和 hash 校验，尾部截断、冲突正式终结、非当前 writer 均 fail closed。先不增加 snapshot、数据库或分布式 lease。

**聚焦验证**：追加/重放、并发 writer 拒绝、正常释放后恢复、持有者不明不抢锁、截断/冲突终结阻断、EventBus `onAll` 恰好收到一次且不递归。

### A2：审批恢复、受控读取和最小 Controller

**依赖**：A1。
**用户行为**：固定读请求先落审批，再执行一次真实读取；退出后恢复同一审批，不生成新期限。

**文件 claim**：

- `packages/harness/src/tool-approval.ts`
- `packages/harness/src/tool-approval.test.ts`
- `packages/tools/src/registry.ts`
- `packages/tools/src/registry.p0.test.ts`（新增）
- `packages/tools/src/read-file.ts`（新增，从聚合 builtins 中原样拆出只读工具，避免 Pilot 加载无关网络依赖）
- `packages/tools/src/builtins.ts`（保持原导出与 builtin 注册行为）
- `packages/harness/src/runtime/pilot-read-file.ts`（新增）
- `packages/harness/src/runtime/run-controller.ts`（新增）
- `packages/harness/src/runtime/run-controller.test.ts`（新增）

**最小接口**：

```typescript
interface PersistedApprovalSession {
  approvalId: string;
  toolName: string;
  requestHash: string;
  status: 'pending' | 'approved' | 'rejected' | 'timeout';
  createdAt: number;
  expiresAt: number;
}

interface PilotRunController {
  start(request: PilotRequest): Promise<PilotRunState>;
  status(runId: string): Promise<PilotRunState>;
  resume(runId: string, approvalId: string, decision: ApprovalDecision): Promise<PilotRunState>;
}
```

Pilot 对外使用 `approvalId`，其值就是既有 `ApprovalSession.sessionId`，只在 Pilot 边界改名，不修改旧接口字段。CLI 和 Controller 不接受省略 approvalId 的“当前审批”语义。

**实现边界**：

1. ToolApprovalManager 增加最小 export/restore pending session 能力；不序列化 timer，不改默认 `timeoutMs=30000`。
2. restore 以原 expiresAt 计算剩余时间；已过期立即转 timeout，重复 decision 幂等且不二次调用。
3. Pilot wrapper 在调用现有 `readFileHandler` 前验证 realpath、普通文件、UTF-8、单文件原始大小和固定 fixture 条件；全局 handler 保持。
4. Pilot ToolRegistry 只注册 wrapper，显式 `maxRetries=0`；Registry 只补 timer 清理，不改变默认重试和结果指标口径。
5. `tool_call_started` 已提交而无正式结果时恢复为 unknown/blocked，不重跑。
6. 每次只暴露一个 pending 审批；决定提交后才创建下一份资料的审批。下一项仍须使用新返回的 approvalId 显式 resume，禁止批量批准、按 runId 猜测审批或自动批准剩余资料。

**聚焦验证**：批准、拒绝、审批等待退出/恢复、原期限不重置、错误审批 ID、变更请求 hash、重复 resume、started 后崩溃 unknown、finished 后恢复不重读、越界/符号链接/非普通文件拒绝。

### A3：CaseRunner 真实接线、Oracle 与 P0-A receipt

**依赖**：A2。
**用户行为**：显式 Pilot 用真实 Controller，旧 CaseRunner 仍可模拟；独立 oracle 决定 pass/fail/unverified。

**文件 claim**：

- `packages/harness/src/test-harness/case-runner.ts`
- `packages/harness/src/test-harness/case-runner.p0.test.ts`（新增）
- `packages/harness/src/runtime/pilot-oracle.ts`（新增）
- `packages/harness/src/runtime/pilot-entry.ts`（新增）
- `packages/harness/src/pilot/cli.ts`（新增，先提供 A 的 start/status/resume）
- `packages/harness/src/runtime/pilot-a.integration.test.ts`（新增）
- `packages/harness/src/index.ts`

**接口**：`type RunExecutor = (spec: RunSpec) => Promise<RunResult>` 作为 CaseRunner 可选构造依赖。既有 `new CaseRunner(eventBus)` 保持 simulate；Pilot 工厂必须显式传入 executor，缺失时构建失败。

**验收**：真实 fixture 内容/hash、审批关联、工具调用次数、事件次序和本地产物均为硬断言；旧综合分只作诊断。两个独立 runId 做 A/A；另用两个进程覆盖“等待审批退出后 resume”。

**CLI 审批协议**：

- `start`/`run` 成功创建 Run 后输出机器可读 JSON，至少包含 `runId`、`status` 和一个 `pendingApproval`；pending 摘要包含 `approvalId`、`toolCallId`、`toolName`、`requestHash`、`expiresAt`，且只能在审批请求持久化成功后输出。
- `status --run-id <run-id>` 只读取折叠状态，返回同一 pending approvalId，不决定审批、不创建新 ID，也不刷新原期限。
- `resume` 必须同时带 `--run-id`、`--approval-id`、`--decision approve|reject`。approvalId 不属于该 Run、已完成、请求 hash 不匹配或已过期时返回非零且不执行工具。
- 批准后若还有资料，响应状态仍为 `awaiting_approval` 并返回下一份资料的新 approvalId；客户端逐次 resume。只有最后一项批准且执行事实落盘后才进入下一阶段。

**Stage A 验证命令**：

```bash
pnpm --filter @selfclaw/harness run typecheck:p0
pnpm --filter @selfclaw/harness run test:p0:a
pnpm --filter @selfclaw/harness run pilot:p0 -- start --fixture p0-a
pnpm --filter @selfclaw/harness run pilot:p0 -- status --run-id <generated-run-id>
pnpm --filter @selfclaw/harness run pilot:p0 -- resume --run-id <generated-run-id> --approval-id <returned-approval-id> --decision approve
```

预期：`start` 与 `status` 返回同一个 pending approvalId；`resume` 后命令退出 0，receipt 证明真实读取一次、决定绑定正确审批、请求和产物 hash 匹配。省略/伪造 approvalId 必须返回非零且读取计数保持 0。若结果未知，命令必须非成功且不能重新读。Stage A 完成后提交完整 diff、命令/exit code、collected tests、receipt 和限制，等待 Owner `accept` 后才进入 B。

### B1：Company + Workspace 显式解析

**依赖**：Stage A accept。
**用户行为**：同一 Company 可选择两个 Workspace；配置变化只影响新 Run。

**文件 claim**：

- `packages/harness/src/pilot/config.ts`（新增）
- `packages/harness/src/pilot/config.test.ts`（新增）
- `examples/cococlaw-pilot/company/project-review.json`（新增）
- `examples/cococlaw-pilot/workspace-a/workspace.json` 及两份固定资料/技能（新增）
- `examples/cococlaw-pilot/workspace-b/workspace.json` 及两份固定资料/技能（新增）

配置使用 JSON，避免为了示意 YAML 新增解析依赖。Zod 校验白名单字段：必需字段缺失/null/空串、未知字段、未知技能、越界路径均拒绝；空 `skillRefs` 表示不加载技能，固定检查任务的空 `contextFiles` 无效。解析输出包含现有 RunSpec、实际选择的技能/资料 hash、配置 hash 和独立 runRoot；不建立通用深度合并器。

每个 Workspace 固定两份 contextFiles，顺序在冻结配置中确定，用于证明“逐份审批而非 run 级整体授权”。**聚焦验证**：A/B 同名资料内容不同、同名技能内容不同、路径逃逸、未知字段、模板修改只影响新 Run、恢复仍使用旧快照、第二份资料不能复用第一份 approvalId。

### B2：模型资源控制和旧调用方兼容

**依赖**：B1。
**用户行为**：Pilot 对模型调用实施 64 KiB / 2048 tokens / 60 秒限制，超时、取消和晚到响应不能突破终态。

**文件 claim**：

- `packages/model-router/src/types.ts`
- `packages/harness/src/pilot/deepseek-messages-adapter.ts`（新增）
- `packages/harness/src/pilot/deepseek-messages-adapter.test.ts`（新增）
- `packages/harness/src/pilot/model-call-controller.ts`（新增）
- `packages/harness/src/pilot/model-call-controller.test.ts`（新增）
- `packages/harness/src/runtime/pilot-events.ts`
- `packages/harness/src/runtime/file-run-store.ts`
- `packages/harness/src/runtime/file-run-store.test.ts`
- `packages/harness/tsconfig.p0.json`

**接口变化**：

```typescript
interface ModelInvokeOptions {
  signal?: AbortSignal;
}

interface ModelAdapter {
  invoke(request: ModelRequest, options?: ModelInvokeOptions): Promise<ModelResponse>;
}
```

共享 DeepSeekAdapter 保持原默认地址、模型、占位调用和不联网的 healthCheck。Pilot 使用 harness 内的具体 DeepSeek Messages 实现把有效 signal 传给 fetch；其它现有实现可继续单参数方法，不宣称获得取消能力。Pilot 不经过 Router/fallback/health ping，也不接入 Anthropic Provider 或 `ANTHROPIC_API_KEY`。endpoint、model、thinking、stream、tools、temperature 和三项资源限制全部进入 Run 的冻结契约；环境变量缺失时用冻结值，显式提供相同值可接受，提供空值或不同值则在调用前拒绝。

计时从写 `model_call_started` 前开始，started 落盘后重新计算剩余预算；已耗尽则不创建 fetch。响应、错误、超时和取消进入同一同步裁决函数；该函数在自身第一次 await 前检查 `active`、计算 `elapsedMs` 并关闭唯一正式终结资格，再把结果排入串行落盘队列。墙钟用于审计，单调时钟用于同进程期限。期限内接受的响应即结束模型计时，后续慢 fsync 不改判；提交前不推进。超时后的 Promise 有观察器消费结果，只在当前写者和存储仍有效时追加 late evidence。

**受控时钟用例**：1 ms、2147483647 ms 合法；0、2147483648、Number.MAX_SAFE_INTEGER 拒绝；`elapsedMs` 分别为 `modelTimeoutMs - 1`、`modelTimeoutMs`、`modelTimeoutMs + 1`；响应接受后慢 fsync；timeout/cancel 后晚到成功/失败；started 后崩溃；正式成功/失败恢复；冲突终结阻断。断言只比较耗时与时限，不把绝对 `deadlineAtMs` 与 elapsed 混用。

**兼容用例**：旧单参数 adapter、`options=undefined`、空 options；共享 DeepSeekAdapter 默认配置/healthCheck/占位行为不变；Router/fallback 仍以单参数调用。Pilot 具体实现要求 maxTokens=2048、temperature=0，并冻结官方 Messages HTTP body；旧 `router.test.ts` 路径不存在，不能记为证据，现有 Kimi 单参数用例须独立运行并真正 await。

### B3：单 Agent 产品闭环和双 Workspace 验收

**依赖**：B2。
**用户行为**：读取 Workspace 资料，按 Company 选择的技能生成带来源检查清单，独立验收后写入各自 runRoot。

**文件 claim**：

- `packages/harness/src/pilot/project-review-executor.ts`（新增）
- `packages/harness/src/pilot/pilot-runner.ts`（新增）
- `packages/harness/src/pilot/product-oracle.ts`（新增）
- `packages/harness/src/pilot/product-oracle.test.ts`（新增）
- `packages/harness/src/pilot/cli.ts`（扩展 Company/Workspace run/status/resume/review）
- `packages/harness/src/pilot/pilot-product.test.ts`（新增）
- `packages/harness/src/pilot/__fixtures__/{valid-result,fake-citation,missing-obligation}.json`（新增）
- `examples/cococlaw-pilot/oracle/{workspace-a-obligations,workspace-b-obligations,semantic-review-rubric}.json`（新增，不进入模型输入）
- `packages/harness/src/index.ts`

执行顺序固定为读取 → 生成 → 验收 → 交付。具体 executor 复用现有 `parseSkillMarkdown`/`SkillStandard`，显式组装 Company 指令、所选技能指令、任务、资料及来源标记，冻结最终请求，再调用单一 ModelAdapter；不修改 SkillRegistry 默认行为。输出契约要求单个原始 JSON 对象，禁止 Markdown/代码围栏；`sections` 必须把每个 required section 映射为非空字符串，`obligations` 必须是严格的 `{id, addressed, evidence}` 对象数组，引用结构继续绑定模型可见来源。独立 obligation card 和人工 rubric 不进入提示词。模型没有文件、shell、MCP 或其它 Workspace 权限。直接调用 `SkillRegistry.executeCommand` 的原计划因 §10.2 的既有包边界收敛为解析接点。

自动测试用可控 fake adapter 验证输入/状态/故障，但不能据此宣称 P0-B 通过。真实模型验收是单独外部 gate：先展示明确 model/baseUrl、64 KiB/2048/60 秒预算、两次请求的输入摘要及预计最大调用次数；Owner 批准后才执行。凭证只来自环境，不进入配置、日志或产物。

**独立验收步骤**：

1. `product-oracle.ts` 从 `examples/cococlaw-pilot/oracle/` 读取独立冻结的 Workspace 义务清单；该路径不出现在 Company/Workspace 配置、模型请求或 executor 输入中。先核对 requiredSections、逐项义务、引用路径/行号/原文/hash、Workspace 隔离、实际输入 hash 和正式模型结果 hash。
2. 任一确定性断言不满足即 `fail`；oracle 异常、证据缺失或模型结果 unknown 即 `unverified`。fake citation 与 missing obligation 两个已知坏 fixture 必须在没有人工介入时被拒绝，valid fixture 只能达到“硬断言通过，等待人工核验”。
3. 来源匹配不证明建议正确。Company 的 `requiredSections` 与独立 obligation/rubric 在 Run 创建时一并冻结；旧 Run 不读取新版文件。真实 B Run 的 `evaluation.json` 在缺少有效人工记录时保持 `unverified`。独立 reviewer 按冻结 rubric 核对语义正确性、义务实际履行和可交付性，形成 `human-review.json`，包含 `runId`、`resultHash`、`rubricHash`、reviewer、reviewedAt、逐项 verdict、总决定和 evidence refs；逐项 ID 集合必须与冻结 rubric 完全一致，遗漏、重复或未知项均拒绝，executor 和模型不得生成或修改该记录。
4. `pilot:p0 review --run-id <run-id> --record <human-review.json>` 只导入并校验记录：run/result/rubric hash 必须匹配。人工 reject 记 `fail`；人工 accept 且全部硬断言通过才可记 `pass`。review 不重跑读取或模型调用。

**产品验收**：

- 同一 Company 在 Workspace A/B 各运行一次，真实资料和产物不串用。
- 修改已支持技能组合或 requiredSections 后，新 Run 的实际模型输入和验收变化，Runtime 代码不变；旧 Run 不变。
- 引用路径/行号/原文/hash 对应实际模型输入；伪造引用、遗漏义务和 executor 自报成功均不能通过。
- 独立义务 fixture 未进入模型输入；没有绑定当前 result/rubric hash 的人工语义核验记录时，即使引用全部匹配也只能是 `unverified`。
- 正式模型结果落盘后退出可继续验收，不再次调用；只有 started 时恢复 unknown，不重发。
- 每个 Workspace 产出 `result.json`、`evaluation.json`、通过 review 导入的 `human-review.json` 和追加事件日志；费用/usage 缺失不填 0。

**Stage B 验证命令（真实模型命令须另获批准）**：

```bash
pnpm --filter @selfclaw/harness run typecheck:p0
pnpm --filter @selfclaw/harness run test:p0
pnpm --filter @selfclaw/harness run pilot:p0 -- run --company ../../examples/cococlaw-pilot/company/project-review.json --workspace ../../examples/cococlaw-pilot/workspace-a/workspace.json
pnpm --filter @selfclaw/harness run pilot:p0 -- status --run-id <workspace-a-run-id>
pnpm --filter @selfclaw/harness run pilot:p0 -- continue --run-id <workspace-a-run-id>
pnpm --filter @selfclaw/harness run pilot:p0 -- resume --run-id <workspace-a-run-id> --approval-id <workspace-a-approval-1> --decision approve
pnpm --filter @selfclaw/harness run pilot:p0 -- resume --run-id <workspace-a-run-id> --approval-id <workspace-a-approval-2> --decision approve
pnpm --filter @selfclaw/harness run pilot:p0 -- review --run-id <workspace-a-run-id> --record <workspace-a-human-review.json>
pnpm --filter @selfclaw/harness run pilot:p0 -- run --company ../../examples/cococlaw-pilot/company/project-review.json --workspace ../../examples/cococlaw-pilot/workspace-b/workspace.json
pnpm --filter @selfclaw/harness run pilot:p0 -- status --run-id <workspace-b-run-id>
pnpm --filter @selfclaw/harness run pilot:p0 -- continue --run-id <workspace-b-run-id>
pnpm --filter @selfclaw/harness run pilot:p0 -- resume --run-id <workspace-b-run-id> --approval-id <workspace-b-approval-1> --decision approve
pnpm --filter @selfclaw/harness run pilot:p0 -- resume --run-id <workspace-b-run-id> --approval-id <workspace-b-approval-2> --decision approve
pnpm --filter @selfclaw/harness run pilot:p0 -- review --run-id <workspace-b-run-id> --record <workspace-b-human-review.json>
```

每个 `run` 先返回 approval-1；第一次 resume 成功后返回 approval-2；第二次 resume 才能进入模型与验收。示例中的 approvalId 必须来自紧邻的 start/status/resume 响应，不能预填或跨 Workspace 复用。人工核验前 `evaluation.json` 必须是 `unverified`，review accept 后才允许变成 `pass`。Stage B 完成后提交完整 diff、完整 collected-tests 清单、两个真实 Run receipt、两份人工核验记录、失败用例证据、成本和遗留限制，等待 Owner `accept`。

## 6. 验收映射

| 设计义务 | 主验证 seam | 反例/边界 |
| --- | --- | --- |
| 审批先持久化 | Pilot start/status/resume 集成用例 + 事件日志 | pending 写失败不得发放 approval；恢复不新建 ID/期限；多资料逐 ID 审批 |
| 工具不盲目重试 | Controller receipt + handler 调用计数 | started 无结果恢复后计数不增加 |
| Company/Workspace 可组合 | 双 Workspace 产品用例 | 同名资料/技能、另一 Workspace approval、越界路径 |
| 输入上限 | ModelCallController 最终请求快照 | 中文、systemPrompt、等于上限、多 1 byte、检查后追加 |
| 超时唯一裁决 | 受控单调时钟 | elapsed 相对 timeout 的三点、慢 fsync、timer 延迟、取消竞争 |
| 晚到不推进 | late evidence + 状态折叠 | writer 已释放、重启后 late evidence、晚到成功 |
| 恢复不重发 | 两进程用例 + 调用计数 | started-only、正式失败、正式成功、冲突终结 |
| 旧调用方兼容 | P0 typecheck + 真正 await 的聚焦测试 | 单参数/undefined/空 options；共享 adapter 默认与 healthCheck 不变；Pilot temperature=0 和 error-as-value |
| 独立验收 | 独立 obligations/rubric + evaluation.json + human-review.json | 伪造引用、遗漏义务、执行器自报成功；人工记录缺失/哈希不匹配保持 unverified |

## 7. Review、receipt 与回滚

每个任务完成后执行三步：实现者自查任务 diff → 按任务验收标准独立复读 → 记录 `verified task receipt` 或进入最多 2 轮 rework。任何失败不得通过放宽断言、修改预期结果或启用 fallback 掩盖。

Stage A/B receipt 至少包含：

```text
claim, exact changed files, complete diff reference,
commands + exit codes, artifact/event-log refs,
failed/unknown evidence, remaining risk, rollback,
owner acceptance: accept | rework | reject
```

回滚仅停止 Pilot 入口并反向应用该阶段的任务 patch；不删除运行证据。ModelAdapter 可选参数若回滚，须先确认没有新调用方依赖。全量 review 检查跨任务接口、默认值、未声明文件、无关格式化、测试有效性和设计同步；最终验收仍需 Owner 明确接受。

## 8. 实施前决策记录

| 决策 | 状态 |
| --- | --- |
| P0-A + P0-B、Company + Workspace、固定执行顺序 | 已由用户认可 |
| 不建设统一 Provider、多 Agent/Graph/外部 Memory | 已确认设计边界 |
| Pilot 限制 65536 bytes / 2048 tokens / 60000 ms | 已批准并实现；受控时钟边界测试通过 |
| Pilot maxRetries=0、read_file 显式审批、unknown 不重试 | 已批准并实现 |
| CaseRunner 旧默认模拟保持；Pilot 显式注入真实 executor | 已批准并实现；旧构造行为保持 |
| ModelAdapter 增加可选 signal；旧默认/路由不改 | 已批准并实现；共享 DeepSeekAdapter 完全保持基线，Pilot 具体 Messages 契约测试通过 |
| contract v5 四项修复与迭代上限 26 | 已批准并实现本地代码；固定 DeepSeek 请求、必填预算/期限、日志恢复、冻结人工 rubric 已进入门禁 |
| 本地 focused build/test 权限 | 已批准并执行 |
| 真实模型调用的 model/baseUrl/费用与请求 | 仍需在执行前单独批准；不得由本地测试替代 |

## 9. 本轮计划自检

- 覆盖设计中的 A/B、配置组合、审批/恢复、输入预算、超时竞态、晚到响应、旧调用兼容和独立验收。
- 没有把 Company/Workspace 管理平台、通用 adapter、自动 fallback 或新服务带入 P0。
- 任务按可观察行为垂直切分；共享文件和先后依赖已串行化。
- start/run/status/resume/review 的 ID 与状态转换已明确；不存在“当前 pending”隐式批准或跨资料授权。
- A/B 测试脚本逐文件列举并覆盖 EventBus、审批、ToolRegistry、Pilot DeepSeek Messages 实现和产品 oracle；缺文件/零收集不能通过。
- B 的义务、引用和人工语义核验相互独立；缺人工记录不会由引用匹配升级为 pass。
- 每项非平凡新增文件均对应已确认义务或测试边界。
- 真实模型调用与本地实现授权分开；测试通过不冒充真实产品验收。
- 当前实现已按本方案落地；本节其余条目作为最终 review 清单继续有效。

## 10. 实施状态（2026-11-28）

### 10.1 已完成

- T0 使用仓库根作为 Vitest root，并对 Stage A 的 7 个文件、Stage B 的 5 个文件做精确集合核对；部分漏收集同样失败。
- Stage A 已完成追加日志、原审批期限恢复、单写者控制、真实 `read_file`、CaseRunner 显式执行函数、独立 oracle 和跨进程 CLI；Owner 已接受。
- Stage B 已完成严格 Company + Workspace 解析、两个隔离 Workspace、逐份资料审批、固定单 Agent 顺序、模型资源/竞态控制、晚到观察、无重发恢复、独立义务/引用验收和人工 review 导入。
- `ModelAdapter.invoke(request, options?)` 保持旧单参数调用兼容；共享 DeepSeekAdapter 与 ClaudeAdapter 均保持既有行为。只有 harness 内的 Pilot DeepSeek Messages 实现消费可选 signal，且 Pilot 不经过 Router/fallback/health ping。
- contract v5 将实现版本升级为 `p0-b-v2`：Run 创建时冻结模型契约、Company requiredSections、独立 obligation/rubric 和 HTTP 请求摘要；`continue --run-id` 按日志从审批决定、文件结果、正式模型结果或人工核验结果继续。只有 started 无正式终结时保持 unknown/blocked，禁止重发。
- `packages/skills/engineering-loop` 已逐文件纳入，内容与已验证来源哈希一致；`SKILLS_INDEX.md` 只列仓库实际存在的 8 个 Skill。

### 10.2 实际接线差异

设计原计划直接复用 `SkillRegistry.executeCommand`。实施核对发现 `packages/skills` 不是 workspace package，直接从 harness 跨包加载 Registry 时无法解析其目录内的 `eventemitter3`。P0 因此复用同目录的 `parseSkillMarkdown` 和 `SkillStandard`，按 Workspace 的显式 path/hash 提取冻结指令；没有为此新增 package manifest、热加载或通用插件平台。需要运行时 Registry 时再单独包化并做兼容测试。

### 10.3 已验证证据

| 门禁 | 结果 |
| --- | --- |
| `typecheck:p0` | exit 0 |
| Stage A collection | expected 7，actual 7，集合完全一致 |
| Stage A tests | 7 files，115 tests passed |
| Stage B collection | expected 5，actual 5，集合完全一致 |
| Stage B tests | 5 files，61 tests passed |
| 旧单参数 adapter 兼容 | Kimi K3 现有测试 11 tests passed；共享 DeepSeekAdapter 与 HEAD 无 diff |
| 编译产物清理 | 精确清单 578 个未跟踪产物 + 10 个 tracked JS；588 份备份逐 SHA-256 通过，原位置生成物为 0，578 个 TS/TSX 源文件 hash 不变 |
| Skill validation | `engineering-loop` valid，三个 vendored 文件与来源 SHA-256 一致 |
| Product CLI（模型前） | `run → status → approval-1 → approval-2` 保持精确 ID；无凭证时在第二次批准和模型调用前 fail closed；模型环境覆盖与冻结值不一致时拒绝，状态不推进 |

仓库包级 `build` 仍会使用根 TypeScript 配置并命中 P0 以外既有的 evolution/UI 语法错误；model-router 的旧 `test` 脚本还引用不存在的 `tests/router.test.js`。这两项未被记作通过，也不通过扩大 P0 修改范围掩盖。失败 build 产生的 578 个未跟踪编译产物已按逐文件 manifest、源映射、SHA-256 和 mtime 证据移入独立可恢复备份；10 个被覆盖的 tracked JS 已先备份完整内容/diff，再恢复到 `b2be51a…`。P0 的 noEmit 类型检查、精确 A/B 门禁和旧单参数适配器用例是本次有效证据。

fake adapter 只证明状态、输入和故障路径，不构成 P0-B 的真实模型验收。真实模型仍需按 §5 B3 展示明确 model/baseUrl、预算、两次请求摘要和最大调用次数，Owner 批准后再执行。

### 10.4 真实模型 Gate（等待 Owner 批准）

拟使用 DeepSeek 官方 Anthropic-compatible Messages API：

| 项 | 冻结值 |
| --- | --- |
| baseUrl | `https://api.deepseek.com/anthropic/v1/messages` |
| model | 固定 `deepseek-flash`；缺少环境覆盖时使用冻结值，显式相同值可接受，不同或空值拒绝 |
| request mode | `thinking={type:disabled}`、`stream=false`、不发送 tools、`temperature=0` |
| 最大调用次数 | 2（Workspace A/B 各 1；maxRetries=0，无 fallback） |
| 单次输入上限 | 65536 UTF-8 bytes |
| 单次输出上限 | 2048 tokens |
| 单次期限 | 60000 ms |
| Workspace A 预览 | 模型输入 1451 bytes，HTTP body 1642 bytes；ModelRequest hash `ab5fba8e22d0367a1f9bd23b0d1fed9913967b80b5969defb61a60511bb39e6f`；HTTP 请求快照 hash `b1f4c55bd5957651d2e14adf64209369c0a8c6858d8e7b8b64bbcbb2ef290265` |
| Workspace B 预览 | 模型输入 1442 bytes，HTTP body 1633 bytes；ModelRequest hash `a5f8191710f408039dbc41d20cee5c225bb8d7dec57b97ba9659494a9a39d4af`；HTTP 请求快照 hash `834ffe7638c02bef133226f16bb2804292a147859013bcdd8d5959ce84b766c4` |

两次请求任务相同：读取各自两份资料，按各 Workspace 的同名 `project-review` Skill 生成 `Summary / Findings / Sources`，并以无 Markdown 围栏的单个 JSON 对象返回；`sections` 和 `obligations` 的结构与严格解析器一致，引用必须绑定 path、line、quote、sha256。独立 obligation/rubric 文件不进入模型输入。按 DeepSeek 2026-11-28 官方 `deepseek-flash` 峰值基础价格估算，最大 4096 输出 tokens 约 0.00492 美元，另加少量输入费用；实际账单、峰谷时段、税费或账户折扣以供应商为准，代码不把缺失 usage 填 0。

Pilot 只读取 `DEEPSEEK_API_KEY`，忽略 `ANTHROPIC_API_KEY`，也不自动检测或 fallback。缺 Key、冻结配置不一致、请求摘要不一致均为零调用失败；正式失败、超时和未知也计入最多两次，不重试。输出结构契约修订后重新计算的两份快照与表中 hash 完全一致，CLI 源码探针在缺 Key和模型不一致时均保持 sequence 6、零 `model_call_started`。当前调用数保持 0，且当前进程环境未检测到 `DEEPSEEK_API_KEY`；获得 Owner 对上述真实调用范围的明确批准并由进程读取到 DeepSeek 凭证后，才启动两个 Run。
