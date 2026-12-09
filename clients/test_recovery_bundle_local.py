"""Local canary only: exercise shared client for recovery bundle + separate anchor.
No provider credentials, production config, or new backup implementation.
"""
import hashlib
from contextlib import nullcontext
import importlib.util
import json
import os
import pathlib
import secrets
import shutil
import sys
import subprocess
import time
from postgres_backup_fixture import fixture
from urllib.parse import urlsplit

def main():
    origin=sys.argv[1]
    root=pathlib.Path(sys.argv[2]).resolve()
    assert os.environ.get("CI")=="true"
    u=urlsplit(origin)
    assert u.scheme=="http" and u.hostname=="127.0.0.1" and u.port
    spec=importlib.util.spec_from_file_location("backup",pathlib.Path(__file__).with_name("restic-backup.py"))
    m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    exe=pathlib.Path(shutil.which("restic")).resolve()
    def put(name,data):
        p=root/name
        with p.open("xb") as f:
            os.fchmod(f.fileno(),0o600); f.write(data)
        return p
    def config(tenant,transport,password):
        c=put(tenant+"-bundle-config.json",json.dumps(dict(schema=1,origin=origin,tenant=tenant,repository="daily",resticBinary=str(exe),resticSha256=m.file_digest(exe),transportPasswordFile=str(transport),repositoryPasswordFile=str(password))).encode())
        return m.config(c,fixture=True)
    # Existing disposable fixture A and new B repository, distinct encryption
    # passwords and scoped transport credentials. Never initialize remotely.
    transport_a=root/"transport-password"; password_a=root/"repository-password"
    transport_b=root/"anchor-transport"
    password_b=put("anchor-encryption",(secrets.token_hex(32)+"\n").encode())
    ea,env_a,_=config("fixture-a",transport_a,password_a)
    one_shot=os.environ.get('STORAGE_PG_BACKUP_PROBE')=='isolated-postgres-restic-one-shot-32m'
    if not one_shot:
        eb,env_b,_=config("fixture-b",transport_b,password_b)
        print("START anchor fixture init",flush=True)
        m.run(eb,env_b,["init","--repository-version=2"],timeout=45)
        print("PASS anchor fixture init",flush=True)
    pg_mode=os.environ.get('STORAGE_PG_BACKUP_PROBE') in ('isolated-postgres-restic','isolated-postgres-restic-32m','isolated-postgres-restic-one-shot-32m')
    if os.environ.get('GITHUB_ACTIONS')=='true':assert pg_mode,'CI must execute actual PostgreSQL fixture'
    context=fixture(root) if pg_mode else nullcontext((put('recovery-archive.bin',secrets.token_bytes(128*1024)),None,None))
    with context as (archive,foreground,restore):
        document=put("recovery-object.bin",secrets.token_bytes(4096))
        manifest=put("recovery-manifest.json",json.dumps({"schema":1,"archiveSha256":m.file_digest(archive),"objectSha256":m.file_digest(document)},sort_keys=True).encode())
        journal=put("recovery-journal.json",b'{"sequence":2,"fixture":true}')
        files=[archive] if one_shot else [archive,document,manifest,journal]
        print("START recovery bundle backup and verification",flush=True)
        if pg_mode:
            # Run the real shared client implementation inside a verified user scope.
            # The production HTTPS-only CLI is not weakened to accept a local HTTP fixture.
            runtime=pathlib.Path("/run/user")/str(os.getuid())
            env_scope={**os.environ}
            if "XDG_RUNTIME_DIR" not in env_scope and runtime.is_dir() and runtime.stat().st_uid==os.getuid():
                env_scope["XDG_RUNTIME_DIR"]=str(runtime)
            with foreground() as count:
                before=count();start=time.monotonic()
                cmd=["systemd-run","--user","--scope","--quiet","--collect","-p","MemoryMax=256M","-p","MemorySwapMax=0","-p","CPUQuota=50%","-p","TasksMax=64","-p","RuntimeMaxSec=90s","--",sys.executable,str(pathlib.Path(__file__).resolve()),"--scoped-bundle",origin,str(root)]
                run=subprocess.run(cmd,env=env_scope,capture_output=True,timeout=95)
                assert run.returncode==0,"scoped backup failed"
                data=json.loads(run.stdout)
                duration=round((time.monotonic()-start)*1000,3);after=count()
                assert after>before,"no foreground commit during scoped backup"
            print(json.dumps({"probe":"storage-logical-backup-overlap","backupMs":duration,"commitsDuringBackupInterval":after-before,"scope":data["scope"],"productionApproved":False}),flush=True)
        else:
            data=m.backup(ea,env_a,files,'recovery-bundle-fixture',full_check=True)
        assert data["byteRoundTrip"] and data["fullRepositoryCheck"] and len(data["sha256"])==len(files)
        if one_shot:
            want=data["sha256"][str(archive)]
            archive.unlink()
            restored=m.run(ea,env_a,["dump",data["snapshot"],str(archive)],timeout=30)
            assert hashlib.sha256(restored).hexdigest()==want
            print(json.dumps({"probe":"storage-insight-single-archive-roundtrip","status":"PASS",**restore(restored),"archiveSha256":want,"hostedQualified":False,"productionApproved":False}),flush=True)
            print("PASS shared Restic single archive: full check and SQL restore after local deletion",flush=True)
            return
        print("PASS recovery bundle backup and verification",flush=True)
        # Anchor is bound to the confirmed bundle snapshot, not a new backup of
        # unrelated input. This is a transport test, not a trusted monotonic ledger.
        anchor=put("recovery-anchor.json",json.dumps({"snapshot":data["snapshot"],"manifestSha256":m.file_digest(manifest),"journalSha256":m.file_digest(journal)},sort_keys=True).encode())
        print("START separate anchor backup and verification",flush=True)
        proof=m.backup(eb,env_b,[anchor],"recovery-anchor-fixture",full_check=True)
        assert proof["byteRoundTrip"] and proof["fullRepositoryCheck"]
        print("PASS separate anchor backup and verification",flush=True)
        # Cross-repository restore must fail even when the target snapshot ID is known.
        for e,env,snapshot,p in [(ea,env_a,proof["snapshot"],anchor),(eb,env_b,data["snapshot"],manifest)]:
            try: m.run(e,env,["dump",snapshot,str(p)],timeout=30)
            except ValueError: pass
            else: raise AssertionError("cross-repository restore accepted")
        print("PASS cross-repository restores denied",flush=True)
        # Delete only local synthetic input, restore from actual repository using
        # shared client command wrapper; compare against saved digests.
        saved={p:data["sha256"][str(p)] for p in files}
        saved[anchor]=proof["sha256"][str(anchor)]
        for p in saved: p.unlink()
        # Restore each confirmed snapshot once, then verify every expected file.
        # Avoid reopening the same repository for every file after the full check.
        bundle_target=root/"bundle-restored"
        anchor_target=root/"anchor-restored"
        for e,env,snapshot,target in [(ea,env_a,data["snapshot"],bundle_target),(eb,env_b,proof["snapshot"],anchor_target)]:
            target.mkdir(mode=0o700)
            m.run(e,env,["restore",snapshot,"--target",str(target)],timeout=30)
        for p,want in saved.items():
            target=anchor_target if p==anchor else bundle_target
            restored_path=target/p.relative_to(p.anchor)
            assert restored_path.is_file() and not restored_path.is_symlink()
            restored=restored_path.read_bytes()
            assert hashlib.sha256(restored).hexdigest()==want
            if p==archive and pg_mode:
                print(json.dumps({"probe":"storage-postgres-restic-roundtrip","status":"PASS",**restore(restored),"archiveSha256":want,"hostedQualified":False,"productionApproved":False}),flush=True)
        print("PASS shared Restic four-file recovery bundle and separate anchor: 5/5 byte restores after local deletion; cross-repository restores denied")
        print("LIMIT local workerd emulators; separate repository credentials, not independent physical custody or anti-rollback")

def scoped_bundle():
    assert os.environ.get("GITHUB_ACTIONS")=="true" and os.environ.get("CI")=="true"
    assert len(sys.argv)==4
    origin=sys.argv[2];root=pathlib.Path(sys.argv[3]).resolve()
    u=urlsplit(origin)
    assert u.scheme=="http" and u.hostname=="127.0.0.1" and u.port
    spec=importlib.util.spec_from_file_location("backup",pathlib.Path(__file__).with_name("restic-backup.py"))
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    assert m.scope_bounded(),"kernel scope required"
    membership=next(x[3:] for x in pathlib.Path("/proc/self/cgroup").read_text().splitlines() if x.startswith("0::"))
    group=pathlib.Path("/sys/fs/cgroup")/membership.lstrip("/")
    def read(name):return (group/name).read_text().strip()
    def counters(name):return dict((k,int(v)) for k,v in (line.split() for line in read(name).splitlines()))
    cpu=counters("cpu.stat");mem=counters("memory.events")
    exe,env,_=m.config(root/"fixture-a-bundle-config.json",fixture=True)
    one_shot=os.environ.get("STORAGE_PG_BACKUP_PROBE")=="isolated-postgres-restic-one-shot-32m"
    names=("recovery-archive.bin",) if one_shot else ("recovery-archive.bin","recovery-object.bin","recovery-manifest.json","recovery-journal.json")
    files=[root/name for name in names]
    proof=m.backup(exe,env,files,"recovery-bundle-fixture",full_check=True)
    after=counters("cpu.stat");end=counters("memory.events")
    assert end["oom"]==mem["oom"] and end["oom_kill"]==mem["oom_kill"]
    peak=int(read("memory.peak"));assert 0<peak<=256*1024**2
    proof["scope"]={"memoryPeakBytes":peak,"cpuMax":read("cpu.max"),"cpuUsageUsec":after["usage_usec"]-cpu["usage_usec"],"throttledUsec":after["throttled_usec"]-cpu["throttled_usec"],"oom":0}
    print(json.dumps(proof))

if __name__=="__main__":
    if sys.argv[1:2]==["--scoped-bundle"]:scoped_bundle()
    else:main()
