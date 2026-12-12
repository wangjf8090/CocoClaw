"""Single-consumer, durable owner command inbox. No transcript storage."""
from contextlib import closing
import hashlib
import json
import re
import threading
import time
from urllib.parse import urlencode


def scope(binding):
    return hashlib.sha256(json.dumps(binding,sort_keys=True).encode()).hexdigest()


def history_command(item, binding):
    sender = item.get('sender') or {}
    mentions = item.get('mentions') or []
    # Feishu also marks freshly delivered text as updated (121 ms observed
    # on a known unedited @). Reject missing timestamps and later edits.
    if item.get('updated'):
        try:
            delta = int(item['update_time']) - int(item['create_time'])
        except (KeyError, ValueError, TypeError):
            return ''
        if not 0 <= delta <= 1000:
            return ''
    if (not all(binding.get(k) for k in ('ownerOpenId','botOpenId','chatId'))
            or item.get('chat_id') != binding['chatId'] or item.get('msg_type')!='text'
            or item.get('deleted') or item.get('edited') or not item.get('message_id')
            or sender.get('sender_type')!='user' or sender.get('id')!=binding['ownerOpenId']
            or len(mentions)!=1 or mentions[0].get('id')!=binding['botOpenId']):
        return ''
    key = mentions[0].get('key')
    try:
        body = json.loads(item['body']['content'])['text']
    except (ValueError,TypeError,KeyError):
        return ''
    if not key or not isinstance(body,str) or body.count(key)!=1 or body.split(maxsplit=1)[:1]!=[key]:
        return ''
    return body.replace(key,' ',1).strip()


class Inbox:
    def __init__(self, bot, parse):
        self.bot, self.parse = bot, parse
        self.connect = bot.store.connect
        self.notify = threading.Event()
        self.reconnected = threading.Event()
        self.scope = scope(bot.binding())
        with closing(self.connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS inbox (
                id TEXT PRIMARY KEY, binding TEXT, cmd TEXT, task TEXT, created REAL,
                attempts INTEGER DEFAULT 0, next_try REAL DEFAULT 0)""")
            db.execute("CREATE TABLE IF NOT EXISTS sync_cursor (binding TEXT PRIMARY KEY, since INTEGER, first INTEGER)")
            now = int(time.time())
            db.execute("INSERT OR IGNORE INTO sync_cursor VALUES(?,?,?)",(self.scope,now,now))

    def accept(self, message_id, value, history=False):
        if not message_id or self.scope!=scope(self.bot.binding()):
            return False
        cmd = self.parse(value)
        if history and cmd.name!='develop':
            return False
        # Freeze only a command and task number. Never retain the group text.
        with closing(self.connect()) as db, db:
            now = time.time()
            if not db.execute("INSERT OR IGNORE INTO events VALUES(?,?)",(message_id,now)).rowcount:
                return False
            db.execute("INSERT INTO inbox(id,binding,cmd,task,created) VALUES(?,?,?,?,?)",
                       (message_id,self.scope,cmd.name,cmd.task_id,now))
        self.notify.set()
        return True

    def drain_one(self):
        with closing(self.connect()) as db:
            row = db.execute("SELECT * FROM inbox WHERE binding=? AND next_try<=? ORDER BY created LIMIT 1",
                             (self.scope,time.time())).fetchone()
        if not row or self.scope!=scope(self.bot.binding()):
            return False
        try:
            self.bot.process(row['cmd'], row['task'])
        except Exception as err:
            # Retain through sleep/network failure. Job uniqueness guards uncertain dispatch.
            n = row['attempts']+1
            print('inbox retry',n,type(err).__name__,flush=True)
            if n < 12 or isinstance(err,RuntimeError) and '网络错误' in str(err):
                with closing(self.connect()) as db,db:
                    db.execute("UPDATE inbox SET attempts=?,next_try=? WHERE id=?",
                               (n,time.time()+min(300,5*2**min(6,n)),row['id']))
                return True
            self.bot.private('CocoClaw｜指令处理失败，请检查网络和授权后重新派单。',key=row['id'])
        with closing(self.connect()) as db,db:
            db.execute("DELETE FROM inbox WHERE id=?",(row['id'],))
        return True

    def scan(self):
        if not self.bot.config.get('historyRecovery'):
            return
        binding = self.bot.binding()
        if scope(binding)!=self.scope:
            return
        with closing(self.connect()) as db:
            since,first = db.execute('SELECT since,first FROM sync_cursor WHERE binding=?',(self.scope,)).fetchone()
        end = min(int(time.time()),since+86400)
        if end<=since:
            return
        args = dict(container_id_type='chat',container_id=binding['chatId'],start_time=max(first,since-120),
                    end_time=end,sort_type='ByCreateTimeAsc',page_size=50)
        seen = set()
        while True:
            data = self.bot.api.client.request('GET','/im/v1/messages?'+urlencode(args))['data']
            for item in data.get('items') or []:
                raw = history_command(item, binding)
                if raw and int(item.get('create_time') or 0)//1000 >= first:
                    self.accept(item['message_id'],raw,history=True)
            if not data.get('has_more'):
                break
            token = data.get('page_token')
            if not token or token in seen:
                raise RuntimeError('invalid Feishu pagination')
            seen.add(token)
            args['page_token']=token
        with closing(self.connect()) as db,db:
            db.execute('UPDATE sync_cursor SET since=? WHERE binding=?',(end,self.scope))
        if end < int(time.time())-60:
            self.reconnected.set()

    def loop(self):
        next_scan = 0
        while True:
            try:
                if self.reconnected.is_set() or time.time()>=next_scan:
                    self.reconnected.clear()
                    next_scan = time.time()+180
                    try:
                        self.scan()
                    except Exception as err:
                        print('history sync deferred',type(err).__name__,flush=True)
                if self.drain_one():
                    continue
            except Exception as err:
                print('inbox deferred',type(err).__name__,flush=True)
            self.notify.wait(5)
            self.notify.clear()

    def wake(self):
        print('WebSocket connected again',flush=True)
        self.reconnected.set()
        self.notify.set()
