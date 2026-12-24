#!/usr/bin/env python3
"""Owner-only Feishu bot -> local CocoClaw -> checks/screenshots -> Feishu writeback."""
from __future__ import annotations

from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from inbox import Inbox
from dataclasses import dataclass
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid

HERE = Path(__file__).resolve().parent
from worker import (  # noqa: E402
    CocoClawExecutor,
    Feishu,
    INPUTS,
    canonical_json,
    clean_env,
    command,
    dump,
    fingerprint,
    input_version,
    text,
)

FINISHED = {'已验收', '已取消'}
DEVELOPABLE = {'可执行'}
MAX_LIST = 8


@dataclass(frozen=True)
class IncomingMessage:
    event_id: str
    chat_id: str
    chat_type: str
    sender_open_id: str
    message_type: str
    content: str
    mentioned: bool = False


@dataclass(frozen=True)
class Command:
    name: str
    task_id: str = ''


def secure_read_json(path: Path) -> dict:
    if not path.exists():
        return {}
    if path.stat().st_mode & 0o077:
        raise RuntimeError(f'{path} 必须设置为 600')
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise RuntimeError(f'{path} 内容格式错误')
    return value


def strip_mentions(value: str) -> str:
    value = re.sub(r'^@_\w+\s+', ' ', value)
    return re.sub(r'\s+', ' ', value).strip()


def parse_command(value: str) -> Command:
    value = value.strip()
    lowered = value.lower()
    id_match = re.search(r'\b([A-Z][A-Z0-9_-]{2,79})\b', value.upper())
    task_id = id_match.group(1) if id_match else ''
    if not value or any(word in lowered for word in ('帮助', 'help', '怎么用', '指令')):
        return Command('help')
    if any(word in value for word in ('可执行任务', '获取任务', '领取任务', '有哪些任务', '任务列表')):
        return Command('list')
    develop = re.fullmatch(r'(?:开始开发|开发任务|执行任务|开发)\s+([A-Z][A-Z0-9_-]{2,79})', value, re.I|re.ASCII)
    if develop:
        return Command('develop', develop.group(1).upper())
    if task_id and any(word in value for word in ('运行状态', '执行状态', '进度', '状态')):
        return Command('status', task_id)
    if task_id and any(word in value for word in ('查看任务', '任务详情', '查看', '详情')):
        return Command('detail', task_id)
    return Command('unknown', task_id)


def task_id_of(row: dict) -> str:
    return re.sub(r'\s+', '', text(row.get('fields', {}).get('任务ID'))).upper()


def find_task(rows: list[dict], task_id: str) -> dict | None:
    task_id = task_id.upper()
    matches = [row for row in rows if task_id_of(row) == task_id]
    return matches[0] if len(matches)==1 else None


def task_summary(row: dict, base_url: str) -> str:
    fields = row['fields']
    task_id = task_id_of(row)
    status = fields.get('看板状态') or text(fields.get('状态')) or '未标记'
    name = text(fields.get('任务名称')) or '未命名任务'
    owner = text(fields.get('负责角色') or fields.get('负责人')) or '未分配'
    parts = [f'CocoClaw｜{task_id}｜{name}', f'状态：{status}　负责人：{owner}']
    requirement = re.sub(r'\s+', ' ', text(fields.get('需求说明'))).strip()
    acceptance = re.sub(r'\s+', ' ', text(fields.get('验收条件'))).strip()
    if requirement:
        parts.append('需求：' + requirement[:500])
    if acceptance:
        parts.append('验收：' + acceptance[:500])
    return '\n'.join(parts)


def help_message() -> str:
    return (
        'CocoClaw｜开发 Bot\n'
        '- 可执行任务\n'
        '- 查看任务 COM-001\n'
        '- 开发 COM-001\n'
        '- 状态 COM-001\n'
        '仅绑定用户可触发。请先填好待办卡的内容和验收标准。测试通过后进入待确认，由人工验收。'
    )


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.path.touch(mode=0o600,exist_ok=True)
        self.path.chmod(0o600)
        with closing(self.connect()) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, received_at REAL)')
            db.execute('CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, status TEXT, created REAL)')
            db.execute('''CREATE TABLE IF NOT EXISTS jobs (
                task_id TEXT NOT NULL, input_version INTEGER NOT NULL, record_id TEXT NOT NULL,
                run_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, phase TEXT NOT NULL,
                result TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL,
                UNIQUE(record_id, input_version))''')

    def connect(self):
        db = sqlite3.connect(self.path, timeout=30)
        db.row_factory = sqlite3.Row
        return db

    def claim_event(self, event_id: str) -> bool:
        try:
            with closing(self.connect()) as db, db:
                db.execute('INSERT INTO events VALUES (?,?)', (event_id, time.time()))
            return True
        except sqlite3.IntegrityError:
            return False

    def create_job(self, task_id: str, version: int, record_id: str, task_fingerprint: str, run_id: str) -> bool:
        now = time.time()
        try:
            with closing(self.connect()) as db, db:
                db.execute('INSERT INTO jobs VALUES (?,?,?,?,?,?,NULL,?,?)',
                           (task_id, version, record_id, run_id, task_fingerprint, 'queued', now, now))
            return True
        except sqlite3.IntegrityError:
            return False

    def set_job(self, run_id: str, phase: str, result: dict | None = None) -> None:
        with closing(self.connect()) as db, db:
            db.execute('UPDATE jobs SET phase=?, result=COALESCE(?,result), updated_at=? WHERE run_id=?',
                       (phase, None if result is None else json.dumps(result, ensure_ascii=False), time.time(), run_id))

    def latest_job(self, task_id: str):
        with closing(self.connect()) as db:
            return db.execute('SELECT * FROM jobs WHERE task_id=? ORDER BY created_at DESC LIMIT 1',
                              (task_id.upper(),)).fetchone()

    def begin_claim(self, run_id):
        with closing(self.connect()) as db, db:
            return db.execute("UPDATE jobs SET phase='claiming',updated_at=? WHERE run_id=? AND phase='queued'",
                              (time.time(),run_id)).rowcount==1


class BotApi:
    def __init__(self, env: dict, binding: dict, executor_id: str):
        self.client = Feishu(env, binding)
        self.executor_id = executor_id

    def adapt(self, row):
        f = dict(row['fields'])
        match = re.match(r'^\[([a-zA-Z][a-zA-Z0-9_-]{2,79})\]', text(f.get('任务名称')))
        f['任务ID'] = (match[1] if match else row['record_id']).upper()
        f['看板状态'] = text(f.get('状态')) + ('（阻塞）' if f.get('阻塞') else '')
        f['状态'] = '阻塞' if f.get('阻塞') else {
            '待办':'可执行', '进行中':'开发中', '待确认':'待审查', '已完成':'已验收'
        }.get(text(f.get('状态')), '未知')
        f.pop('技术配置', None)
        f.pop('输入版本', None)
        f['输入版本'] = int(fingerprint(f)[:11],16)+1
        run = re.match(r'^Run (devbot-[a-f0-9]{32})\b', text(f.get('执行结果')))
        f['执行ID'] = run[1] if run else ''
        f['执行器'] = self.executor_id if run else ''
        return {**row, 'fields': f}

    @property
    def base(self):
        self.client.resolve()
        return self.client.base

    @property
    def table(self):
        return self.client.table

    def records(self):
        return [self.adapt(row) for row in self.client.records()]

    def get(self, record_id: str):
        return self.adapt(self.client.get(record_id))

    def put(self, record_id: str, fields: dict):
        status = fields['状态']
        note = fields['执行结果']
        if fields.get('执行ID'):
            note = 'Run '+fields['执行ID']+'\n'+note
        return self.client.put(record_id, {
            '状态': {'开发中':'进行中','待审查':'待确认','阻塞':'进行中'}[status],
            '阻塞':status=='阻塞', '执行结果':note})

    def upload_image(self, path: Path) -> str:
        if path.suffix.lower() not in {'.png', '.jpg', '.jpeg', '.webp'} or not path.is_file():
            raise RuntimeError('只允许上传本次验收产生的图片')
        if path.stat().st_size > 10 * 1024 * 1024:
            raise RuntimeError('验收图片超过飞书 10MB 限制')
        if time.time() >= self.client.expires:
            token = self.client.request('POST', '/auth/v3/tenant_access_token/internal', {
                'app_id': self.client.env['FEISHU_APP_ID'],
                'app_secret': self.client.env['FEISHU_APP_SECRET'],
            }, False)
            self.client.token = token['tenant_access_token']
            self.client.expires = time.time() + max(1, token['expire'] - 120)
        boundary = '----CocoClaw' + uuid.uuid4().hex
        mime = mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
        body = b''.join([
            f'--{boundary}\r\nContent-Disposition: form-data; name="image_type"\r\n\r\nmessage\r\n'.encode(),
            f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="evidence{path.suffix.lower()}"\r\nContent-Type: {mime}\r\n\r\n'.encode(),
            path.read_bytes(),
            f'\r\n--{boundary}--\r\n'.encode(),
        ])
        request = urllib.request.Request(
            self.client.origin + '/im/v1/images', data=body, method='POST',
            headers={'Authorization': 'Bearer ' + self.client.token,
                     'Content-Type': 'multipart/form-data; boundary=' + boundary})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                result = json.load(response)
        except (OSError, ValueError, urllib.error.HTTPError):
            raise RuntimeError('飞书验收图片上传失败') from None
        if result.get('code', 0) != 0 or not result.get('data', {}).get('image_key'):
            raise RuntimeError('飞书验收图片上传失败；检查 im:resource 权限')
        return result['data']['image_key']

    def send_card(self, recipient, kind, title, body, url, image_key, delivery_id):
        if kind not in {'open_id','chat_id'} or not recipient or not title.startswith('CocoClaw｜'):
            raise ValueError('invalid destination')
        elements = []
        if body:
            elements.append({'tag':'div','text':{'tag':'plain_text','content':body[:2000]}})
        if image_key:
            elements.append({'tag':'img','img_key':image_key,'alt':{'tag':'plain_text','content':'验收截图'},
                             'scale_type':'fit_horizontal','preview':True})
        if url:
            elements.append({'tag':'button','type':'primary',
                'text':{'tag':'plain_text','content':'查看任务' if '&record=' in url else '打开任务看板'},
                'behaviors':[{'type':'open_url','default_url':url,'pc_url':'','ios_url':'','android_url':''}]})
        card = {'schema':'2.0','config':{'enable_forward':False},
                'header':{'title':{'tag':'plain_text','content':title},'template':'green' if image_key else 'blue'},
                'body':{'elements':elements}}
        return self.client.request('POST', '/im/v1/messages?receive_id_type='+kind, {
            'receive_id': recipient, 'msg_type': 'interactive',
            'content': json.dumps(card, ensure_ascii=False), 'uuid': delivery_id})


class DevBot:
    def __init__(self, config: dict, api: BotApi, store: Store, background=None):
        self.config = config
        self.api = api
        self.store = store
        self.background = background or self._thread
        self.binding_path = Path(config['bindingFile']).expanduser()
        self.bound = config.get('identity')
        self.base_url = (config.get('baseOrigin', 'https://www.feishu.cn') + '/base/' + config['feishuBinding']['baseId']
                         + '?table=' + config['feishuBinding']['tableId'])

    @staticmethod
    def _thread(target, *args):
        threading.Thread(target=target, args=args, daemon=True).start()

    def binding(self) -> dict:
        return self.bound or secure_read_json(self.binding_path)

    def deliver(self, kind, key, title, body, record_id='', image_key=''):
        binding = self.binding()
        dest = binding['ownerOpenId' if kind=='open_id' else 'chatId']
        url = self.base_url
        if record_id:
            if not re.fullmatch(r'[a-zA-Z0-9_-]+',record_id):
                raise ValueError('invalid record id')
            url += '&record='+record_id
        key = hashlib.sha256((kind+'|'+dest+'|'+key).encode()).hexdigest()[:32]
        with closing(self.store.connect()) as db, db:
            if not db.execute('INSERT OR IGNORE INTO deliveries VALUES(?,?,?)',(key,'sending',time.time())).rowcount:
                return
        try:
            self.api.send_card(dest,kind,title,body,url,image_key,key)
        except Exception as exc:
            # An uncertain delivery is never repeated as group text.
            print('card delivery unknown',kind,type(exc).__name__,flush=True)
            with closing(self.store.connect()) as db, db:
                db.execute("UPDATE deliveries SET status='unknown' WHERE id=?",(key,))
            return False
        with closing(self.store.connect()) as db, db:
            db.execute("UPDATE deliveries SET status='sent' WHERE id=?",(key,))
        return True

    def private(self, message, record_id='', key=''):
        key = key or (message+record_id+str(int(time.time()//60)))
        body = message.removeprefix('CocoClaw｜')
        self.deliver('open_id',key,'CocoClaw｜开发助手',body,record_id)

    def receipt(self, chat_id, task_id, record_id, run_id, summary, ok, screenshots):
        if not ok:
            self.private(f'{task_id} 执行未通过，请查看本地记录。\n'+summary,record_id,run_id+'-error')
            return
        if chat_id!=self.binding().get('chatId'):
            return
        keys = []
        if screenshots:
            try:
                keys.append(self.api.upload_image(screenshots[0]))
            except Exception as err:
                print('preview upload failed',type(err).__name__,flush=True)
        sent = False
        if self.config.get('groupCompletionCard') is True:
            sent = self.deliver('chat_id',run_id+'-complete',f'CocoClaw｜{task_id} 测试通过',
                                '已回写待确认，等待人工验收。',record_id,keys[0] if keys else '')
        note = '群里已发验收卡片。' if sent else '结果已保存至任务卡。'
        self.deliver('open_id',run_id+'-review',f'CocoClaw｜{task_id} 请验收',
                     note+'\n'+summary,record_id,keys[0] if keys and not sent else '')

    def handle(self, message: IncomingMessage) -> bool:
        if message.message_type != 'text' or not self.store.claim_event(message.event_id):
            return False
        query = strip_mentions(json.loads(message.content).get('text', ''))
        binding = self.binding()
        if (message.sender_open_id != binding.get('ownerOpenId')
                or message.chat_id != binding.get('chatId') or message.chat_type != 'group'
                or not message.mentioned):
            return False
        cmd = parse_command(query)
        return self.process(cmd.name,cmd.task_id)

    def process(self, name, task_id):
        cmd = Command(name,task_id)
        chat_id = self.binding()['chatId']
        if cmd.name == 'help' or cmd.name == 'unknown':
            self.private(help_message())
            return True
        rows = self.api.records()
        if cmd.name == 'list':
            available = [row for row in rows if text(row['fields'].get('状态')) in DEVELOPABLE
                         and all(text(row['fields'].get(k)).strip() for k in ('需求说明','验收条件'))]
            lines = [f'CocoClaw｜可执行任务｜共 {len(available)} 项']
            for row in available[:MAX_LIST]:
                lines.append(f'- {task_id_of(row)}｜{text(row["fields"].get("任务名称")) or "未命名"}')
            if len(available) > MAX_LIST:
                lines.append(f'另有 {len(available) - MAX_LIST} 项，请打开任务表查看。')
            self.private('\n'.join(lines))
            return True
        row = find_task(rows, cmd.task_id)
        if not row:
            self.private(f'CocoClaw｜没有找到唯一任务 {cmd.task_id}')
            return True
        if cmd.name == 'detail':
            self.private(task_summary(row, self.base_url),row['record_id'])
            return True
        if cmd.name == 'status':
            job = self.store.latest_job(cmd.task_id)
            phase = job['phase'] if job else '尚未由本 Bot 执行'
            self.private(task_summary(row, self.base_url) + f'\n本地阶段：{phase}',row['record_id'])
            return True
        if cmd.name == 'develop':
            return self._dispatch(chat_id, row)
        return False

    def _dispatch(self, chat_id: str, row: dict) -> bool:
        if self.config.get('dispatchEnabled') is not True:
            self.private('CocoClaw｜本地链路尚未启用派单；需要先完成新应用发布、绑定和 doctor。')
            return True
        fields = row['fields']
        task_id = task_id_of(row)
        version = input_version(fields.get('输入版本'))
        profile_name = self.config.get('recordProfiles',{}).get(row['record_id'], 'default')
        last = self.store.latest_job(task_id)
        if last and last['record_id']==row['record_id'] and last['fingerprint']==fingerprint(fields):
            if last['phase']=='queued' and fields.get('执行ID')==last['run_id'] and fields.get('状态')=='开发中':
                # A claim PUT may succeed while the reply is lost. Read back before launching.
                if fields.get('执行器')==self.config['executorId'] and self.store.begin_claim(last['run_id']):
                    self._assert_workspace_ready()
                    return self._launch(chat_id,row,last['run_id'],profile_name)
                return False
            if last['phase']!='queued':
                return True
        missing = []
        if text(fields.get('状态')) not in DEVELOPABLE:
            missing.append('只领取未阻塞的待办卡')
        if version is None:
            missing.append('输入版本不是正整数')
        if not text(fields.get('需求说明')):
            missing.append('需求说明为空')
        if not text(fields.get('验收条件')):
            missing.append('验收标准为空')
        if profile_name not in self.config['profiles']:
            missing.append('技术配置不在可信清单')
        if missing:
            self.private(f'CocoClaw｜{task_id} 暂不能开发：' + '；'.join(missing))
            return True
        try:
            self._assert_workspace_ready()
        except RuntimeError as exc:
            self.private(f'CocoClaw｜{task_id} 暂不能开发：{exc}')
            return True
        except (OSError, subprocess.CalledProcessError):
            self.private(f'CocoClaw｜{task_id} 暂不能开发：工程状态检查失败')
            return True
        live = self.api.get(row['record_id'])['fields']
        if fingerprint(live)!=fingerprint(fields) or live.get('状态') not in DEVELOPABLE:
            self.private('CocoClaw｜任务有变动，请重新核对后派单。')
            return True
        run_id = 'devbot-' + uuid.uuid4().hex
        if not self.store.create_job(task_id, version, row['record_id'], fingerprint(fields), run_id):
            job = self.store.latest_job(task_id)
            if job and job['phase']=='queued' and job['fingerprint']==fingerprint(fields):
                return self.claim_queued(chat_id,row,job['run_id'])
            self.private(f'CocoClaw｜{task_id} 输入版本 {version} 已领取，不重复执行。当前阶段：{job["phase"] if job else "未知"}')
            return True
        return self.claim_queued(chat_id, row, run_id)

    def claim_queued(self, chat_id, row, run_id):
        fields = row['fields']
        task_id = task_id_of(row)
        job = self.store.latest_job(task_id)
        if (not job or job['run_id']!=run_id or job['record_id']!=row['record_id']
                or job['fingerprint']!=fingerprint(fields) or fields['状态'] not in DEVELOPABLE
                or chat_id!=self.binding().get('chatId') or self.config.get('dispatchEnabled') is not True):
            return False
        profile_name = self.config.get('recordProfiles',{}).get(row['record_id'], 'default')
        self._assert_workspace_ready()
        if not self.store.begin_claim(run_id):
            return False
        try:
            self.api.put(row['record_id'], {
                '状态': '开发中', '执行器': self.config['executorId'], '执行ID': run_id,
                '执行结果': '已由 CocoClaw 开发 Bot 领取，正在本机隔离环境执行。',
            })
        except Exception:
            self.store.set_job(run_id,'queued')
            raise
        return self._launch(chat_id,row,run_id,profile_name)

    def _launch(self,chat_id,row,run_id,profile_name):
        fields = row['fields']
        task_id = task_id_of(row)
        self.store.set_job(run_id, 'running')
        try:
            self.private(f'CocoClaw｜已领取 {task_id}，正在本地开发，完成后回写验收结果。',row['record_id'],run_id+'-started')
        except Exception as err:
            print('claim receipt failed',type(err).__name__,flush=True)
        self.background(self._run, chat_id, row['record_id'], fields, profile_name, run_id)
        return True

    def _assert_workspace_ready(self) -> None:
        workspace = self.config['workspace']
        branch = subprocess.check_output(['git', '-C', workspace, 'branch', '--show-current'], text=True).strip()
        if branch != self.config['expectedBranch']:
            raise RuntimeError(f'工程必须位于 {self.config["expectedBranch"]} 分支，当前是 {branch or "detached HEAD"}')
        changed = subprocess.check_output(
            ['git', '-C', workspace, 'status', '--porcelain', '--untracked-files=no'], text=True).strip()
        if changed:
            raise RuntimeError('工程存在已跟踪的未提交修改，拒绝启动自动开发')

    def _run(self, chat_id: str, record_id: str, fields: dict, profile_name: str, run_id: str) -> None:
        root = Path(self.config['stateDir']).expanduser().resolve()
        folder = root / run_id
        folder.mkdir(parents=True, exist_ok=True)
        profile = self.config['profiles'][profile_name]
        task = {
            'taskId': task_id_of({'fields': fields}),
            'inputVersion': input_version(fields.get('输入版本')),
            'profile': profile_name,
            'runId': run_id,
            'source': {'baseId': self.api.base, 'tableId': self.api.table, 'recordId': record_id},
            'input': {key: fields.get(key) for key in INPUTS},
            'allowedPaths': profile['allowedPaths'],
            'checks': profile['checks'],
        }
        dump(folder / 'task.json', task)
        result = None
        screenshots: list[Path] = []
        def owned():
            live = self.api.get(record_id)['fields']
            return (text(live.get('执行ID'))==run_id and live.get('执行器')==self.config['executorId']
                    and live.get('状态') in {'开发中','验证中'} and fingerprint(live)==fingerprint(fields))
        try:
            if not owned():
                self.store.set_job(run_id,'stale')
                return
            self._assert_workspace_ready()
            executor = CocoClawExecutor(self.config)
            result = executor.execute(task, folder)
            if result.get('ok') and profile.get('visualCheck'):
                visual = command(profile['visualCheck'], result['workspace'], folder / 'visual-check.log',
                                 clean_env(self.config), self.config['checkTimeoutSeconds'])
                result['visualCheck'] = visual
                if visual['exitCode'] != 0:
                    result['ok'] = False
                    result['reason'] = 'Web E2E 或截图验收失败'
                else:
                    for pattern in profile.get('evidenceGlobs', []):
                        screenshots.extend(sorted(Path(result['workspace']).resolve().glob(pattern)))
                    workspace = Path(result['workspace']).resolve()
                    if not screenshots or any(not p.is_file() or p.resolve()!=p.absolute()
                                              or not p.resolve().is_relative_to(workspace)
                                              or p.stat().st_nlink!=1 for p in screenshots):
                        raise RuntimeError('缺少有效的候选截图')
            if self.config.get('privateOnly') is True and result.get('ok'):
                from private_review import complete
                if not owned():
                    self.store.set_job(run_id, 'stale', result)
                    return
                complete(self,task['taskId'],run_id,result)
                return
            dump(folder / 'result.json', result)
            if not owned():
                self.store.set_job(run_id, 'stale', result)
                return
            status = '待审查' if result.get('ok') else '阻塞'
            checks = result.get('checks', [])
            check_line = '；'.join(f'检查 {index}' + f'：exit {item.get("exitCode")}' for index, item in enumerate(checks, 1))
            if result.get('visualCheck'):
                check_line += ('；' if check_line else '') + f'Web E2E：exit {result["visualCheck"]["exitCode"]}'
            changed = '、'.join(result.get('changed', [])) or '无有效源码候选'
            summary = (f'修改：{changed}\n检查：{check_line or "未完成"}\n候选尚未合入原项目。')
            if not owned():
                self.store.set_job(run_id, 'stale', result)
                return
            self.api.put(record_id, {'状态': status, '执行结果': f'Run {run_id}\n{summary}'})
            self.store.set_job(run_id, status, result)
            try:
                self.receipt(chat_id,task['taskId'],record_id,run_id,summary,result.get('ok'),screenshots)
            except Exception as err:
                print('receipt failed',run_id,type(err).__name__,flush=True)
        except Exception as exc:
            safe = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
            failure = {'ok': False, 'reason': safe}
            dump(folder / 'error.json', failure)
            self.store.set_job(run_id, '阻塞', failure)
            try:
                if owned():
                    self.api.put(record_id, {'状态': '阻塞', '执行结果': f'Run {run_id}\n执行中断，请主程检查本地记录。'})
                    self.private(f'CocoClaw｜{task["taskId"]}｜执行中断，请主程检查本地记录。',record_id,run_id+'-interrupted')
            except Exception:
                pass


def event_values(data, binding, app_id) -> IncomingMessage | None:
    message = data.event.message
    sender = data.event.sender.sender_id
    mentions = message.mentions or []
    if (data.header.app_id != app_id or data.event.sender.sender_type!='user'
            or not binding.get('ownerOpenId') or sender.open_id!=binding['ownerOpenId']
            or not binding.get('chatId') or message.chat_id!=binding['chatId']
            or message.chat_type!='group' or message.message_type!='text'
            or not binding.get('botOpenId') or len(mentions)!=1
            or getattr(mentions[0].id,'open_id',None)!=binding['botOpenId']
            or not message.message_id or not mentions[0].key):
        return None
    try:
        body = json.loads(message.content)['text'].strip()
    except (ValueError, KeyError, AttributeError, TypeError):
        return None
    if body.split(maxsplit=1)[:1] != [mentions[0].key] or body.count(mentions[0].key) != 1:
        return None
    return IncomingMessage(
        event_id=message.message_id,
        chat_id=message.chat_id,
        chat_type=message.chat_type,
        sender_open_id=sender.open_id,
        message_type=message.message_type,
        content=json.dumps({'text':body[len(mentions[0].key):].strip()}),
        mentioned=True,
    )


def build_runtime(config: dict) -> tuple[BotApi, Store, DevBot]:
    if config.get('privateOnly') is True:
        from private_inbox import build_private_runtime
        return build_private_runtime(config)
    env = config['credentials']
    api = BotApi(env, config['feishuBinding'], config['executorId'])
    store = Store(Path(config['stateDir']) / 'dev-bot.sqlite')
    return api, store, DevBot(config, api, store)


def doctor(config: dict) -> None:
    if config.get('privateOnly') is True:
        from private_inbox import doctor_private
        doctor_private(config)
        return
    api, _, bot = build_runtime(config)
    bot._assert_workspace_ready()
    rows = api.records()
    if rows and any(row['fields']['状态']=='未知' for row in rows):
        raise RuntimeError('看板状态无法识别，请检查字段映射和单选值')
    for skill in config.get('cococlawSkills', []):
        if not Path(skill['sourcePath']).is_file():
            raise RuntimeError('CocoClaw Skill 不存在：' + skill['logicalPath'])
    if not Path(config['cococlawCommand'][0]).is_file():
        raise RuntimeError('CocoClaw Node 可执行文件不存在')
    print(json.dumps({
        'ok': True,
        'dispatchEnabled': config.get('dispatchEnabled') is True,
        'records': len(rows),
        'binding': all(bot.binding().get(k) for k in ('ownerOpenId','chatId','botOpenId')),
        'branch': config['expectedBranch'],
    }, ensure_ascii=False))


def run(config: dict) -> None:
    try:
        import lark_oapi as lark
    except ImportError:
        raise RuntimeError('缺少 lark-oapi==1.9.0；请使用本目录专用虚拟环境启动') from None
    api, _, bot = build_runtime(config)

    # Only one candidate may execute at a time. Queries still go through the inbox.
    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix='coding')
    bot.background = executor.submit
    if config.get('privateOnly') is True:
        from private_inbox import PrivateInbox, parse_private, private_event
        inbox = PrivateInbox(bot, parse_private)

        def receive(data: lark.im.v1.P2ImMessageReceiveV1):
            try:
                message = private_event(data, bot.binding(), env['FEISHU_APP_ID'])
                if message:
                    inbox.accept(message.event_id, json.loads(message.content)['text'])
            except Exception as exc:
                print('inbox capture failed', type(exc).__name__, flush=True)
                raise
    else:
        inbox = Inbox(bot,parse_command)

        def receive(data: lark.im.v1.P2ImMessageReceiveV1):
            try:
                message = event_values(data, bot.binding(), env['FEISHU_APP_ID'])
                if message:
                    inbox.accept(message.event_id,json.loads(message.content)['text'])
            except Exception as exc:
                print('inbox capture failed',type(exc).__name__,flush=True)
                raise

    handler = (lark.EventDispatcherHandler.builder('', '')
               .register_p2_im_message_receive_v1(receive)
               .register_p2_im_chat_member_bot_added_v1(lambda _: None)
               .register_p2_im_message_reaction_created_v1(lambda _: None)
               .register_p2_im_message_reaction_deleted_v1(lambda _: None)
               .build())
    env = config['credentials']
    ws = lark.ws.Client(env['FEISHU_APP_ID'], env['FEISHU_APP_SECRET'],
                        event_handler=handler, log_level=lark.LogLevel.WARNING)
    ws.on_reconnected = inbox.wake
    ws.on_reconnecting = lambda: print('WebSocket reconnecting',flush=True)
    threading.Thread(target=inbox.loop, daemon=True, name='cococlaw-inbox').start()
    ws.start()
