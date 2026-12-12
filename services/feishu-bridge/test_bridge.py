"""Real Git + CLI + checks. No external API, model or chat traffic."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock
from types import SimpleNamespace as NS

from bridge import init, load_config, single_instance
from dev_bot import build_runtime, event_values, parse_command
from inbox import Inbox


class BridgeTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.home = self.root / 'config'
        self.repo = self.root / 'project'
        init(self.home)
        self.binding = self.home / 'binding.json'
        self.binding.write_text(json.dumps(dict(ownerOpenId='owner', chatId='group', botOpenId='bot')))
        self.creds = self.home / 'credentials.env'
        self.creds.write_text('FEISHU_APP_ID=example\nFEISHU_APP_SECRET=fixture\n')
        self.path = self.home / 'config.json'
        self.cfg = json.loads(self.path.read_text())
        self.cfg['feishuBinding'].update(baseId='base', tableId='table', fieldMap={'任务名称':'标题'})
        self.repo.mkdir()
        self.cfg.update(workspace=str(self.repo), dispatchEnabled=True, maxRepairRounds=0,
                        agent={'executable':'node','args':['-e', """
const fs = require('fs');
if (process.env.FEISHU_APP_SECRET || !fs.existsSync('TASK.md')) process.exit(10);
fs.writeFileSync('src/answer.js', 'module.exports = 42');
fs.writeFileSync('DELIVERY.md', 'answer');
"""]})
        self.cfg['profiles']['default']['checks'] = [['node', '-e',
            "if (require('./src/answer.js') !== 42) process.exit(1)"]]
        self.path.write_text(json.dumps(self.cfg))

    def test_non_destructive_init_lock_permissions_scope(self):
        init(self.home)
        state = load_config(self.home)['stateDir']
        self.binding.write_text(self.binding.read_text().replace('owner"', 'another"'))
        self.assertNotEqual(state, load_config(self.home)['stateDir'])
        with single_instance(self.home), self.assertRaises(RuntimeError), single_instance(self.home):
            self.fail('second worker ran')
        self.creds.chmod(0o644)
        with self.assertRaises(RuntimeError):
            load_config(self.home)

    def test_requires_explicit_booleans(self):
        self.cfg['dispatchEnabled'] = 'false'
        self.path.write_text(json.dumps(self.cfg))
        with self.assertRaises(ValueError):
            load_config(self.home)

    def test_end_to_end(self):
        def git(*args):
            return subprocess.check_output(['git', '-C', str(self.repo), *args], text=True)
        git('init', '-q')
        git('symbolic-ref', 'HEAD', 'refs/heads/dev')
        (self.repo / 'src').mkdir()
        (self.repo / 'src/answer.js').write_text('module.exports = 0')
        git('add', '.')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
        c = load_config(self.home)
        api, store, bot = build_runtime(c)
        bot.background = lambda fn, *args: fn(*args)
        row = dict(record_id='rec1', fields={'标题':'[ABC-101] Answer','状态':'待办',
                                            '需求说明':'Return 42','验收条件':'Equals 42'})
        states = []
        def request(method, path, body=None):
            if method == 'GET' and '/records?' in path:
                return {'data':{'items':[row]}}
            if path.endswith('/records/rec1'):
                if method == 'PUT':
                    row['fields'].update(body['fields'])
                    states.append(row['fields']['状态'])
                return {'data':{'record':row}}
            raise AssertionError(path)
        api.client.request = request
        api.send_card = Mock()
        msg = NS(mentions=[NS(id=NS(open_id='bot'), key='@_user_1')], message_id='m1',
                 message_type='text', chat_id='group', chat_type='group',
                 content=json.dumps({'text':'@_user_1 开发 ABC-101'}))
        evt = NS(header=NS(app_id='example'), event=NS(message=msg,
                 sender=NS(sender_type='user', sender_id=NS(open_id='owner'))))
        received = event_values(evt, c['identity'], 'example')
        inbox = Inbox(bot, parse_command)
        value = json.loads(received.content)['text']
        self.assertTrue(inbox.accept(received.event_id, value))
        inbox = Inbox(bot, parse_command)
        self.assertTrue(inbox.drain_one())
        self.assertFalse(inbox.accept('m1',value,history=True))
        self.assertTrue(inbox.accept('m2',value))
        inbox.drain_one()
        job = store.latest_job('ABC-101')
        folder = Path(c['stateDir']) / job['run_id']
        self.assertEqual(states, ['进行中','待确认'], str(job['result'])[:240] +
                         ''.join(p.read_text()[:500] for p in folder.glob('*.log')))
        result = json.loads((folder / 'result.json').read_text())
        self.assertEqual(result['checks'][0]['exitCode'], 0)
        self.assertIn('src/answer.js',result['changed'])
        self.assertEqual(git('status','--porcelain'),'')
        self.assertNotIn('node',row['fields']['执行结果'])
        self.assertEqual([call.args[1] for call in api.send_card.call_args_list], ['open_id','open_id'])
