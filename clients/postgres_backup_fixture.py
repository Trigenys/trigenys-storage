"""Disposable PostgreSQL fixture for the existing local Restic canary.
No production data, credentials, published ports, or cross-repository checkout.
"""
import contextlib
import json
import os
import pathlib
import secrets
import subprocess
import time

IMAGE="postgres@sha256:d755a91aff87574a57060f86ecc0d55f83ccb51ceec6ec6f904c1210d018d998"
DB="backup_fixture"
TARGET="backup_restore"

def docker(*args, data=None, env=None, timeout=30):
    r=subprocess.run(["docker",*args],input=data,capture_output=True,env=env,timeout=timeout)
    assert r.returncode==0, "fixture docker command failed: "+args[0]
    return r.stdout

@contextlib.contextmanager
def fixture(root):
    assert os.environ.get("GITHUB_ACTIONS")=="true" and os.environ.get("CI")=="true"
    assert not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT")
    ctx=json.loads(docker("context","inspect"))
    assert len(ctx)==1 and ctx[0]["Endpoints"]["docker"]["Host"].startswith("unix://")
    docker("image","inspect",IMAGE)
    name="storage-pg-backup-"+secrets.token_hex(8)
    created=False
    try:
        docker("run","--pull=never","--rm","-d","--network","none","--name",name,
               "--label","trigenys.storage.fixture=logical-backup","-e","POSTGRES_PASSWORD",
               "-e","POSTGRES_DB="+DB,IMAGE,env={**os.environ,"POSTGRES_PASSWORD":secrets.token_hex(32)})
        created=True
        for _ in range(40):
            r=subprocess.run(["docker","exec",name,"pg_isready","-h","127.0.0.1","-U","postgres","-d",DB],capture_output=True,timeout=3)
            if r.returncode==0:break
            time.sleep(.5)
        else:raise AssertionError("fixture database readiness")
        def sql(query,db=DB):
            return docker("exec","-i",name,"psql","-X","-qAt","-U","postgres","-d",db,"-v","ON_ERROR_STOP=1",data=query.encode()).decode().strip()
        assert sql("SHOW server_version").startswith("16.16")
        sql("""CREATE TABLE ledger(id bigint PRIMARY KEY, amount integer NOT NULL CHECK(amount=1000), payload text NOT NULL);
          INSERT INTO ledger SELECT g,1000,md5(g::text) FROM generate_series(1,10000) g;
          CREATE TABLE concurrent_event(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, amount integer NOT NULL CHECK(amount=1000));""")
        def oracle(db):
            return sql("""SELECT count(*)||':'||sum(amount)||':'||encode(sha256(convert_to(string_agg(id::text||':'||amount::text||':'||payload,',' ORDER BY id),'UTF8')),'hex') FROM ledger;""",db)
        large=os.environ.get("STORAGE_PG_BACKUP_PROBE") in ("isolated-postgres-restic-32m","isolated-postgres-restic-one-shot-32m")
        if large:
            sql("""CREATE TABLE synthetic_payload(id integer PRIMARY KEY,payload bytea NOT NULL CHECK(octet_length(payload)=4096));
              INSERT INTO synthetic_payload SELECT i,decode(string_agg(md5(i::text||':'||j::text),'' ORDER BY j),'hex')
              FROM generate_series(1,8192) i CROSS JOIN generate_series(1,256) j GROUP BY i;""")
        def payload_oracle(db):
            return sql("""SELECT count(*)||':'||sum(octet_length(payload))||':'||encode(sha256(convert_to(string_agg(encode(sha256(payload),'hex'),'' ORDER BY id),'UTF8')),'hex') FROM synthetic_payload""",db)
        payload_expected=payload_oracle(DB) if large else None
        if large:assert payload_expected.startswith("8192:33554432:")
        expected=oracle(DB)
        archive=root/"recovery-archive.bin"
        start=time.monotonic()
        dump=docker("exec",name,"pg_dump","-U","postgres","-Fc","--lock-wait-timeout=2s",DB)
        dump_ms=round((time.monotonic()-start)*1000,3)
        assert dump.startswith(b"PGDMP") and 0<len(dump)<(64 if large else 8)*1024*1024
        with archive.open("xb") as f:
            os.fchmod(f.fileno(),0o600);f.write(dump);f.flush();os.fsync(f.fileno())
        def count():return int(sql("SELECT count(*) FROM concurrent_event"))
        @contextlib.contextmanager
        def foreground():
            script=b"INSERT INTO concurrent_event(amount) VALUES(1000);\n"
            docker("exec","-i",name,"sh","-c","cat > /tmp/storage-fixture.sql",data=script)
            # Bounded offered foreground writes; no external connection.
            p=subprocess.Popen(["docker","exec",name,"pgbench","-n","-U","postgres","-d",DB,"-c","2","-j","2","-R","40","-T","15","-f","/tmp/storage-fixture.sql"],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
            try:
                deadline=time.monotonic()+5
                while count()<10:
                    assert p.poll() is None and time.monotonic()<deadline,"foreground not ready"
                    time.sleep(.05)
                yield count
                out,err=p.communicate(timeout=25)
                assert p.returncode==0,"foreground pgbench failed"
                assert count()>=100,"insufficient foreground writes"
                assert sql("SELECT count(*) FROM concurrent_event WHERE amount<>1000")=="0"
            finally:
                if p.poll() is None:p.kill();p.communicate(timeout=5)
        def restore(data):
            assert data.startswith(b"PGDMP")
            docker("exec",name,"createdb","-U","postgres",TARGET)
            start=time.monotonic()
            docker("exec","-i",name,"pg_restore","-U","postgres","--exit-on-error","-d",TARGET,data=data)
            elapsed=round((time.monotonic()-start)*1000,3)
            assert oracle(TARGET)==expected and oracle(DB)==expected
            if large:assert payload_oracle(TARGET)==payload_expected==payload_oracle(DB)
            assert sql("SELECT count(*) FROM concurrent_event",TARGET)=="0"
            assert count()>=100,"source post-snapshot writes missing"
            return {"profile":"32m" if large else "baseline","syntheticPayloadBytes":33554432 if large else 0,"postgresMajor":16,"rows":10000,"restoredConcurrentRows":0,"sourceConcurrentRows":count(),"dumpBytes":len(data),"dumpMs":dump_ms,"restoreMs":elapsed,"sourceUnchanged":True}
        yield archive,foreground,restore
    finally:
        if created:docker("rm","-f",name)
