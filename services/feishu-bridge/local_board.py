"""Owner-isolated local SQLite board for privateOnly production runtime."""

from __future__ import annotations

from contextlib import closing
from pathlib import Path
import hashlib
import json
import re
import sqlite3
import time

from worker import fingerprint, text

LOCAL_BASE = 'local'
LOCAL_TABLE = 'local'
BOARD_FILE = 'dv-private.sqlite'
SAFE_DB = '本地任务库故障，已停止'
SAFE_OWNER = '缺少任务负责人，已停止'
SAFE_DENIED = '任务卡无权限，已停止'
SAFE_STOP = '任务卡写入已停止'
SAFE_SHARED = '禁止访问共享任务，已停止'
RUNTIME_KEYS = ('状态', '执行器', '执行ID', '执行结果', '阻塞', '看板状态')
STATUS_TO_BOARD = {'可执行': '待办', '开发中': '进行中', '待审查': '待确认', '阻塞': '进行中'}


def require_local_config(config: dict) -> None:
    if config.get('privateOnly') is True and config.get('privateTaskStore') != 'local':
        raise RuntimeError('privateOnly 必须启用 privateTaskStore=local')
    if config.get('privateTaskStore') == 'local' and config.get('privateOnly') is not True:
        raise RuntimeError('privateTaskStore=local 必须启用 privateOnly，禁止回退飞书')


def owner_hash(open_id: str) -> str:
    return hashlib.sha256(open_id.encode()).hexdigest()


def _chmod_board(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.touch(mode=0o600)
    path.chmod(0o600)
    for extra in (path.with_name(path.name + '-wal'), path.with_name(path.name + '-shm')):
        if extra.exists():
            extra.chmod(0o600)


def _input_version(fields: dict) -> int:
    material = {key: fields.get(key) for key in ('任务ID', '任务名称', '需求说明', '验收条件')}
    try:
        digest = fingerprint(material)
    except Exception:
        digest = hashlib.sha256(
            json.dumps(material, sort_keys=True, default=str).encode()
        ).hexdigest()
    return int(str(digest)[:11], 16) + 1


def _task_id(draft_id: str) -> str:
    return ('DV-' + draft_id).upper()


def _record_id(owner: str, draft_id: str) -> str:
    return 'dv' + hashlib.sha256((owner + '|' + draft_id).encode()).hexdigest()[:20]


_TITLE_MARK = re.compile(r'^\[(?:AI-|DV-)?[A-Za-z][A-Za-z0-9_-]{2,79}\]\s*')


def _pure_title(value) -> str:
    name = text(value).strip()
    while name:
        nxt = _TITLE_MARK.sub('', name).strip()
        if nxt == name:
            break
        name = nxt
    return name


class LocalBoard:
    def __init__(self, config: dict, owner_reader):
        self.config = config
        self._owner_reader = owner_reader
        self.path = Path(config['stateDir']).expanduser() / BOARD_FILE
        try:
            _chmod_board(self.path)
            with closing(self.connect()) as db, db:
                db.execute(
                    '''CREATE TABLE IF NOT EXISTS tasks (
                    record_id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, draft_id TEXT NOT NULL,
                    task_id TEXT NOT NULL, fields TEXT NOT NULL, updated REAL NOT NULL,
                    UNIQUE(owner_hash, draft_id), UNIQUE(owner_hash, task_id))'''
                )
            _chmod_board(self.path)
        except Exception:
            raise RuntimeError(SAFE_DB) from None

    def connect(self):
        try:
            db = sqlite3.connect(self.path, timeout=30)
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            return db
        except Exception:
            raise RuntimeError(SAFE_DB) from None

    def owner(self) -> str:
        try:
            binding = self._owner_reader() or {}
        except Exception:
            raise RuntimeError(SAFE_OWNER) from None
        owner = binding.get('ownerOpenId') if isinstance(binding, dict) else ''
        if not isinstance(owner, str) or not owner.strip():
            raise RuntimeError(SAFE_OWNER)
        return owner.strip()

    def _row(self, raw) -> dict:
        fields = json.loads(raw['fields'])
        if not isinstance(fields, dict):
            raise RuntimeError(SAFE_DB)
        fields['任务名称'] = _pure_title(fields.get('任务名称')) or '未命名任务'
        fields['负责人'] = '本人'
        fields.pop('负责角色', None)
        return {'record_id': raw['record_id'], 'fields': fields}

    def records(self) -> list[dict]:
        hashed = owner_hash(self.owner())
        try:
            with closing(self.connect()) as db:
                rows = db.execute(
                    'SELECT record_id, fields FROM tasks WHERE owner_hash=? ORDER BY updated DESC, record_id',
                    (hashed,),
                ).fetchall()
            _chmod_board(self.path)
            return [self._row(row) for row in rows]
        except RuntimeError:
            raise
        except Exception:
            raise RuntimeError(SAFE_DB) from None

    def get(self, record_id: str) -> dict:
        if not isinstance(record_id, str) or not record_id.startswith('dv'):
            raise RuntimeError(SAFE_SHARED)
        hashed = owner_hash(self.owner())
        try:
            with closing(self.connect()) as db:
                raw = db.execute(
                    'SELECT record_id, fields FROM tasks WHERE record_id=? AND owner_hash=?',
                    (record_id, hashed),
                ).fetchone()
            _chmod_board(self.path)
        except RuntimeError:
            raise
        except Exception:
            raise RuntimeError(SAFE_DB) from None
        if raw is None:
            raise RuntimeError(SAFE_DENIED)
        return self._row(raw)

    def put(self, record_id: str, fields: dict) -> None:
        if not isinstance(fields, dict):
            raise RuntimeError(SAFE_STOP)
        if not isinstance(record_id, str) or not record_id.startswith('dv'):
            raise RuntimeError(SAFE_SHARED)
        hashed = owner_hash(self.owner())
        try:
            with closing(self.connect()) as db, db:
                db.execute('BEGIN IMMEDIATE')
                raw = db.execute(
                    'SELECT record_id, fields FROM tasks WHERE record_id=? AND owner_hash=?',
                    (record_id, hashed),
                ).fetchone()
                if raw is None:
                    raise RuntimeError(SAFE_DENIED)
                current = self._row(raw)
                merged = dict(current['fields'])
                for key, value in fields.items():
                    if key in RUNTIME_KEYS or key in {'状态', '执行器', '执行ID', '执行结果'}:
                        merged[key] = value
                status = text(merged.get('状态'))
                merged['看板状态'] = STATUS_TO_BOARD.get(status, status) + (
                    '（阻塞）' if status == '阻塞' else ''
                )
                merged['阻塞'] = status == '阻塞'
                merged['输入版本'] = current['fields'].get('输入版本') or _input_version(merged)
                blob = json.dumps(merged, ensure_ascii=False, sort_keys=True)
                changed = db.execute(
                    'UPDATE tasks SET fields=?, updated=? WHERE record_id=? AND owner_hash=?',
                    (blob, time.time(), record_id, hashed),
                ).rowcount
                if changed != 1:
                    raise RuntimeError(SAFE_DENIED)
            _chmod_board(self.path)
        except RuntimeError:
            raise
        except Exception:
            raise RuntimeError(SAFE_DB) from None

    def ensure_task(self, draft_id: str, title: str, body: str, acceptance: str) -> dict:
        if not isinstance(draft_id, str) or not re.fullmatch(r'D[A-F0-9]{12}', draft_id):
            raise RuntimeError(SAFE_STOP)
        owner = self.owner()
        hashed = owner_hash(owner)
        task_id = _task_id(draft_id)
        record_id = _record_id(hashed, draft_id)
        expected_name = _pure_title(title) or text(title).strip() or '未命名任务'
        try:
            with closing(self.connect()) as db, db:
                # Serialize lookup and insertion, including retries from other processes.
                db.execute('BEGIN IMMEDIATE')
                existing = db.execute(
                    'SELECT record_id, fields, draft_id FROM tasks WHERE owner_hash=? AND draft_id=?',
                    (hashed, draft_id),
                ).fetchone()
                if existing is not None:
                    row = self._row(existing)
                    fields = row['fields']
                    if (
                        existing['record_id'] == record_id
                        and text(fields.get('任务名称')) == expected_name
                        and text(fields.get('需求说明')) == body
                        and text(fields.get('验收条件')) == acceptance
                        and text(fields.get('任务ID')) == task_id
                    ):
                        _chmod_board(self.path)
                        return row
                    raise RuntimeError(SAFE_STOP)
                fields = {
                    '任务ID': task_id,
                    '任务名称': expected_name,
                    '状态': '可执行',
                    '看板状态': '待办',
                    '需求说明': body,
                    '验收条件': acceptance,
                    '内容': body,
                    '验收标准': acceptance,
                    '负责人': '本人',
                    '阻塞': False,
                    '执行ID': '',
                    '执行器': '',
                    '执行结果': '',
                }
                fields['输入版本'] = _input_version(fields)
                db.execute(
                    'INSERT INTO tasks VALUES (?,?,?,?,?,?)',
                    (
                        record_id,
                        hashed,
                        draft_id,
                        task_id,
                        json.dumps(fields, ensure_ascii=False, sort_keys=True),
                        time.time(),
                    ),
                )
            _chmod_board(self.path)
            return self.get(record_id)
        except RuntimeError:
            raise
        except sqlite3.IntegrityError:
            raise RuntimeError(SAFE_STOP) from None
        except Exception:
            raise RuntimeError(SAFE_DB) from None


class PrivateBoardApi:
    """Local board plus Feishu message transport. Never touches shared records."""

    local_only = True

    def __init__(self, config: dict, messenger, owner_reader):
        require_local_config(config)
        self.config = config
        self._messenger = messenger
        self.client = messenger.client
        self.executor_id = config['executorId']
        self.base = LOCAL_BASE
        self.table = LOCAL_TABLE
        self.board = LocalBoard(config, owner_reader)

    def records(self):
        return self.board.records()

    def get(self, record_id: str):
        return self.board.get(record_id)

    def put(self, record_id: str, fields: dict):
        return self.board.put(record_id, fields)

    def ensure_task(self, draft_id: str, title: str, body: str, acceptance: str):
        return self.board.ensure_task(draft_id, title, body, acceptance)

    def send_text(self, chat_id: str, message: str) -> None:
        return self._messenger.send_text(chat_id, message)

    def upload_image(self, path: Path) -> str:
        raise RuntimeError('私聊模式禁止上传截图')

    def send_card(self, recipient, kind, title, body, url, image_key, delivery_id):
        return self._messenger.send_card(recipient, kind, title, body, '', '', delivery_id)
