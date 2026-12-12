import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace as NS
from unittest import mock
from inbox import Inbox, history_command

from dev_bot import (
    BotApi, event_values,
    Command,
    DevBot,
    IncomingMessage,
    Store,
    find_task,
    parse_command,
    secure_read_json,
    task_id_of,
)


def row(record_id='rec1', task_id='COM-001', status='可执行', **extra):
    return {'record_id': record_id, 'fields': {
        '任务ID': task_id,
        '任务名称': '商城任务',
        '状态': status,
        '需求说明': '完成一个小功能',
        '验收条件': '测试通过',
        '输入版本': 1,
        '技术配置': 'default',
        **extra,
    }}


class FakeApi:
    def __init__(self, rows=None):
        self.rows = rows or [row()]
        self.sent = []
        self.cards = []
        self.updates = []
        self.base = 'base'
        self.table = 'table'

    def records(self):
        return self.rows

    def get(self, record_id):
        return next(x for x in self.rows if x['record_id'] == record_id)

    def put(self, record_id, fields):
        target = self.get(record_id)
        target['fields'].update(fields)
        self.updates.append((record_id, fields))

    def send_text(self, chat_id, message):
        self.sent.append((chat_id, message))

    def upload_image(self, path):
        return 'img-key'

    def send_card(self,dest,kind,title,body,url,img,key):
        self.cards.append((dest,kind,title,body,url,img,key))
        self.sent.append((dest,body))


def incoming(sender='owner', chat='group', chat_type='group', content='帮助', event='evt1', mentioned=True):
    return IncomingMessage(event, chat, chat_type, sender, 'text',
                           json.dumps({'text': content}, ensure_ascii=False), mentioned)


class CommandTests(unittest.TestCase):
    def test_only_owner_in_bound_group_mentioning_this_bot(self):
        bound = dict(ownerOpenId='u',chatId='g',botOpenId='bot')
        sender = NS(sender_id=NS(open_id='u'),sender_type='user')
        at = NS(id=NS(open_id='bot'),key='@_user_1')
        msg = NS(mentions=[at],message_id='m',message_type='text',chat_id='g',chat_type='group',
                 content=json.dumps({'text':'@_user_1 开发 BOT-001'}))
        data = NS(header=NS(app_id='app'),event=NS(message=msg,sender=sender))
        self.assertTrue(event_values(data,bound,'app').mentioned)
        for obj,key,value in [(sender.sender_id,'open_id','someone'),(msg,'chat_id','elsewhere'),
                              (msg,'chat_type','p2p'),(at.id,'open_id','otherbot'),(msg,'mentions',[]),
                              (msg,'mentions',[at,at]),(sender,'sender_type','app'),(data.header,'app_id','other'),
                              (msg,'content','{"text":"开发 BOT-001"}')]:
            with mock.patch.object(obj,key,value):
                self.assertIsNone(event_values(data,bound,'app'))

    def test_no_ambiguous_assignment(self):
        self.assertNotEqual(parse_command('不要开发 BOT-001').name,'develop')
        self.assertNotEqual(parse_command('开发 BOT-001 和 BOT-002').name,'develop')
        self.assertIsNone(find_task([row(),row('rec2')],'COM-001'))

    def test_simple_board(self):
        api = BotApi.__new__(BotApi)
        api.executor_id = 'test'
        api.client = mock.Mock()
        record = {'record_id':'rec1','fields':{'任务名称':'[BOT-001] 测试','状态':'待办'}}
        f = api.adapt(record)['fields']
        self.assertEqual((f['任务ID'],f['状态']),('BOT-001','可执行'))
        api.put('rec1',{'执行ID':'devbot-'+'a'*32,'执行结果':'领取','状态':'开发中'})
        record['fields'].update(api.client.put.call_args.args[1])
        self.assertEqual(record['fields']['状态'],'进行中')
        self.assertEqual(api.adapt(record)['fields']['输入版本'],f['输入版本'])
        record['fields']['需求说明']='变更'
        self.assertNotEqual(api.adapt(record)['fields']['输入版本'],f['输入版本'])

    def test_flexible_commands(self):
        self.assertEqual(parse_command('@bot 获取任务'), Command('list'))
        self.assertEqual(parse_command('开始开发 COM-001'), Command('develop', 'COM-001'))
        self.assertEqual(parse_command('看下 COM-001 的状态'), Command('status', 'COM-001'))
        self.assertEqual(parse_command('查看任务 COM-001'), Command('detail', 'COM-001'))

    def test_exact_task_lookup(self):
        rows = [row(task_id='COM-001'), row('rec2', 'COM-002')]
        self.assertEqual(task_id_of(find_task(rows, 'com-002')), 'COM-002')
        self.assertIsNone(find_task(rows, 'COM-003'))


class AuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.binding = root / 'binding.json'
        self.binding.write_text(json.dumps({'ownerOpenId': 'owner', 'chatId': 'group'}))
        self.binding.chmod(0o600)
        self.config = {
            'bindingFile': str(self.binding),
            'groupCompletionCard': True,
            'stateDir': str(root / 'state'),
            'dispatchEnabled': False,
            'workspace': str(root),
            'expectedBranch': 'dev',
            'executorId': 'devbot',
            'feishuBinding': {'baseId': 'base', 'tableId': 'table'},
            'profiles': {'default': {'allowedPaths': ['src/**'], 'checks': []}},
        }
        self.api = FakeApi()
        self.store = Store(root / 'state.sqlite')
        self.bot = DevBot(self.config, self.api, self.store, background=lambda *args: None)

    def tearDown(self):
        self.tmp.cleanup()

    def test_private_queries_and_no_extra_group_receipts(self):
        for i,cmd in enumerate(['帮助','可执行任务','查看任务 COM-001','状态 COM-001','开发 COM-001']):
            self.bot.handle(incoming(content=cmd,event=str(i)))
        self.assertTrue(self.api.cards)
        for dest,kind,title,body,url,img,key in self.api.cards:
            self.assertEqual((dest,kind),('owner','open_id'))
            self.assertNotIn('https://',body)
        for _ in range(2):
            self.bot.receipt('group','COM-001','rec1','test-run','checks OK',True,['preview'])
        self.assertEqual([x[1] for x in self.api.cards[-2:]],['chat_id','open_id'])
        self.assertEqual(sum(x[1]=='chat_id' for x in self.api.cards),1)
        self.bot.receipt('group','COM-002','rec2','error-run','failed',False,[])
        self.assertEqual(self.api.cards[-1][1],'open_id')

    def test_card_link_only_in_button(self):
        api = BotApi.__new__(BotApi)
        api.client = mock.Mock()
        link='https://example.feishu.cn/base/test?table=test&record=rec1'
        api.send_card('group','chat_id','CocoClaw｜验收','待确认',link,'preview','unique')
        method,path,payload=api.client.request.call_args.args
        self.assertEqual(payload['msg_type'],'interactive')
        self.assertEqual(payload['uuid'],'unique')
        parts=json.loads(payload['content'])['body']['elements']
        self.assertEqual(parts[-1]['behaviors'][0]['default_url'],link)
        self.assertEqual([p['tag'] for p in parts],['div','img','button'])
        self.assertNotIn(link,json.dumps(parts[:-1]))

    def test_inbox_restart_and_cross_source_dedup(self):
        self.config['dispatchEnabled']=True
        inbox=Inbox(self.bot,parse_command)
        self.assertTrue(inbox.accept('same','开发 COM-001'))
        self.assertEqual(self.api.updates,[])
        schedule=[]
        new=DevBot(self.config,self.api,Store(self.store.path),background=lambda *args:schedule.append(args))
        new._assert_workspace_ready=lambda:None
        restart=Inbox(new,parse_command)
        self.assertFalse(restart.accept('same','开发 COM-001',history=True))
        restart.accept('again','开始开发 COM-001')
        self.assertTrue(restart.drain_one())
        self.assertTrue(restart.drain_one())
        self.assertFalse(restart.drain_one())
        self.assertEqual(len(schedule),1)
        self.assertEqual(len(self.api.cards),1)
        self.assertEqual(self.api.cards[0][0],'owner')

    def test_history_safe_recovery_after_page_failure(self):
        binding={'ownerOpenId':'owner','chatId':'group','botOpenId':'bot'}
        self.binding.write_text(json.dumps(binding))
        msg=dict(sender={'id':'owner','sender_type':'user'},chat_id='group',msg_type='text',
                 mentions=[{'key':'@_user_1','id':'bot'}],message_id='m1',create_time='125000',
                 body={'content':json.dumps({'text':'@_user_1 开发 COM-001'})})
        self.assertEqual(history_command(dict(msg,updated=True,update_time='125121'),binding),
                         '开发 COM-001')
        for bad in [dict(deleted=True),dict(updated=True),dict(updated=True,update_time='130000'),
                    dict(edited=True),dict(chat_id='other'),dict(mentions=[]),
                    dict(sender={'id':'other','sender_type':'user'}),dict(mentions=[{'key':'@_user_1','id':'other'}])]:
            self.assertFalse(history_command({**msg,**bad},binding))
        self.api.client=mock.Mock()
        with mock.patch('inbox.time.time',return_value=100):
            inbox=Inbox(self.bot,parse_command)
        inbox.scan()
        self.api.client.request.assert_not_called()
        self.config['historyRecovery']=True
        first={'data':dict(items=[msg],has_more=True,page_token='next')}
        second={'data':dict(items=[dict(msg,message_id='other',deleted=True)],has_more=False)}
        self.api.client.request.side_effect=[first,RuntimeError('network'),first,second]
        with mock.patch('inbox.time.time',return_value=400):
            with self.assertRaises(RuntimeError):
                inbox.scan()
            inbox.scan()
        self.assertEqual(self.api.client.request.call_args_list[0],self.api.client.request.call_args_list[2])
        self.assertTrue(inbox.drain_one())
        self.assertFalse(inbox.drain_one())
        self.assertEqual(len(self.api.cards),1)

    def test_only_bound_owner_and_chat_receive_replies(self):
        self.assertFalse(self.bot.handle(incoming(sender='other', event='evt-other')))
        self.assertFalse(self.bot.handle(incoming(chat='other-group', event='evt-chat')))
        self.assertEqual(self.api.sent, [])
        self.assertTrue(self.bot.handle(incoming(event='evt-owner')))
        self.assertIn('仅绑定用户可触发', self.api.sent[-1][1])

    def test_group_message_without_at_is_ignored(self):
        self.assertFalse(self.bot.handle(incoming(content='开发 COM-001', event='evt-no-at', mentioned=False)))
        self.assertEqual(self.api.sent, [])

    def test_event_deduplication(self):
        message = incoming(event='same-event')
        self.assertTrue(self.bot.handle(message))
        self.assertFalse(self.bot.handle(message))

    def test_dispatch_stays_disabled_until_setup_complete(self):
        self.assertTrue(self.bot.handle(incoming(content='开发 COM-001', event='evt-dev')))
        self.assertIn('尚未启用派单', self.api.sent[-1][1])
        self.assertEqual(self.api.updates, [])

    def test_enabled_dispatch_freezes_existing_task_and_schedules_one_run(self):
        scheduled = []
        self.config['dispatchEnabled'] = True
        bot = DevBot(self.config, self.api, self.store,
                     background=lambda target, *args: scheduled.append((target, args)))
        bot._assert_workspace_ready = lambda: None
        self.assertTrue(bot.handle(incoming(content='开发 COM-001', event='evt-enabled')))
        self.assertEqual(len(scheduled), 1)
        fields = self.api.rows[0]['fields']
        self.assertEqual(fields['状态'], '开发中')
        self.assertEqual(fields['执行器'], 'devbot')
        self.assertTrue(fields['执行ID'].startswith('devbot-'))
        self.assertEqual(self.store.latest_job('COM-001')['phase'], 'running')

    def test_workspace_preflight_error_is_replied_without_claiming_task(self):
        self.config['dispatchEnabled'] = True
        bot = DevBot(self.config, self.api, self.store, background=lambda *args: None)
        bot._assert_workspace_ready = lambda: (_ for _ in ()).throw(RuntimeError('工程必须位于 dev 分支'))
        self.assertTrue(bot.handle(incoming(content='开发 COM-001', event='evt-preflight')))
        self.assertIn('工程必须位于 dev 分支', self.api.sent[-1][1])
        self.assertEqual(self.api.updates, [])

    def test_claim_retry_after_permission_repair_reuses_original_run(self):
        scheduled = []
        bot = DevBot({**self.config, 'dispatchEnabled':True}, self.api, self.store,
                     background=lambda *args:scheduled.append(args))
        bot._assert_workspace_ready = lambda:None
        with mock.patch.object(self.api,'put',side_effect=RuntimeError('403')):
            with self.assertRaises(RuntimeError):
                bot.handle(incoming(content='开发 COM-001',event='evt-403'))
        job = self.store.latest_job('COM-001')
        self.assertEqual(job['phase'],'queued')
        self.assertFalse(scheduled)
        bot.handle(incoming(content='开发 COM-001',event='evt-retry'))
        self.assertEqual(len(scheduled),1)
        self.assertEqual(scheduled[0][-1],job['run_id'])

    def test_claim_write_response_lost_does_not_repeat_the_write(self):
        schedule=[]
        bot=DevBot({**self.config,'dispatchEnabled':True},self.api,self.store,
                   background=lambda *args:schedule.append(args))
        bot._assert_workspace_ready=lambda:None
        put=self.api.put
        def timeout_after_write(rid,fields):
            put(rid,fields)
            raise RuntimeError('response lost')
        with mock.patch.object(self.api,'put',side_effect=timeout_after_write):
            with self.assertRaises(RuntimeError):
                bot.process('develop','COM-001')
        bot.process('develop','COM-001')
        bot.process('develop','COM-001')
        self.assertEqual(len(self.api.updates),1)
        self.assertEqual(len(schedule),1)

    def test_new_requirement_stops_candidate_before_launch(self):
        scheduled = []
        bot = DevBot({**self.config,'dispatchEnabled':True},self.api,self.store,
                     background=lambda *args:scheduled.append(args))
        bot._assert_workspace_ready = lambda:None
        bot.handle(incoming(content='开发 COM-001',event='evt-edit'))
        self.api.rows[0]['fields']=dict(self.api.rows[0]['fields'],需求说明='新要求')
        fn,*args=scheduled[0]
        with mock.patch('dev_bot.CocoClawExecutor') as executor:
            fn(*args)
            executor.assert_not_called()
        self.assertEqual(self.store.latest_job('COM-001')['phase'],'stale')

    def test_same_task_version_is_not_dispatched_twice(self):
        self.config['dispatchEnabled'] = True
        scheduled = []
        bot = DevBot(self.config, self.api, self.store,
                     background=lambda target, *args: scheduled.append((target, args)))
        bot._assert_workspace_ready = lambda: None
        self.assertTrue(bot.handle(incoming(content='开发 COM-001', event='evt-first')))
        self.api.rows[0]['fields']['状态'] = '可执行'
        self.assertTrue(bot.handle(incoming(content='开发 COM-001', event='evt-second')))
        self.assertEqual(len(scheduled), 1)
        self.assertEqual(len(self.api.sent),1)
        self.assertEqual(self.api.sent[0][0],'owner')


class ExecutionTests(unittest.TestCase):
    def test_successful_candidate_runs_visual_gate_and_writes_back_screenshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binding = root / 'binding.json'
            binding.write_text(json.dumps({'ownerOpenId': 'owner', 'chatId': 'group'}))
            binding.chmod(0o600)
            workspace = root / 'candidate'
            (workspace / 'artifacts').mkdir(parents=True)
            (workspace / 'artifacts' / 'admin.png').write_bytes(b'png')
            api = FakeApi([row(status='开发中', 执行器='devbot', 执行ID='run-1')])
            config = {
                'bindingFile': str(binding), 'groupCompletionCard': True,
                'stateDir': str(root / 'state'), 'workspace': str(root),
                'expectedBranch': 'dev', 'executorId': 'devbot', 'dispatchEnabled': True,
                'checkTimeoutSeconds': 30, 'toolPath': '/usr/bin:/bin',
                'feishuBinding': {'baseId': 'base', 'tableId': 'table'},
                'profiles': {'default': {
                    'allowedPaths': ['src/**'], 'checks': [],
                    'visualCheck': ['pnpm', 'test:web'], 'evidenceGlobs': ['artifacts/*.png'],
                }},
            }
            store = Store(root / 'state.sqlite')
            store.create_job('COM-001', 1, 'rec1', 'fingerprint', 'run-1')
            bot = DevBot(config, api, store)
            fake_result = {
                'ok': True, 'reason': '固定检查通过', 'checks': [],
                'changed': ['src/feature.ts'], 'workspace': str(workspace),
            }
            bot._assert_workspace_ready = lambda: None
            executor = mock.Mock()
            executor.execute.return_value = fake_result
            with mock.patch('dev_bot.CocoClawExecutor', return_value=executor), \
                    mock.patch('dev_bot.command', return_value={
                        'command': ['pnpm', 'test:web'], 'exitCode': 0, 'seconds': 1, 'log': 'visual.log',
                    }):
                bot._run('group', 'rec1', api.rows[0]['fields'].copy(), 'default', 'run-1')
            self.assertEqual(api.rows[0]['fields']['状态'], '待审查')
            self.assertIn('Web E2E：exit 0', api.rows[0]['fields']['执行结果'])
            group=[c for c in api.cards if c[1]=='chat_id']
            self.assertEqual(len(group),1)
            self.assertEqual(group[0][5],'img-key')
            self.assertEqual(api.cards[-1][0],'owner')
            self.assertEqual(store.latest_job('COM-001')['phase'], '待审查')


if __name__ == '__main__':
    unittest.main()
