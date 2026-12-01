"""每个文献库的 SQLite 路径、结构版本、只读快照和写事务。"""
from contextlib import closing, contextmanager, nullcontext
import os
from pathlib import Path
import sqlite3
import stat

VERSION = 1
SCHEMA = '''
CREATE TABLE migration_sources(path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, backup TEXT NOT NULL);
CREATE TABLE translation_batches(id TEXT PRIMARY KEY,requestId TEXT NOT NULL UNIQUE,signature TEXT NOT NULL,
 model TEXT NOT NULL,regenerate INTEGER NOT NULL,createdAt TEXT NOT NULL,cancelled INTEGER NOT NULL);
CREATE TABLE translation_jobs(id TEXT PRIMARY KEY,paperId TEXT NOT NULL,model TEXT NOT NULL,
 batchId TEXT REFERENCES translation_batches(id),key TEXT,status TEXT NOT NULL,percent REAL NOT NULL,
 stage TEXT NOT NULL,createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL,reason TEXT,error TEXT);
CREATE INDEX translation_paper_version ON translation_jobs(paperId,key);
CREATE TABLE translation_members(batchId TEXT REFERENCES translation_batches(id),position INTEGER,paperId TEXT NOT NULL,
 jobId TEXT UNIQUE REFERENCES translation_jobs(id) DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(batchId,position));
CREATE TABLE translation_diagnostics(path TEXT,message TEXT);
CREATE TABLE download_jobs(id TEXT PRIMARY KEY,position INTEGER NOT NULL UNIQUE,batch TEXT,status TEXT NOT NULL,
 chat_id TEXT,run_id TEXT,details TEXT NOT NULL);
CREATE INDEX download_job_batch ON download_jobs(batch,status);
CREATE INDEX download_job_run ON download_jobs(chat_id,run_id);
CREATE TABLE download_steps(job_id TEXT REFERENCES download_jobs(id),position INTEGER,details TEXT NOT NULL,
 PRIMARY KEY(job_id,position));
CREATE TABLE download_results(job_id TEXT REFERENCES download_jobs(id),kind TEXT,details TEXT NOT NULL,
 PRIMARY KEY(job_id,kind));
CREATE TABLE uploads(id TEXT PRIMARY KEY,name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL CHECK(size>=0),
 path TEXT NOT NULL,createdAt TEXT NOT NULL);
CREATE TABLE download_batches(id TEXT PRIMARY KEY,category TEXT,details TEXT NOT NULL);
CREATE TABLE download_items(batch_id TEXT REFERENCES download_batches(id),id TEXT,position INTEGER,status TEXT NOT NULL,
 paper_id TEXT,file TEXT,details TEXT NOT NULL,PRIMARY KEY(batch_id,id),UNIQUE(batch_id,position));
CREATE INDEX download_item_status ON download_items(batch_id,status);
CREATE INDEX download_item_paper ON download_items(paper_id);
CREATE INDEX download_item_file ON download_items(file);
CREATE TABLE download_related(batch_id TEXT,item_id TEXT,position INTEGER,paper_id TEXT,file TEXT,details TEXT NOT NULL,
 PRIMARY KEY(batch_id,item_id,position),FOREIGN KEY(batch_id,item_id) REFERENCES download_items(batch_id,id));
CREATE TABLE paper_state(id TEXT PRIMARY KEY,read_status TEXT NOT NULL DEFAULT 'unread'
 CHECK(read_status IN ('unread','reading','read')),starred INTEGER NOT NULL DEFAULT 0 CHECK(starred IN (0,1)));
CREATE TABLE catalog_source(id INTEGER PRIMARY KEY CHECK(id=1),mtime INTEGER NOT NULL);
CREATE TABLE catalog_meta(id INTEGER PRIMARY KEY CHECK(id=1),details TEXT NOT NULL);
CREATE TABLE catalog_papers(id TEXT PRIMARY KEY,position INTEGER NOT NULL UNIQUE,doi TEXT,file TEXT,category TEXT,
 details TEXT NOT NULL);
CREATE INDEX catalog_doi ON catalog_papers(doi);
CREATE INDEX catalog_category ON catalog_papers(category);
CREATE TABLE catalog_versions(paper_id TEXT REFERENCES catalog_papers(id),position INTEGER,file TEXT,details TEXT NOT NULL,
 PRIMARY KEY(paper_id,position));
CREATE TABLE catalog_issues(position INTEGER PRIMARY KEY,details TEXT NOT NULL);
'''


def database_path(root):
    root = Path(root).resolve(strict=True)
    target = root / '.zhiyue/data/library.sqlite'
    directories = (target.parent.parent, target.parent)
    sidecars = [target.with_suffix(f'.sqlite-{name}') for name in ('journal', 'wal', 'shm')]
    for item in (*directories, target, *sidecars):
        # SQLite 提交后可立即删除日志。用一次 lstat 同时判断存在性和类型。
        try:
            info = item.lstat()
        except FileNotFoundError:
            continue
        kind = stat.S_ISDIR if item in directories else stat.S_ISREG
        if not kind(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError(f'数据库路径类型无效：{item}')
    return target


def check(db):
    if [row[0] for row in db.execute('PRAGMA integrity_check')] != ['ok']:
        raise ValueError('文献库数据库完整性检查失败')
    violations = db.execute('PRAGMA foreign_key_check').fetchall()
    if violations:
        raise ValueError(f'文献库数据库外键异常：{violations[:5]}')


def require_migrated(root):
    meta = Path(root) / '.zhiyue'
    paths = [meta / 'data' / name for name in ('translation-history.sqlite', 'jobs.json', 'uploads.json', 'reading.json')]
    paths.extend(meta / 'catalog' / name for name in ('文献索引.json', '待核实项.json'))
    old = next((path for path in paths if os.path.lexists(path)), None)
    if old is None:
        old = next((meta / 'batches').glob('*/下载状态.json'), None)
    if old is not None:
        raise ValueError(f'检测到待转换的来源 {old}，请先运行 migrate_library.py 完成备份与转换。')


@contextmanager
def transaction(root, connection=None, *, locked=False, migrating=False):
    if connection is not None:
        yield connection
        return
    from categories import library_lock
    target = database_path(root)
    target.parent.mkdir(parents=True, exist_ok=True)
    with nullcontext() if locked else library_lock(root):
        if not migrating:
            require_migrated(root)
        target = database_path(root)
        with closing(sqlite3.connect(target)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN IMMEDIATE')
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version == 0 and not db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                for statement in SCHEMA.split(';'):
                    if statement.strip():
                        db.execute(statement)
                db.execute(f'PRAGMA user_version={VERSION}')
            elif version != VERSION:
                raise ValueError(f'不支持的数据库版本：{version}')
            yield db


@contextmanager
def reader(root):
    target = database_path(root)
    with closing(sqlite3.connect(target.as_uri() + '?mode=ro', uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute('BEGIN')
        if db.execute('PRAGMA user_version').fetchone()[0] != VERSION:
            raise ValueError('文献库数据库尚未完成初始化')
        yield db
