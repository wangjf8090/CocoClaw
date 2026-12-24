"""Private chat entry: fake transport, identity, duplicates, group isolation."""

import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace as NS
from unittest import mock

from local_board import PrivateBoardApi
from private_inbox import (
    PrivateBot,
    PrivateInbox,
    parse_private,
    private_event,
    require_private_config,
)
from dev_bot import Store, build_runtime


class FakeMessenger:
    local_only = True

    def __init__(self):
        self.client = mock.Mock()
        self.cards = []
        self.texts = []
        self.images = []
        self.board_calls = []

    def send_card(self, dest, kind, title, body, url, img, key):
        if kind != 'open_id' or url or img:
            raise AssertionError('private delivery must stay with owner and omit links/images')
        self.cards.append((dest, kind, title, body, url, img, key))

    def send_text(self, chat_id, message):
        self.texts.append((chat_id, message))

    def upload_image(self, path):
        self.images.append(path)
        raise RuntimeError('私聊模式禁止上传截图')


def config_for(root: Path, dispatch=False):
    identity = {'ownerOpenId': 'owner', 'botOpenId': 'bot', 'chatId': ''}
    return {
        'privateOnly': True,
        'privateTaskStore': 'local',
        'identity': identity,
        'stateDir': str(root / 'state'),
        'bindingFile': str(root / 'binding.json'),
        'dispatchEnabled': dispatch,
        'workspace': str(root / 'workspace'),
        'expectedBranch': 'dev',
        'executorId': 'devbot',
        'groupCompletionCard': False,
        'historyRecovery': False,
        'feishuBinding': {'baseId': 'local', 'tableId': 'local'},
        'profiles': {'default': {'allowedPaths': ['src/**'], 'checks': []}},
        'credentials': {'FEISHU_APP_ID': 'app', 'FEISHU_APP_SECRET': 'fixture'},
    }


def event(
    content='做个登录页',
    sender='owner',
    chat_type='p2p',
    message_type='text',
    app_id='app',
    sender_type='user',
    message_id='m1',
    chat_id='p2p-chat',
):
    msg = NS(
        mentions=[],
        message_id=message_id,
        message_type=message_type,
        chat_id=chat_id,
        chat_type=chat_type,
        content=json.dumps({'text': content}, ensure_ascii=False),
    )
    return NS(
        header=NS(app_id=app_id),
        event=NS(message=msg, sender=NS(sender_type=sender_type, sender_id=NS(open_id=sender))),
    )


class PrivateInboxTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / 'workspace').mkdir()
        (self.root / 'state').mkdir()
        self.config = config_for(self.root)
        self.messenger = FakeMessenger()
        self.api = PrivateBoardApi(self.config, self.messenger, lambda: self.config['identity'])
        self.store = Store(self.root / 'state' / 'dev-bot.sqlite')
        self.bot = PrivateBot(self.config, self.api, self.store, background=lambda *args: None)
        self.inbox = PrivateInbox(self.bot)

    def tearDown(self):
        self.tmp.cleanup()

    def drain(self, message_id, value):
        self.assertTrue(self.inbox.accept(message_id, value))
        self.assertTrue(self.inbox.drain_one())
        self.assertFalse(self.inbox.drain_one())

    def last_body(self):
        self.assertTrue(self.messenger.cards)
        dest, kind, title, body, url, img, key = self.messenger.cards[-1]
        self.assertEqual((dest, kind, url, img), ('owner', 'open_id', '', ''))
        return body

    def test_private_config_and_runtime_stay_local(self):
        require_private_config(self.config)
        bad = dict(self.config, historyRecovery=True)
        with self.assertRaises(RuntimeError):
            require_private_config(bad)
        api, store, bot = build_runtime(self.config)
        self.assertIsInstance(api, PrivateBoardApi)
        self.assertIsInstance(bot, PrivateBot)
        self.assertEqual((api.base, api.table), ('local', 'local'))
        self.assertTrue(getattr(api, 'local_only', False))
        self.assertEqual(api.records(), [])

    def test_draft_id_and_input_must_match(self):
        key = 'D123456789ABC'
        original = self.api.ensure_task(key, 'one', 'body', 'check')
        self.assertEqual(original, self.api.ensure_task(key, 'one', 'body', 'check'))
        for draft in (key.lower(), key, '', 'not-an-id'):
            with self.assertRaises(RuntimeError):
                self.api.ensure_task(draft, 'two', 'other', 'check')
        self.assertEqual(self.api.records(), [original])

    def test_leaving_blocked_clears_flag(self):
        rid = self.api.ensure_task("D123456789ABC", "demo", "change", "check")["record_id"]
        self.api.put(rid, {"状态": "阻塞"})
        self.assertTrue(self.api.get(rid)["fields"]["阻塞"])
        self.api.put(rid, {"状态": "开发中"})
        self.assertFalse(self.api.get(rid)["fields"]["阻塞"])

    def test_blocked_ensure_task_replay_is_idempotent(self):
        key = 'D123456789ABC'
        original = self.api.ensure_task(key, 'one', 'body', 'check')
        rid = original['record_id']
        self.api.put(rid, {'状态': '阻塞'})
        blocked = self.api.get(rid)
        self.assertTrue(blocked['fields']['阻塞'])
        self.assertEqual(self.api.ensure_task(key, 'one', 'body', 'check'), blocked)
        self.assertTrue(self.api.get(rid)['fields']['阻塞'])

    def test_put_selects_inside_begin_immediate(self):
        rid = self.api.ensure_task('D123456789ABC', 'demo', 'change', 'check')['record_id']
        seen = []
        original = self.api.board.connect

        def connect():
            db = original()
            db.set_trace_callback(seen.append)
            return db

        with mock.patch.object(self.api.board, 'connect', side_effect=connect):
            self.api.put(rid, {'状态': '开发中'})
        begin = next(i for i, sql in enumerate(seen) if sql.strip().upper() == 'BEGIN IMMEDIATE')
        select = next(
            i
            for i, sql in enumerate(seen)
            if sql.strip().upper().startswith('SELECT') and 'FROM TASKS' in sql.upper()
        )
        commit = next(
            i for i, sql in enumerate(seen) if sql.strip().upper() in {'COMMIT', 'END'}
        )
        self.assertLess(begin, select)
        self.assertLess(select, commit)

    def test_identity_and_group_isolation(self):
        bound = self.config['identity']
        ok = private_event(event(), bound, 'app')
        self.assertIsNotNone(ok)
        self.assertEqual(ok.chat_type, 'p2p')
        for data in (
            event(sender='other'),
            event(chat_type='group'),
            event(app_id='other'),
            event(sender_type='app'),
            event(message_type='image'),
        ):
            self.assertIsNone(private_event(data, bound, 'app'))
        self.assertFalse(
            self.bot.handle(
                type(ok)('g1', 'group', 'group', 'owner', 'text', json.dumps({'text': '帮助'}))
            )
        )
        self.assertEqual(self.messenger.cards, [])

    def test_duplicate_messages_and_session_preview(self):
        received = private_event(
            event(content='做个登录页\n验收：能登录'), self.config['identity'], 'app'
        )
        self.assertTrue(self.inbox.accept(received.event_id, json.loads(received.content)['text']))
        self.assertFalse(self.inbox.accept(received.event_id, json.loads(received.content)['text']))
        self.assertTrue(self.inbox.drain_one())
        first = self.last_body()
        self.assertIn('本地预览', first)
        self.assertEqual(self.api.records(), [])
        self.drain('m2', '做个登录页\n验收：能登录')
        self.assertIn(first.splitlines()[0], self.last_body())
        self.assertEqual(len(self.api.records()), 0)

    def test_confirm_creates_one_card_and_dispatch_respects_flag(self):
        self.drain('p1', '做个登录页\n验收：能登录')
        draft_id = self.last_body().split('确认开发 ')[-1].splitlines()[0]
        self.assertEqual(parse_private('确认开发 ' + draft_id).name, 'confirm')
        self.drain('c1', '确认开发 ' + draft_id)
        rows = self.api.records()
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0]['fields']['任务ID'].startswith('DV-D'))
        self.assertIn('尚未启用派单', self.last_body())
        self.drain('c2', '确认开发 ' + draft_id)
        self.assertEqual(len(self.api.records()), 1)

    def test_unknown_confirm_does_not_start_development(self):
        self.drain('p1', '做个登录页')
        before = len(self.api.records())
        self.drain('u1', '确认一下这个需求')
        self.assertIn('不会启动开发', self.last_body())
        self.assertEqual(len(self.api.records()), before)
        self.assertEqual(parse_private('确认开发 dABCDEF123456').name, 'unknown')
        self.assertEqual(parse_private('确认合并 DV-DABCDEF123456 abcdef123456').name, 'unknown')

    def test_help_board_status_cancel_and_receipt(self):
        self.drain('h1', '帮助')
        self.assertIn('确认开发', self.last_body())
        self.drain('p1', '做个登录页\n验收：能登录')
        self.drain('x1', '取消预览')
        self.assertIn('已取消', self.last_body())
        self.bot.handle(
            type(private_event(event(message_id='x'), self.config['identity'], 'app'))(
                'x', 'p2p-chat', 'p2p', 'owner', 'text', json.dumps({'text': '做个登录页'}), False
            )
        )
        draft_id = [
            line.split()[-1] for line in self.last_body().splitlines() if '确认开发' in line
        ][0]
        self.config['dispatchEnabled'] = True
        scheduled = []
        self.bot.background = lambda target, *args: scheduled.append((target, args))
        self.bot._assert_workspace_ready = lambda: None
        self.drain('ok', '确认开发 ' + draft_id)
        self.assertEqual(len(scheduled), 1)
        task_id = self.api.records()[0]['fields']['任务ID']
        self.api.put(
            self.api.records()[0]['record_id'],
            {'状态': '待审查', '执行结果': 'Run demo\n请回复确认合并'},
        )
        self.drain('s1', '状态 ' + task_id)
        self.assertIn('执行结果', self.last_body())
        self.drain('d1', '查看任务 ' + task_id)
        self.assertIn(task_id, self.last_body())
        self.drain('l1', '私人看板')
        self.assertIn(task_id, self.last_body())
        self.bot.receipt(
            'p2p-chat', task_id, self.api.records()[0]['record_id'], 'run-1', 'ok', True, ['shot']
        )
        dest, kind, title, body, url, img, key = self.messenger.cards[-1]
        self.assertEqual((dest, kind, url, img), ('owner', 'open_id', '', ''))
        self.assertEqual(self.messenger.images, [])

    def test_exact_merge_command_calls_review(self):
        fake = mock.Mock()
        fake.approve.return_value = '已合并'
        with mock.patch.dict('sys.modules', {'private_review': fake}):
            self.drain('mrg', '确认合并 DV-DABCDEF123456 ABCDEF123456')
        fake.approve.assert_called_once()
        args = fake.approve.call_args[0]
        self.assertEqual(args[1:], ('DV-DABCDEF123456', 'ABCDEF123456'))
        self.assertIn('已合并', self.last_body())

    def test_history_scan_never_reads_messages(self):
        self.inbox.scan()
        self.messenger.client.request.assert_not_called()
        self.assertFalse(self.inbox.accept('hist', '做个登录页', history=True))


if __name__ == '__main__':
    unittest.main()
