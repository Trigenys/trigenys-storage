"""Local canary only: exercise shared client for recovery bundle + separate anchor.
No provider credentials, production config, or new backup implementation.
"""
import hashlib
import importlib.util
import json
import os
import pathlib
import secrets
import shutil
import sys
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
    eb,env_b,_=config("fixture-b",transport_b,password_b)
    print("START anchor fixture init",flush=True)
    m.run(eb,env_b,["init","--repository-version=2"],timeout=45)
    print("PASS anchor fixture init",flush=True)
    archive=put("recovery-archive.bin",secrets.token_bytes(128*1024))
    document=put("recovery-object.bin",secrets.token_bytes(4096))
    manifest=put("recovery-manifest.json",json.dumps({"schema":1,"archiveSha256":m.file_digest(archive),"objectSha256":m.file_digest(document)},sort_keys=True).encode())
    journal=put("recovery-journal.json",b'{"sequence":2,"fixture":true}')
    files=[archive,document,manifest,journal]
    print("START recovery bundle backup and verification",flush=True)
    data=m.backup(ea,env_a,files,"recovery-bundle-fixture",full_check=True)
    assert data["byteRoundTrip"] and data["fullRepositoryCheck"] and len(data["sha256"])==4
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
    for p,want in saved.items():
        e,env,snapshot=(eb,env_b,proof["snapshot"]) if p==anchor else (ea,env_a,data["snapshot"])
        assert hashlib.sha256(m.run(e,env,["dump",snapshot,str(p)],timeout=30)).hexdigest()==want
    print("PASS shared Restic four-file recovery bundle and separate anchor: 5/5 byte restores after local deletion; cross-repository restores denied")
    print("LIMIT local workerd emulators; separate repository credentials, not independent physical custody or anti-rollback")

if __name__=="__main__": main()
