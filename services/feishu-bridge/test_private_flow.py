"""Real CocoClaw CLI and local Git. No external agent, Feishu or remote Git calls."""

from pathlib import Path
import json
import os
import subprocess
import tempfile
import unittest
from unittest.mock import patch, Mock

from bridge import init, load_config
from dev_bot import build_runtime
from private_inbox import PrivateInbox
from test_web_retest import _spec, _report


class PrivateFlow(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(['git', '-C', self.project, *args], text=True).strip()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.home = root / 'state'
        self.project = root / 'project'
        self.project.mkdir()
        self.git('init', '-q')
        self.git('symbolic-ref', 'HEAD', 'refs/heads/dev')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.invalid')
        (self.project / 'src').mkdir()
        (self.project / 'src/item.js').write_text('module.exports = 0;\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        self.base = self.git('rev-parse', 'HEAD')
        self.git('update-ref', 'refs/remotes/origin/dev', self.base)
        init(self.home)
        (self.home / 'binding.json').write_text(
            json.dumps(dict(ownerOpenId='user', botOpenId='bot', chatId=''))
        )
        (self.home / 'credentials.env').write_text(
            'FEISHU_APP_ID=test\nFEISHU_APP_SECRET=fixture\n'
        )
        c = json.loads(Path(__file__).with_name('config.private.example.json').read_text())
        c.update(
            workspace=str(self.project),
            localDevWorktree=str(self.project),
            dispatchEnabled=True,
            maxRepairRounds=0,
            agent=dict(
                executable='node',
                args=[
                    '-e',
                    """
const fs=require('fs');
if (process.env.FEISHU_APP_SECRET) process.exit(2);
fs.writeFileSync('src/item.js','module.exports = 1;\\n');
fs.writeFileSync('DELIVERY.md','done');
""",
                ],
            ),
        )
        c['profiles']['default'].update(
            checks=[['node', '-e', "if(require('./src/item.js')!==1)process.exit(1)"]],
            playwright=['playwright'],
        )
        (self.home / 'config.json').write_text(json.dumps(c))
        self.cfg = load_config(self.home)
        self.api, self.store, self.bot = build_runtime(self.cfg)
        self.api.client.request = Mock(side_effect=AssertionError("No external requests"))
        self.api.send_card = Mock()
        self.bot.background = lambda f, *args: f(*args)
        self.inbox = PrivateInbox(self.bot)
        self.bin = root / 'bin'
        self.bin.mkdir()
        agent = self.bin / 'cursor-agent'
        agent.write_text(
            """#!/usr/bin/env python3
import json, pathlib
diff=pathlib.Path('staged.diff').read_text()
assert 'module.exports = 1' in diff
print(json.dumps(dict(conclusion='ok',evidence=diff.splitlines()[0],findings=[])))
"""
        )
        agent.chmod(0o700)

    def send(self, key, text):
        self.assertTrue(self.inbox.accept(key, text))
        self.assertFalse(self.inbox.accept(key, text))
        self.assertTrue(self.inbox.drain_one())
        self.api.client.request.assert_not_called()
        for call in self.api.send_card.call_args_list:
            self.assertEqual(call.args[:2], ('user', 'open_id'))
            self.assertEqual(call.args[4:6], ('', ''))

    def test_owner_gate_and_retry(self):
        self.send('a', '更新计数函数 验收：得到 1')
        self.assertFalse(self.api.records())
        draft = self.bot._preview_row()['draft_id']

        def run(argv, cwd, log, env, timeout):
            retry = '--last-failed' in argv
            if retry:
                self.assertEqual(self.api.records()[0]['fields']['状态'], '复测中')
            report = (
                _report([_spec('two')])
                if retry
                else _report([_spec('one'), _spec('two', 'failed', 'unexpected')], unexpected=1)
            )
            Path(env['PLAYWRIGHT_JSON_OUTPUT_FILE']).write_text(json.dumps(report))
            return dict(exitCode=0 if retry else 1)

        with patch('web_retest.command', side_effect=run) as check:
            self.send('b', '确认开发 ' + draft)
        task = 'DV-' + draft
        job = self.store.latest_job(task)
        folder = Path(self.cfg['stateDir']) / job['run_id']
        result = json.loads(job['result'])
        self.assertEqual(
            job['phase'], '待确认合并', result.get('reviewError', result.get('reason'))
        )
        self.assertEqual(check.call_count, 2)
        self.assertEqual(result['browser']['passed'], 1)
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.base)
        reply = self.api.records()[0]['fields']['执行结果'].splitlines()[-1]
        self.assertTrue(reply.startswith('确认合并 ' + task + ' '))
        self.send('bad', reply[:-1] + ('A' if reply[-1] != 'A' else 'B'))
        self.assertFalse((folder / 'reviews').exists())
        with patch('private_review.time.time', return_value=9999999999):
            self.send('expired', reply)
        patchfile = folder / 'cococlaw-state' / 'runs' / job['run_id'] / 'candidate.patch'
        original = patchfile.read_bytes()
        patchfile.write_bytes(original + b'extra')
        self.send('modified', reply)
        patchfile.write_bytes(original)
        self.assertFalse((folder / 'reviews').exists())
        with patch.dict(os.environ, PATH=str(self.bin) + os.pathsep + os.environ['PATH']):
            self.send('ok', reply)
            self.send('duplicate', reply)
        job = self.store.latest_job(task)
        self.assertEqual(job['phase'], '已合入本地dev')
        self.assertEqual(self.api.records()[0]['fields']['状态'], job['phase'])
        self.assertEqual(self.git('rev-parse', 'HEAD^'), self.base)
        self.assertEqual(self.git('rev-parse', 'origin/dev'), self.base)
        (review,) = (folder / 'reviews').glob('*.json')
        self.assertEqual(
            json.loads(review.read_text())['tree'], self.git('rev-parse', 'HEAD^{tree}')
        )
        self.assertEqual(self.git('status', '--porcelain'), '')

    def test_private_default_keeps_merge_off(self):
        del self.cfg['profiles']['default']['playwright']
        self.cfg['localDevWorktree'] = ''
        self.send('a', '补买家确认收货提示')
        draft = self.bot._preview_row()['draft_id']
        self.send('b', '确认开发 ' + draft)
        self.assertEqual(self.api.records()[0]['fields']['状态'], '待审查')
        self.assertNotIn('approval', json.loads(self.store.latest_job('DV-' + draft)['result']))
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.base)

    def test_retry_failure_stays_blocked(self):
        self.send('a', '更新计数')
        draft = self.bot._preview_row()['draft_id']

        def fail(config, prefix, w, folder, on_retry):
            on_retry(dict(total=3, failed=1, ids=['fail']))
            raise RuntimeError('retry failed')

        with patch('web_retest.run_browser', side_effect=fail) as check:
            self.send('b', '确认开发 ' + draft)
            self.send('c', '确认开发 ' + draft)
            self.assertEqual(check.call_count, 1)
        self.assertEqual(self.api.records()[0]['fields']['状态'], '阻塞')
        self.assertNotIn('approval', json.loads(self.store.latest_job('DV-' + draft)['result']))
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.base)

    def test_reject_private_group_mix(self):
        path = self.home / 'config.json'
        for key, value in [
            ('historyRecovery', True),
            ('groupCompletionCard', True),
            ('privateOnly', False),
            ('expectedBranch', 'main'),
        ]:
            path.write_text(
                json.dumps(
                    dict(
                        json.loads(
                            Path(__file__).with_name('config.private.example.json').read_text()
                        ),
                        workspace=str(self.project),
                        localDevWorktree=str(self.project),
                        **{key: value}
                    )
                )
            )
            with self.assertRaises((ValueError, RuntimeError)):
                load_config(self.home)

    def test_no_approval_for_deleted_source(self):
        profile = self.cfg['profiles']['default']
        del profile['playwright']
        profile['checks'] = [['node', '-e', 'process.exit(0)']]
        self.cfg['agent']['args'] = ['-e', """
const fs=require('fs');
fs.unlinkSync('src/item.js');
fs.writeFileSync('DELIVERY.md','done');
"""]
        self.send('preview', 'Remove obsolete source')
        draft = self.bot._preview_row()['draft_id']
        self.send('go','确认开发 '+draft)
        job = self.store.latest_job('DV-'+draft)
        self.assertEqual(job['phase'],'阻塞')
        result = json.loads(job['result'])
        self.assertNotIn('approval',result)
        self.assertEqual(result.get('reviewError'), 'RuntimeError')
        self.assertEqual(self.git('rev-parse','HEAD'),self.base)
