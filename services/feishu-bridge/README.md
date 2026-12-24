# CocoClaw 飞书开发助手

[架构与任务状态](../../docs/architecture/FEISHU_BRIDGE.md) · [项目文档索引](../../docs/README.md) · [示例配置](config.example.json)

| 使用场景 | 配置与结果 |
| --- | --- |
| 个人开发 | 按 [私聊开发指南](PRIVATE.md) 创建独立实例。本人确认需求后在本机建卡，按失败 ID 复测，可选确认后审查并合入本地 dev |
| 团队协作 | 按下文连接群与飞书多维表格，团队查看结果，人工验收 |

## 群任务模式

一个负责人用一个自建应用连接一个群、一张任务表和一个 Git 工程。服务主动连接飞书，开发机和常驻 Linux 主机使用相同入口，无需开放入站端口。与旧版 feishu-bot、群通知 Webhook 独立运行。

```mermaid
flowchart LR
    A[群内指定用户单独 @Bot] --> B[WebSocket 身份校验]
    H[可选历史补读] --> Q
    B --> Q[SQLite 去重队列]
    Q --> D[读取与复查任务表]
    D --> E[CocoClaw CLI]
    E --> F[独立候选目录和 Coding Agent]
    F --> G[固定检查及可选截图]
    G --> I[更新任务卡和私聊]
    I --> J[人工验收]
```

## 安装

macOS 或 Linux，Git、Python 3.11–3.13、Node 22.13+、pnpm 11。以下从仓库根目录开始。先在运行服务的系统账号下装好并登录可信的开发工具。目标项目另备一份干净的本地 Git 检出。

```bash
pnpm install --frozen-lockfile --ignore-scripts
cd services/feishu-bridge
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python bridge.py init
```

以下为群模式的绑定步骤。使用私人模式时请改用 [私人配置模板](config.private.example.json) 和独立目录。默认在用户目录 ~/.config/cococlaw/feishu 创建私有文件。重复初始化不会覆盖已有文件。多个项目分别指定不同的 `--home` 目录并使用独立应用。不要把目录放进任一代码仓库。三个配置文件权限为 600。

## 绑定飞书

1. 自建应用启用机器人，以长连接订阅 `im.message.receive_v1`。授予群内 @ 消息接收、机器人发消息、任务记录读取和更新权限（`base:record:read`、`base:record:retrieve`、`base:record:update`）。使用截图再开 `im:resource`。发布应用、加入目标群、将应用作为任务表可编辑协作者。限制应用可用范围。
2. 在 `credentials.env` 填入应用 ID 和 Secret。不要发到群里。仅在这份文件保存飞书凭据。
3. 在 `binding.json` 填入同一应用下的 ownerOpenId、chatId、botOpenId。可从一条本人在目标群单独 @ 机器人的消息事件中取 sender.sender_id.open_id、message.chat_id、message.mentions[0].id.open_id。不能用昵称、员工号或其他应用的 open_id。无在线抢绑入口，修改配置后重启。
4. 在 `config.json` 填入 workspace 的绝对路径、workspaceId、expectedBranch、baseOrigin（实际租户的 HTTPS 根地址）、feishuBinding.baseId 和 tableId。用多维表格实际应用 token 和数据表 ID，不要填视图 ID 或知识库节点 ID。
5. 表内「任务名称」为文本，建议以 [APP-101] 开头，编号唯一。「状态」为单选，取待办、进行中、待确认、已完成。「阻塞」为复选框，「需求说明」「验收条件」「执行结果」为文本。负责人和 UI链接可选。已有表名不同时在 fieldMap 里按标准字段到实际列名映射，例如 `{"需求说明":"内容","验收条件":"验收标准","执行结果":"进度说明"}`。执行结果由服务覆盖，勿存放人工备注。
6. 检查 agent.executable 和 args。示例为 Cursor CLI，可换成可信的非交互式 Coding Agent。参数中的 `{workspace}`、`{taskFile}`、`{prompt}` 在执行时替换。工具要读取 TASK.md，交付源码和 DELIVERY.md。不要将凭据写进参数。工具凭据使用本机登录或专用代理。
7. 修改 profiles.default.allowedPaths、checks。每条检查为独立 argv 数组。需要安装依赖时可加 `"prepare":[["npm","ci","--ignore-scripts"]]`。可用 recordProfiles 将指定记录 ID 映射到预先定义的 profiles。远程任务文本不能选择程序和命令。默认带 GUIDE.md，可用 cococlawSkills 设置 logicalPath 和绝对 sourcePath 列表。

## 先读后写

```bash
.venv/bin/python bridge.py doctor
.venv/bin/python bridge.py run
```

doctor 检查 Git 基线、技能和读取表记录，不写表、不发消息，无法证明写权限或模型额度。首次连接时 dispatchEnabled 为 false，先在绑定群单独 @ 机器人发送「帮助」「可执行任务」「查看任务 APP-101」「状态 APP-101」。只给绑定人私聊回复。配置正确后开启 dispatchEnabled 并重启，再对测试卡发送「开发 APP-101」。

- 仅领取未阻塞且需求和验收齐全的待办。领取后进入进行中，复核输入、记录与运行 ID，检查通过转待确认，未通过保留进行中并勾选阻塞。输入被修改或卡片被别人接管会停止回写。没有自动合并、推送、上线或标记已完成。
- 重复事件与同一记录同一输入版本去重。重做需核查旧运行并修订实际需求或验收条件后再调回待办。中断或回执不明时先检查 state 下相应运行目录的 result.json、error.json、CLI 日志及 candidate.patch。进程中断的在途开发不会自动再启动。核对补丁后由人工决定是否合入。不要删除去重数据库来重试。
- 默认不在群里发结果。groupCompletionCard 打开后，成功时群内发一张带任务按钮的卡片。需要截图的 profile 配置 visualCheck 命令数组和 evidenceGlobs 相对路径列表，例如 `["artifacts/*.png"]`。验证通过后只传第一张，务必使用无敏感信息的测试数据。链接按钮不调用文档授权接口。
- historyRecovery 默认关闭。开启前评估全群消息读取权限 `im:message.group_msg`，仅在必要群中使用。启动、重连及每三分钟从持久化游标补查，只接收首次运行后符合身份和格式的开发指令。分页全部成功才推进游标，重叠区间去重。消息已撤回、不可见、超出保留期或权限不足时无法保证补齐。不开启时靠本地队列恢复已经入库的指令，离线期间的新指令可能错过。

## 常驻部署

使用非特权专用账号，在同一台机器准备项目、开发工具、依赖和持久化配置目录。修改 [用户服务示例](cococlaw-feishu.service.example) 中的安装位置与 PATH，保存为 ~/.config/systemd/user/cococlaw-feishu.service，执行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now cococlaw-feishu`。检查 `systemctl --user status cococlaw-feishu`。如需登出后运行，确认用户服务管理器在登出后仍可用。

每份配置只启一个进程。迁移云端先停原服务，核对未完成任务，保留 SQLite 与运行目录。切换工作区路径、应用、绑定人或表会产生新状态分区。没有跨主机分布式锁，不要双开。服务不自动拉取源码，切换基线前暂停派单。

候选目录用于隔离 Git 修改，不能隔离系统权限。只运行受信项目、受信插件和本地审核过的命令。检查也可能执行项目代码。云端建议单租户隔离，限制文件访问、网络和令牌权限。任务输入、截图和日志按敏感数据管理。

## 本地回归

```bash
.venv/bin/python -m unittest -q
cd ../../packages/harness
pnpm typecheck:coding
pnpm test:coding
```

回归测试使用临时 Git 工程、真实 CLI、确定性开发工具替身和模拟飞书接口，无需生产凭据。
