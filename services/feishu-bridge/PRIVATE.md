# 飞书私聊开发与本地合并

[安装依赖](README.md#安装) · [私人配置模板](config.private.example.json) · [开发与测试说明](../../docs/architecture/FEISHU_BRIDGE.md)

一个飞书自建应用绑定一名负责人和一个 Git 项目。需求先留在私聊，确认开发后才进入本机 SQLite 看板。此模式不接收群任务、不读写飞书多维表格、不向群投递消息或截图。原有群任务实例可以继续独立运行。

## 1. 建立单独的实例

使用独立的飞书自建应用，启用机器人和长连接消息事件 `im.message.receive_v1`，开通接收单聊、以机器人身份回复的权限。限制应用可用范围并发布。在该应用下核实本人的 open_id 和机器人 open_id。无需邀请机器人入群。不要让两个服务同时消费同一应用的事件。

按安装指南建好虚拟环境后，在 `services/feishu-bridge` 目录运行下面的命令。

```sh
BOT_HOME="$HOME/.config/cococlaw/private-dev"
.venv/bin/python bridge.py init --private --home "$BOT_HOME"
```

初始化不覆盖已有配置。将配置目录放在所有项目仓库之外，限制为仅服务账号可访问。

| 文件 | 需要填写的内容 |
| --- | --- |
| `credentials.env` | 飞书应用的 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET` |
| `binding.json` | `ownerOpenId` 和 `botOpenId`，保持 `chatId` 为空字符串 |
| `config.json` | `workspace` 指向干净的项目检出，`workspaceId` 为项目短名。修改 `profiles.default` 的开发范围及必跑命令，检查 `agent` 可在服务账号下独立运行 |

保留模板的 `privateOnly=true`、`privateTaskStore=local`、`baseId=tableId=local`。关闭 `historyRecovery` 和 `groupCompletionCard`。私人模式只允许 default 配置，不能从聊天指定命令或切换项目。重启可恢复已入库的私聊指令，断线期间未收到的消息需要重新发送。

## 2. 选择复测和合并方式

**先只生成候选**。保留 `localDevWorktree` 为空字符串，验证通过后停在「待审查」。如需验证 Playwright，将下方示例放入 `profiles.default`，按项目调整准备命令和检查项。

```json
{
  "allowedPaths": ["src/**", "tests/**"],
  "prepare": [["npm", "ci", "--ignore-scripts"]],
  "checks": [["npm", "run", "test:unit"]],
  "playwright": ["npx", "--no-install", "playwright"]
}
```

- 预装测试需要的浏览器。服务或测试数据由项目的测试配置提供，使用隔离的测试环境。让测试输出目录被 Git 忽略。候选工作区隔离代码改动，进程仍拥有服务账号的系统权限。
- `playwright` 只填启动前缀。连接器追加 `test` 和报告参数。首轮失败且报告完整时，仅以 `--last-failed` 串行复测一次。测试 ID 必须与首轮失败集合一致。零用例、跳过、重复 ID、未跑完、异常退出或缺失报告都阻止合入。多项目重复 ID 的套件应先选定单个项目。
- `checks`、`visualCheck` 与复测是独立检查。不要把同一批浏览器用例再放进前两项，否则前置失败会挡住自动复测。单元测试和构建失败沿用编码执行器的 `maxRepairRounds`。

**按需开启本地合并**。开始新任务前将 `localDevWorktree` 设为本机已检出 dev 的干净工作区绝对路径，`expectedBranch` 设为 `dev`。建议让 `workspace` 与 `localDevWorktree` 使用同一个工作区。先准备好本地 `origin/dev` 引用。当开发基线正是本地 dev 顶端且包含 `origin/dev` 时，可以连续合入多张卡，无需推送。如果本地 dev 落后，只能从祖先快进至已验证的 `origin/dev` 基线再合入。从审查开始到执行快进前，本地 dev 和 origin/dev 必须保持不变。快进成功后核对本地分支和提交，随后刷新远端跟踪引用不会改变这次合并结果。分叉、旧候选或未提交修改会阻止合入。每次改变绑定、项目或合并目录都会使用不同的状态分区。

配置 Git 提交身份，在服务账号下安装并登录 `cursor-agent`。即使开发工具选择其他 Agent，内置 [Coco Review](REVIEW.md) 仍使用 Cursor 的只读评审模式，按所用模型服务处理暂存差异。请确保项目允许模型访问相关代码。评审通过后还会执行仓库已有的 Git 钩子。若钩子本身也调用审查工具，可能再次审查。连接器不修改钩子，未内置推送或部署步骤。

## 3. 试跑

```sh
.venv/bin/python bridge.py doctor --home "$BOT_HOME"
.venv/bin/python bridge.py run --home "$BOT_HOME"
```

初始 `dispatchEnabled=false`。先私聊「帮助」验证通路，核对配置后将派单开关改成 true 并重启。doctor 仅做本地检查，无法证明飞书实际投递和模型额度。

| 你在私聊中的操作 | 预期结果 |
| --- | --- |
| 发送「为日期为空时补充提示。验收：空值显示未设置，已有日期保持原样」 | 返回本地预览，可回复「取消预览」。新需求替换旧预览 |
| 按预览原样回复「确认开发 草稿编号」 | 创建一张私人卡，启动隔离开发和检查 |
| 回复「私人看板」或「状态 任务编号」 | 查询进度和执行结果，失败时显示阻塞 |
| 核对补丁，再原样回复「确认合并 任务编号 确认码」 | 校验 24 小时内的一次性确认、补丁、配置与基线，运行 Coco Review。只有全部通过才快进本地 dev |

## 4. 查看证据

在配置目录的 `state/<分区>/` 中查看 `dv-private.sqlite` 和 `dev-bot.sqlite`。每次运行有独立目录，保留 `result.json`、`pw-*.json`、`pw-*.log`、`cococlaw-state/runs/<执行编号>/candidate.patch` 及成功生成的 `reviews/*.json`。确认前可在本地检查补丁，确认后对照审查报告的 tree 与目标提交的 Git 树。

以上记录可能含私聊内容、代码和测试数据，只保存在私有目录。若断电后状态停在复测或合并中，先核对报告、Git 日志和任务编号，避免再次执行结果未知的操作。审批失效、候选变化或基线更新后，需要重新核对并验收新候选。
