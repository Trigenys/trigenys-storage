import sqlite3, tempfile, pathlib, concurrent.futures
from hashlib import sha256
root=tempfile.TemporaryDirectory(); p=pathlib.Path(root.name)
S=p/'storage.db'; B=p/'studio.db'
def conn(f):
 c=sqlite3.connect(f,timeout=10,isolation_level=None); c.execute('PRAGMA foreign_keys=ON'); return c
with conn(S) as c:
 c.executescript('''CREATE TABLE dossier(scope TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,payload BLOB NOT NULL,state TEXT NOT NULL CHECK(state IN ('ready','sending','uncertain','retry','parked','delivered')),fence INTEGER NOT NULL DEFAULT 0,receipt TEXT,PRIMARY KEY(scope,id),CHECK ((state='delivered')=(receipt IS NOT NULL)));''')
with conn(B) as c:
 c.executescript('''CREATE TABLE task(id INTEGER PRIMARY KEY,scope TEXT NOT NULL,dossier TEXT NOT NULL,UNIQUE(scope,dossier)); CREATE TABLE receipt(scope TEXT NOT NULL,dossier TEXT NOT NULL,hash TEXT NOT NULL,task_id INTEGER NOT NULL REFERENCES task(id),PRIMARY KEY(scope,dossier));''')
def deposit(scope,id,body):
 h=sha256(body).hexdigest()
 with conn(S) as c:
  c.execute('BEGIN IMMEDIATE');c.execute("INSERT INTO dossier(scope,id,hash,payload,state) VALUES(?,?,?,?,'ready') ON CONFLICT(scope,id) DO NOTHING",(scope,id,h,body));r=c.execute('SELECT hash FROM dossier WHERE scope=? AND id=?',(scope,id)).fetchone()[0]
  c.commit();return 'accepted' if r==h else 'conflict'
def receive(scope,id,h,fail=False):
 with conn(B) as c:
  c.execute('BEGIN IMMEDIATE');r=c.execute('SELECT hash,task_id FROM receipt WHERE scope=? AND dossier=?',(scope,id)).fetchone()
  if r: c.commit();return r[1] if r[0]==h else 'conflict'
  k=c.execute('INSERT INTO task(scope,dossier) VALUES(?,?)',(scope,id)).lastrowid
  if fail: c.rollback();return 'rolled_back'
  c.execute('INSERT INTO receipt VALUES(?,?,?,?)',(scope,id,h,k));c.commit();return k
def change(sql,args):
 with conn(S) as c:return c.execute(sql,args).rowcount
def check(name,condition):
 assert condition,name; print('PASS',name)
h=sha256(b'dossier').hexdigest()
check('same identity replay and content conflict',deposit('a','d',b'dossier')==deposit('a','d',b'dossier')=='accepted' and deposit('a','d',b'changed')=='conflict')
check('tenant scope independence',deposit('b','d',b'other')=='accepted')
with concurrent.futures.ThreadPoolExecutor(8) as pool:r=list(pool.map(lambda _:deposit('a','parallel',b'dossier'),range(20)))
with conn(S) as c:check('20 parallel admissions yield one row',r==['accepted']*20 and c.execute("SELECT count(*) FROM dossier WHERE scope='a' AND id='parallel'").fetchone()[0]==1)
check('receiver transaction rollback',receive('a','d',h,True)=='rolled_back')
with conn(B) as c:check('rollback leaves no task or receipt',c.execute('SELECT count(*) FROM task').fetchone()[0]==c.execute('SELECT count(*) FROM receipt').fetchone()[0]==0)
with concurrent.futures.ThreadPoolExecutor(8) as pool:r=list(pool.map(lambda _:receive('a','d',h),range(20)))
with conn(B) as c:check('20 parallel deliveries yield one task and receipt',len(set(r))==1 and c.execute('SELECT count(*) FROM task').fetchone()[0]==c.execute('SELECT count(*) FROM receipt').fetchone()[0]==1)
check('lost receiver response replay returns same task',receive('a','d',h)==r[0] and receive('a','d','different')=='conflict')
check('one conditional claim',change("UPDATE dossier SET state='sending',fence=fence+1 WHERE scope=? AND id=? AND state IN ('ready','retry')",('a','d'))==1 and change("UPDATE dossier SET state='sending',fence=fence+1 WHERE scope=? AND id=? AND state IN ('ready','retry')",('a','d'))==0)
check('expired claim becomes uncertain',change("UPDATE dossier SET state='uncertain',fence=fence+1 WHERE scope=? AND id=? AND state='sending'",('a','d'))==1)
check('stale settlement refused',change("UPDATE dossier SET state='delivered',receipt=? WHERE scope=? AND id=? AND state='sending' AND fence=?",(str(r[0]),'a','d',1))==0)
with conn(B) as c:receipt=c.execute('SELECT task_id FROM receipt WHERE scope=? AND dossier=? AND hash=?',('a','d',h)).fetchone()
check('reconciliation confirms existing business receipt',receipt is not None and change("UPDATE dossier SET state='delivered',receipt=? WHERE scope=? AND id=? AND state='uncertain' AND fence=?",(str(receipt[0]),'a','d',2))==1)
check('parked dossier retained',change("UPDATE dossier SET state='parked' WHERE scope=? AND id=? AND state='ready'",('b','d'))==1)
with conn(S) as c:check('parked bytes remain intact',c.execute("SELECT payload FROM dossier WHERE scope='b' AND id='d'").fetchone()[0]==b'other')
print('13/13 checks; local SQLite',sqlite3.sqlite_version)
