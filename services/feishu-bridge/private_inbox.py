"""Optional private-chat inbox: owner p2p text, local preview, confirm-then-dispatch."""

from __future__ import annotations

from contextlib import closing
from dataclasses import dataclass
import hashlib
import json
import re
import secrets
import time

from pathlib import Path

from inbox import Inbox, scope
from local_board import PrivateBoardApi, require_local_config
from worker import text

from dev_bot import BotApi, DevBot, IncomingMessage, Store, strip_mentions, task_id_of

DRAFT_RE = re.compile(r'^D[A-F0-9]{12}$')
TASK_RE = re.compile(r'^DV-D[A-F0-9]{12}$')
CONFIRM_DEV = re.compile(r'^确认开发 (D[A-F0-9]{12})$')
CONFIRM_MERGE = re.compile(r'^确认合并 (DV-D[A-F0-9]{12}) ([A-F0-9]{12})$')
TASK_FIND = re.compile(r'\b(DV-D[A-F0-9]{12})\b')
SECRET = re.compile(r'(?i)((?:secret|token|password|app_secret|bearer)\s*[:=]\s*)\S+')
MAX_LIST = 8
DEFAULT_ACCEPT = '按需求完成并自测通过'


@dataclass(frozen=True)
class PrivateCommand:
    name: str
    task_id: str = ''
    payload: str = ''


def require_private_config(config: dict) -> None:
    require_local_config(config)
    identity = config.get('identity') if isinstance(config.get('identity'), dict) else {}
    binding = config.get('feishuBinding') if isinstance(config.get('feishuBinding'), dict) else {}
    if config.get('privateTaskStore') != 'local':
        raise RuntimeError('privateOnly 必须启用 privateTaskStore=local')
    if not identity.get('ownerOpenId') or not identity.get('botOpenId'):
        raise RuntimeError('privateOnly 需要 identity.ownerOpenId 与 botOpenId')
    if identity.get('chatId') != '':
        raise RuntimeError('privateOnly 要求 identity.chatId 为空')
    if binding.get('baseId') != 'local' or binding.get('tableId') != 'local':
        raise RuntimeError('privateOnly 要求 feishuBinding.baseId/tableId 为 local')
    if config.get('groupCompletionCard') is not False or config.get('historyRecovery') is not False:
        raise RuntimeError('privateOnly 必须关闭 groupCompletionCard 与 historyRecovery')
    if 'default' not in (config.get('profiles') or {}):
        raise RuntimeError('缺少 default 配置')


def redact(value: str) -> str:
    return SECRET.sub(r'\1[已忽略]', value or '')


def parse_private(value: str) -> PrivateCommand:
    value = re.sub(r'\s+', ' ', (value or '').strip())
    if not value or len(value) > 4000 or SECRET.search(value):
        return PrivateCommand('unknown')
    merge = CONFIRM_MERGE.fullmatch(value)
    if merge:
        return PrivateCommand('approve', merge.group(1), merge.group(2))
    confirm = CONFIRM_DEV.fullmatch(value)
    if confirm:
        return PrivateCommand('confirm', confirm.group(1))
    lowered = value.lower()
    if lowered in {'帮助', 'help', '怎么用', '指令'}:
        return PrivateCommand('help')
    if value in {'取消预览', '取消'} or value.startswith('取消预览'):
        return PrivateCommand('cancel')
    if value in {'私人看板', '看板', '任务列表', '有哪些任务'}:
        return PrivateCommand('list')
    found = TASK_FIND.search(value.upper())
    task_id = found.group(1) if found else ''
    if task_id and any(word in value for word in ('运行状态', '执行状态', '进度', '状态')):
        return PrivateCommand('status', task_id)
    if task_id and any(word in value for word in ('查看任务', '任务详情', '查看', '详情')):
        return PrivateCommand('detail', task_id)
    if value.startswith('确认') or '确认合并' in value or '确认开发' in value:
        return PrivateCommand('unknown')
    return PrivateCommand('preview', payload=value)


def split_requirement(raw: str) -> tuple[str, str, str]:
    body = redact(raw)
    acceptance = DEFAULT_ACCEPT
    if '验收：' in body:
        left, right = body.split('验收：', 1)
        body = left.strip() or body
        acceptance = right.strip() or DEFAULT_ACCEPT
    title = body.splitlines()[0].strip()[:40] if body else '未命名任务'
    return title or '未命名任务', body, acceptance


def help_message() -> str:
    return (
        '开发助手｜私人聊天\n'
        '- 直接发送需求，可附「验收：」\n'
        '- 确认开发 D+12位大写十六进制\n'
        '- 私人看板\n'
        '- 查看任务 DV-D...\n'
        '- 状态 DV-D...\n'
        '- 取消预览\n'
        '- 确认合并 DV-D+12位大写十六进制 +12位大写十六进制\n'
        '仅本人私聊可触发。未确认前只保存本地预览。'
    )


def private_event(data, binding, app_id) -> IncomingMessage | None:
    try:
        message = data.event.message
        sender = data.event.sender.sender_id
        if (
            data.header.app_id != app_id
            or data.event.sender.sender_type != 'user'
            or not binding.get('ownerOpenId')
            or sender.open_id != binding['ownerOpenId']
            or message.chat_type != 'p2p'
            or message.message_type != 'text'
            or not message.message_id
        ):
            return None
        body = json.loads(message.content)['text']
        if not isinstance(body, str):
            return None
        body = strip_mentions(body)
    except (AttributeError, KeyError, TypeError, ValueError):
        return None
    if not body:
        return None
    return IncomingMessage(
        event_id=message.message_id,
        chat_id=message.chat_id or '',
        chat_type='p2p',
        sender_open_id=sender.open_id,
        message_type='text',
        content=json.dumps({'text': body}, ensure_ascii=False),
        mentioned=False,
    )


class OwnerMessenger:
    def __init__(self, api: BotApi, owner: str):
        self._api = api
        self.client = api.client
        self.owner = owner

    def send_card(self, recipient, kind, title, body, url, image_key, delivery_id):
        if kind != 'open_id' or recipient != self.owner:
            raise ValueError('私聊只发给本人')
        return self._api.send_card(self.owner, 'open_id', title, body, '', '', delivery_id)

    def send_text(self, chat_id: str, message: str) -> None:
        if chat_id not in {self.owner, ''}:
            raise ValueError('私聊只发给本人')
        key = hashlib.sha256(message.encode()).hexdigest()[:32]
        self.send_card(self.owner, 'open_id', 'CocoClaw｜开发助手', message[:2000], '', '', key)


class PrivateBot(DevBot):
    def __init__(self, config, api, store, background=None):
        super().__init__(config, api, store, background)
        self.base_url = ''

    def binding(self) -> dict:
        return self.config.get('identity') or super().binding()

    def session(self) -> str:
        return hashlib.sha256(
            ('p2p|' + (self.binding().get('ownerOpenId') or '')).encode()
        ).hexdigest()

    def deliver(self, kind, key, title, body, record_id='', image_key=''):
        return super().deliver('open_id', key, title, body, '', '')

    def receipt(self, chat_id, task_id, record_id, run_id, summary, ok, screenshots):
        if not ok:
            self.private(
                f'{task_id} 执行未通过，请查看本地记录。\n' + summary, '', run_id + '-error'
            )
            return
        self.deliver(
            'open_id',
            run_id + '-review',
            f'CocoClaw｜{task_id} 请验收',
            '结果已保存至私人任务卡。\n' + summary,
        )

    def handle(self, message: IncomingMessage) -> bool:
        binding = self.binding()
        if (
            message.message_type != 'text'
            or message.sender_open_id != binding.get('ownerOpenId')
            or message.chat_type != 'p2p'
            or not self.store.claim_event(message.event_id)
        ):
            return False
        query = strip_mentions(json.loads(message.content).get('text', ''))
        cmd = parse_private(query)
        return self.process(cmd.name, cmd.task_id, cmd.payload or query)

    def process(self, name, task_id, payload=''):
        if name in {'help', 'unknown'}:
            self.private(
                help_message()
                if name == 'help'
                else '无法识别该确认或指令。请使用帮助中的精确格式，未知确认不会启动开发。'
            )
            return True
        if name == 'preview':
            return self._preview(payload or task_id)
        if name == 'cancel':
            return self._cancel()
        if name == 'confirm':
            return self._confirm(task_id)
        if name == 'approve':
            return self._approve(task_id, payload)
        if name == 'list':
            return self._list()
        if name in {'detail', 'status'}:
            return self._show(name, task_id)
        self.private(help_message())
        return True

    def _ensure_preview_table(self, db):
        db.execute(
            '''CREATE TABLE IF NOT EXISTS private_preview (
            session TEXT PRIMARY KEY, draft_id TEXT NOT NULL, digest TEXT NOT NULL,
            title TEXT NOT NULL, body TEXT NOT NULL, acceptance TEXT NOT NULL,
            created REAL NOT NULL, status TEXT NOT NULL)'''
        )
        db.execute(
            '''CREATE TABLE IF NOT EXISTS private_payload (
            id TEXT PRIMARY KEY, payload TEXT NOT NULL)'''
        )

    def _preview_row(self):
        with closing(self.store.connect()) as db, db:
            self._ensure_preview_table(db)
            return db.execute(
                'SELECT * FROM private_preview WHERE session=?', (self.session(),)
            ).fetchone()

    def _save_preview(self, draft_id, digest, title, body, acceptance, status='pending'):
        with closing(self.store.connect()) as db, db:
            self._ensure_preview_table(db)
            db.execute(
                '''INSERT INTO private_preview(session,draft_id,digest,title,body,acceptance,created,status)
                   VALUES(?,?,?,?,?,?,?,?)
                   ON CONFLICT(session) DO UPDATE SET draft_id=excluded.draft_id, digest=excluded.digest,
                   title=excluded.title, body=excluded.body, acceptance=excluded.acceptance,
                   created=excluded.created, status=excluded.status''',
                (self.session(), draft_id, digest, title, body, acceptance, time.time(), status),
            )

    def _preview(self, raw: str) -> bool:
        title, body, acceptance = split_requirement(raw)
        if len(body) > 500 or len(acceptance) > 500:
            self.private("需求和验收各限 500 字，请拆分后再发送。")
            return True
        if not body:
            self.private('请发送需要处理的需求。')
            return True
        digest = hashlib.sha256((body + '\n' + acceptance).encode()).hexdigest()
        current = self._preview_row()
        if (
            current
            and current['digest'] == digest
            and current['status'] == 'pending'
            and current['created'] + 86400 > time.time()
        ):
            draft_id = current['draft_id']
        else:
            draft_id = 'D' + secrets.token_hex(6).upper()
            self._save_preview(draft_id, digest, title, body, acceptance)
        self.private(
            f'本地预览｜{draft_id}\n需求：{body[:500]}\n验收：{acceptance[:500]}\n'
            f'确认后回复：确认开发 {draft_id}\n取消：取消预览',
            key='preview-' + draft_id,
        )
        return True

    def _cancel(self) -> bool:
        current = self._preview_row()
        if current and current['status'] == 'pending':
            self._save_preview(
                current['draft_id'],
                current['digest'],
                current['title'],
                current['body'],
                current['acceptance'],
                'cancelled',
            )
            self.private('已取消本地预览。')
        else:
            self.private('当前没有待确认预览。')
        return True

    def _confirm(self, draft_id: str) -> bool:
        if not DRAFT_RE.fullmatch(draft_id or ''):
            self.private('确认格式无效，不会启动开发。')
            return True
        current = self._preview_row()
        if (
            not current
            or current['created'] + 86400 <= time.time()
            or current['draft_id'] != draft_id
            or current['status'] not in {'pending', 'confirmed'}
        ):
            self.private('没有匹配的本地预览，请先发送需求并核对预览编号。')
            return True
        if current['status'] == 'confirmed' and self.store.latest_job('DV-' + draft_id):
            return self._show('status', 'DV-' + draft_id)
        row = self.api.ensure_task(
            draft_id, current['title'], current['body'], current['acceptance']
        )
        self._save_preview(
            draft_id,
            current['digest'],
            current['title'],
            current['body'],
            current['acceptance'],
            'confirmed',
        )
        return self._dispatch(self.binding().get('chatId', ''), row)

    def _approve(self, task_id: str, code: str) -> bool:
        if not TASK_RE.fullmatch(task_id or '') or not re.fullmatch(r'[A-F0-9]{12}', code or ''):
            self.private('确认合并格式无效。')
            return True
        try:
            import private_review

            message = private_review.approve(self, task_id, code)
        except Exception as exc:
            message = '合并确认未完成：' + (
                str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
            )
        self.private(text(message) or '已收到合并确认。')
        return True

    def _list(self) -> bool:
        rows = self.api.records()
        lines = [f'私人看板｜共 {len(rows)} 项']
        for row in rows[:MAX_LIST]:
            fields = row['fields']
            lines.append(
                f'- {task_id_of(row)}｜{text(fields.get("任务名称")) or "未命名"}｜'
                f'{text(fields.get("状态")) or "未标记"}'
            )
        if len(rows) > MAX_LIST:
            lines.append(f'另有 {len(rows) - MAX_LIST} 项。')
        self.private('\n'.join(lines) if rows else '私人看板暂无任务。')
        return True

    def _show(self, name: str, task_id: str) -> bool:
        rows = self.api.records()
        matches = [row for row in rows if task_id_of(row) == task_id]
        if len(matches) != 1:
            self.private(f'没有找到唯一任务 {task_id}')
            return True
        row = matches[0]
        fields = row['fields']
        job = self.store.latest_job(task_id)
        phase = job['phase'] if job else '尚未由本助手执行'
        result = text(fields.get('执行结果')).strip()
        parts = [
            f'{task_id}｜{text(fields.get("任务名称")) or "未命名任务"}',
            f'状态：{text(fields.get("状态")) or "未标记"}',
            '需求：' + (re.sub(r'\s+', ' ', text(fields.get("需求说明"))).strip()[:500] or '无'),
            '验收：' + (re.sub(r'\s+', ' ', text(fields.get("验收条件"))).strip()[:500] or '无'),
        ]
        if name == 'status':
            parts.append('本地阶段：' + phase)
        if result:
            parts.append('执行结果：\n' + result[:1500])
        self.private('\n'.join(parts))
        return True


class PrivateInbox(Inbox):
    def __init__(self, bot, parse=parse_private):
        super().__init__(bot, parse)
        with closing(self.connect()) as db, db:
            db.execute(
                'CREATE TABLE IF NOT EXISTS private_payload (id TEXT PRIMARY KEY, payload TEXT NOT NULL)'
            )

    def accept(self, message_id, value, history=False):
        if history or not message_id or self.scope != scope(self.bot.binding()):
            return False
        cmd = self.parse(value)
        with closing(self.connect()) as db, db:
            now = time.time()
            if not db.execute(
                'INSERT OR IGNORE INTO events VALUES(?,?)', (message_id, now)
            ).rowcount:
                return False
            db.execute(
                'INSERT INTO inbox(id,binding,cmd,task,created) VALUES(?,?,?,?,?)',
                (message_id, self.scope, cmd.name, cmd.task_id, now),
            )
            db.execute(
                'INSERT OR REPLACE INTO private_payload(id,payload) VALUES(?,?)',
                (message_id, redact(cmd.payload)),
            )
        self.notify.set()
        return True

    def drain_one(self):
        with closing(self.connect()) as db:
            row = db.execute(
                'SELECT * FROM inbox WHERE binding=? AND next_try<=? ORDER BY created LIMIT 1',
                (self.scope, time.time()),
            ).fetchone()
        if not row or self.scope != scope(self.bot.binding()):
            return False
        with closing(self.connect()) as db:
            saved = db.execute(
                'SELECT payload FROM private_payload WHERE id=?', (row['id'],)
            ).fetchone()
        payload = saved['payload'] if saved else ''
        try:
            self.bot.process(row['cmd'], row['task'], payload)
        except Exception as err:
            n = row['attempts'] + 1
            print('inbox retry', n, type(err).__name__, flush=True)
            if n < 12 or isinstance(err, RuntimeError) and '网络错误' in str(err):
                with closing(self.connect()) as db, db:
                    db.execute(
                        'UPDATE inbox SET attempts=?,next_try=? WHERE id=?',
                        (n, time.time() + min(300, 5 * 2 ** min(6, n)), row['id']),
                    )
                return True
            self.bot.private('指令处理失败，请稍后重试。', key=row['id'])
        with closing(self.connect()) as db, db:
            db.execute('DELETE FROM inbox WHERE id=?', (row['id'],))
            db.execute('DELETE FROM private_payload WHERE id=?', (row['id'],))
        return True

    def scan(self):
        return


def build_private_runtime(config: dict):
    require_private_config(config)
    env = config['credentials']
    owner = config['identity']['ownerOpenId']
    messenger = OwnerMessenger(BotApi(env, config['feishuBinding'], config['executorId']), owner)
    api = PrivateBoardApi(config, messenger, lambda: config.get('identity') or {})
    store = Store(Path(config['stateDir']) / 'dev-bot.sqlite')
    return api, store, PrivateBot(config, api, store)


def doctor_private(config: dict) -> None:
    api, _, bot = build_private_runtime(config)
    bot._assert_workspace_ready()
    rows = api.records()
    known = {
        '可执行',
        '开发中',
        '待审查',
        '阻塞',
        '已验收',
        '已取消',
        '复测中',
        '待确认合并',
        '本地合并中',
        '已合入本地dev',
    }
    if rows and any(text(row['fields'].get('状态')) not in known for row in rows):
        raise RuntimeError('私人看板状态无法识别')
    for skill in config.get('cococlawSkills', []):
        if not Path(skill['sourcePath']).is_file():
            raise RuntimeError('Skill 不存在：' + skill['logicalPath'])
    command = config.get('cococlawCommand') or []
    if command and not Path(command[0]).is_file():
        raise RuntimeError('开发工具可执行文件不存在')
    print(
        json.dumps(
            {
                'ok': True,
                'privateOnly': True,
                'dispatchEnabled': config.get('dispatchEnabled') is True,
                'records': len(rows),
                'binding': bool(
                    bot.binding().get('ownerOpenId')
                    and bot.binding().get('botOpenId')
                    and bot.binding().get('chatId') == ''
                ),
                'branch': config['expectedBranch'],
            },
            ensure_ascii=False,
        )
    )
