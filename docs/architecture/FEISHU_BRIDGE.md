# CocoClaw 飞书开发助手

[文档首页](../README.md) · [安装、权限与部署](../../services/feishu-bridge/README.md) · [示例配置](../../services/feishu-bridge/config.example.json)

## 私人开发模式

[配置与试跑](../../services/feishu-bridge/PRIVATE.md) · [私人模板](../../services/feishu-bridge/config.private.example.json)

```mermaid
flowchart TD
    DM[本人单聊] --> P[预览需求与验收条件]
    P -->|确认开发| L[本地私人卡]
    L --> C[隔离开发及固定检查]
    C -->|通过| W{可选浏览器检查}
    W -->|存在可复测失败| R[按原 ID 串行复测一次]
    W -->|通过或未配置| A{已配置本地合并}
    R -->|全部通过| A
    A -->|否| H[待审查]
    A -->|是| M[等待本人确认合并]
    M -->|确认码与候选一致| V[Coco Review 与 Git 钩子]
    V -->|通过| F[快进本地 dev 并私聊回执]
    C -->|失败| B[阻塞并回写私人卡]
    R -->|仍失败| B
    W -->|报告不完整| B
    V -->|不通过| B
```

开发确认与合并确认分别处理。仅匹配绑定用户、应用和单聊类型的文本会入队。任务卡和运行记录通过 SQLite 事务一起流转。确认绑定输入版本、执行编号、候选摘要、检查配置和 Git 基线。批准后在临时工作树检查实际暂存差异，审查报告和新提交必须指向同一棵树，最后再次核对本地 dev。配置未启用合并时只交付候选。

| 模块 | 维护职责 |
| --- | --- |
| [private_inbox.py](../../services/feishu-bridge/private_inbox.py) · [local_board.py](../../services/feishu-bridge/local_board.py) | 单聊鉴权、预览、去重、本人看板和私聊回执 |
| [web_retest.py](../../services/feishu-bridge/web_retest.py) · [private_review.py](../../services/feishu-bridge/private_review.py) | 首轮及复测证据、状态流转、限时审批和防重放 |
| [merge_local.py](../../services/feishu-bridge/merge_local.py) · [coco_review.py](../../services/feishu-bridge/coco_review.py) | 校验补丁与目标分支、审查暂存差异、保留提交钩子及本地快进 |

## 团队看板模式

一个实例绑定一个飞书自建应用、一位指令发起人、一个群、一张任务表和一个 Git 工程。服务可以运行在开发机或常驻 Linux 主机上，主动连接飞书。它独立于现有通知机器人、旧版 feishu-bot 和 Docker Compose。只使用看板和私聊时可以保持派单关闭。

## 一张卡如何交付

在表中建立一张标题为 `[APP-101] 补充空状态提示` 的待办，写明需求和验收条件，保持「阻塞」未勾选。绑定用户在指定群单独 @ 机器人，输入下列指令。

| 指令 | 结果 |
| --- | --- |
| 帮助 / 可执行任务 | 私聊返回用法或候选列表 |
| 查看任务 APP-101 | 私聊列出需求、验收条件和任务按钮 |
| 开发 APP-101 | 派单已启用时，核对记录和工作区，领取任务并开始开发 |
| 状态 APP-101 | 查看看板状态和本地运行阶段 |

```mermaid
flowchart TD
    WS[飞书 WebSocket 事件] --> Auth[校验应用、用户、群和唯一提及]
    Hist[可选的群历史补读] --> Filter[筛选绑定用户的开发指令]
    Auth --> Inbox[SQLite 消息去重与持久化]
    Filter --> Inbox
    Inbox --> Query{指令类型}
    Query -->|查询| DM[私聊回复]
    Query -->|开发| Claim[复查待办、输入版本和工程分支]
    Claim --> Run[CocoClaw CLI 冻结任务并创建候选目录]
    Run --> Agent[调用本机配置的 Coding Agent]
    Agent --> Check[独立检查和可选截图]
    Check --> Own{运行 ID 和卡片输入仍匹配}
    Own -->|否| Stop[保留本地结果，停止回写]
    Own -->|是| Result[回写待确认或阻塞]
    Result --> DM
    Result -->|通过且已开启| Group[群内一张验收卡]
```

## 任务状态和职责

| 条件 | 看板动作 | 后续处理 |
| --- | --- | --- |
| 任务编号不唯一、输入不齐、分支不符或已阻塞 | 不领取 | 修正卡片或工程后再发指令 |
| 通过领取检查 | 待办 → 进行中 | 进度字段记录运行 ID，按单实例串行执行 |
| 检查通过且卡片仍属于本次运行 | 进行中 → 待确认 | 人工审阅补丁、检查结果和证据，自行决定合入和完成 |
| 执行或验证失败且可以回写 | 保持进行中，勾选阻塞 | 查本地证据，确认原因后修订需求或验收条件 |
| 输入改变、任务被接管或状态已变 | 不覆盖新的卡片内容 | 复核本地候选与最新卡片的差异 |

任务卡只提供需求数据。可信程序、可修改路径、准备命令、检查命令和最长执行时间由主机配置决定。命令行参数和密钥不要写入任务表。候选目录隔离文件变更，执行代码仍具有宿主账号的权限，建议使用专用低权限账号并审核检查脚本。

## 实现入口

| 入口 | 职责 |
| --- | --- |
| [bridge.py](../../services/feishu-bridge/bridge.py) | 初始化、配置校验、单实例锁、doctor 和 run |
| [dev_bot.py](../../services/feishu-bridge/dev_bot.py) | 实时事件身份校验、领取、回写、截图和通知 |
| [inbox.py](../../services/feishu-bridge/inbox.py) | 消息 ID 去重、历史游标、分页和重试 |
| [worker.py](../../services/feishu-bridge/worker.py) | 表字段映射、输入指纹、调用 CLI、解析候选结果 |
| [Coding CLI](../../packages/harness/src/coding/cli.ts) · [执行器](../../packages/harness/src/coding/local-coding-executor.ts) | 任务冻结、候选工作区、固定验证、有限修复和补丁生成 |

## 断线和重复执行

- SQLite 保存已接收的指令和游标。历史补读默认关闭，开启后在启动、重连和定期扫描时补查允许读取的历史开发指令。补查受消息保留、授权和首次启动时间限制。
- 同一消息只入队一次，同一记录的同一输入版本只领取一次。运行中断时先查执行 ID 和本地状态，再决定如何恢复。重连不会自动重跑结果未知的开发任务。
- 默认只私聊。开启群回执后仅在成功时发验收卡。发送结果不明时先核实群记录，避免重复通知。
- 迁移前停止旧实例，备份私有配置和状态目录。不同主机之间没有共享锁。工程路径或绑定变化会切换状态分区。

## 验证

从仓库根目录完成安装后运行以下检查。集成测试在临时 Git 工程中调用实际 CLI，使用模拟飞书接口和开发工具替身，不需要生产凭据。

```bash
pnpm --dir packages/harness typecheck:coding
pnpm --dir packages/harness test:coding
(cd services/feishu-bridge && .venv/bin/python -m unittest -q)
```

[私人流程集成测试](../../services/feishu-bridge/test_private_flow.py) 使用临时 Git 仓库和真实 CLI，用替身模拟飞书、模型与浏览器结果，检查审批前后分支、写回和审查树。单独验证真实 Playwright 时，可准备一个稳定用例和一个仅首次失败的用例，核对两份 JSON 报告分别包含两条和一条测试。测试用的私聊和模型替身无法验证真实服务权限。

团队模式真实接入时先用 `doctor` 验证读表，再用「帮助」核对私聊。确认测试群和测试表后才启用派单。验收时检查重复指令只有一个运行 ID、原工程保持不变、任务进入待确认，并由人工审阅候选补丁。离线测试无法验证真实模型额度、应用写入权限或线上消息投递。
