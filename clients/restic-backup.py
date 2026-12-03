#!/usr/bin/env python3
"""Shared Trigenys Storage REST client. No permanent process or automatic repo init.
Production CLI only permits HTTPS and explicit configured repository, binary and private files.
Never displays credentials, restic stderr or plaintext. No deletes/retention.
"""
import argparse, datetime, hashlib, json, os, re, shutil, stat, subprocess, sys, tempfile
from pathlib import Path
from urllib.parse import urlsplit

def require(ok,msg):
    if not ok:raise ValueError(msg)
def digest(stream):
    h=hashlib.sha256()
    for chunk in iter(lambda:stream.read(1024*1024),b""):h.update(chunk)
    return h.hexdigest()
def file_digest(path):
    with path.open("rb") as f:return digest(f)
def private(path):
    require(path.is_absolute() and not path.is_symlink() and path.resolve()==path,"absolute non-symlink path required")
    st=path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,"owner-only file required")
    return path
def config(path,*,fixture=False):
    private(path)
    require(path.stat().st_size<=8192,"configuration size")
    d=json.loads(path.read_text())
    require(set(d)=={"schema","origin","tenant","repository","resticBinary","resticSha256","transportPasswordFile","repositoryPasswordFile"} and d["schema"]==1,"config schema")
    for k in ("tenant","repository"):require(type(d[k]) is str and re.fullmatch(r"[a-z][a-z0-9-]{1,39}",d[k]),"repository identity")
    u=urlsplit(d["origin"])
    require((u.scheme=="https" or fixture and u.scheme=="http" and u.hostname=="127.0.0.1") and u.hostname and not u.username and not u.password and u.path=="" and not u.query and not u.fragment,"explicit HTTPS origin required")
    exe=Path(d["resticBinary"]);require(exe.is_absolute() and exe.is_file() and not exe.is_symlink() and re.fullmatch(r"[0-9a-f]{64}",d["resticSha256"]) and file_digest(exe)==d["resticSha256"],"approved Restic binary required")
    transport=private(Path(d["transportPasswordFile"]));password=private(Path(d["repositoryPasswordFile"]))
    require(transport!=password and transport.stat().st_size<=257 and password.stat().st_size<=4096,"distinct bounded credentials")
    token=transport.read_text().rstrip("\n")
    require(re.fullmatch(r"[\x21-\x7e]{32,256}",token) and password.stat().st_size>=20 and token!=password.read_text().rstrip("\n"),"distinct strong credentials required")
    # Allowlist inherited runtime env; no unrelated app secrets or backend variables.
    e={k:os.environ[k] for k in ("PATH","HOME","LANG","LC_ALL","SSL_CERT_FILE","SSL_CERT_DIR") if k in os.environ}
    e.update(RESTIC_REPOSITORY="rest:"+d["origin"]+"/v1/backup-repositories/"+d["tenant"]+"/"+d["repository"]+"/",RESTIC_REST_USERNAME=d["tenant"],RESTIC_REST_PASSWORD=token,RESTIC_PASSWORD_FILE=str(password),GOMAXPROCS="1",GOMEMLIMIT="128MiB")
    return exe,e,d
def run(exe,env,args,stdout=None,timeout=600):
    r=subprocess.run([str(exe),"--no-cache","-o","rest.connections=2",*args],env=env,stdout=subprocess.PIPE if stdout is None else stdout,stderr=subprocess.PIPE,stdin=subprocess.DEVNULL,timeout=timeout)
    require(r.returncode==0,"Restic failed (exit "+str(r.returncode)+"); private output withheld")
    return r.stdout
def capacity():
    with open("/proc/meminfo") as f:
        mem=next(int(l.split()[1]) for l in f if l.startswith("MemAvailable:"))
    require(mem>=600000,"insufficient host memory")
def backup(exe,env,files,tag,*,full_check=False):
    require(len(files) and len(files)<=32 and len(set(files))==len(files),"bounded unique files required")
    require(re.fullmatch(r"[a-zA-Z0-9._-]{1,80}",tag),"tag bounds")
    sources=[private(p) for p in files]
    require(shutil.disk_usage(tempfile.gettempdir()).free>=1024**3+max(p.stat().st_size for p in sources),"insufficient temporary recovery disk")
    hashes={str(p):file_digest(p) for p in sources}
    capacity()
    raw=run(exe,env,["backup","--json","--tag",tag,"--",*hashes])
    summary=[x for line in raw.splitlines() if (x:=json.loads(line)).get("message_type")=="summary"]
    require(len(summary)==1 and re.fullmatch(r"[a-f0-9]{8,64}",summary[0].get("snapshot_id","")),"snapshot not confirmed")
    snap=summary[0]["snapshot_id"]
    if full_check:run(exe,env,["check","--read-data"])
    for path,wanted in hashes.items():
        with tempfile.TemporaryFile() as f:
            run(exe,env,["dump",snap,path],stdout=f);f.seek(0)
            require(digest(f)==wanted and file_digest(private(Path(path)))==wanted,"restored bytes or source changed")
    return {"snapshot":snap,"sha256":hashes,"verifiedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"byteRoundTrip":True,"fullRepositoryCheck":full_check}
def scope_bounded(root=Path("/sys/fs/cgroup"),membership=Path("/proc/self/cgroup")):
    """Verify kernel-enforced limits, not merely requested systemd properties."""
    try:
        lines=[line[3:] for line in membership.read_text().splitlines() if line.startswith("0::")]
        if len(lines)!=1 or not lines[0].startswith("/") or ".." in Path(lines[0]).parts:return False
        current=root/lines[0].lstrip("/")
        memory=(current/"memory.max").read_text().strip()
        swap=(current/"memory.swap.max").read_text().strip()
        quota,period=(current/"cpu.max").read_text().split()
        pids=(current/"pids.max").read_text().strip()
        return (memory.isdigit() and 0<int(memory)<=256*1024**2 and swap=="0"
                and quota.isdigit() and period.isdigit() and 0<int(quota)*2<=int(period)
                and pids.isdigit() and 0<int(pids)<=64)
    except (OSError,ValueError):return False

def enter_scope():
    if scope_bounded():return
    require(os.environ.get("TRIGENYS_BACKUP_SCOPE_ATTEMPTED")!="1","kernel resource limits unavailable; no backup started")
    systemd=shutil.which("systemd-run")
    require(systemd is not None,"systemd-run unavailable; no backup started")
    # Start a transient scope, never enable linger or modify a systemd service.
    env={k:os.environ[k] for k in ("PATH","HOME","LANG","LC_ALL","SSL_CERT_FILE","SSL_CERT_DIR","XDG_RUNTIME_DIR","DBUS_SESSION_BUS_ADDRESS") if k in os.environ}
    if os.getuid()!=0 and "XDG_RUNTIME_DIR" not in env:
        runtime=Path("/run/user")/str(os.getuid())
        if runtime.is_dir() and runtime.stat().st_uid==os.getuid():env["XDG_RUNTIME_DIR"]=str(runtime)
    env["TRIGENYS_BACKUP_SCOPE_ATTEMPTED"]="1"
    args=[systemd,*(("--user",) if os.getuid()!=0 else ())]
    args.extend(["--scope","--quiet","--collect","-p","MemoryMax=256M","-p","MemorySwapMax=0","-p","CPUQuota=50%","-p","TasksMax=64","-p","RuntimeMaxSec=480s","--",sys.executable,str(Path(__file__).resolve()),*sys.argv[1:]])
    status=subprocess.run(args,env=env,stdin=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=490).returncode
    raise SystemExit(status if status else 0)

def main():
    os.umask(0o077)
    enter_scope()
    if sys.argv[1:]==["--probe"]:
        print("TRIGENYS_BACKUP_SCOPE_OK");return
    p=argparse.ArgumentParser();p.add_argument("--config",type=Path,required=True)
    g=p.add_mutually_exclusive_group(required=True);g.add_argument("--plan",action="store_true");g.add_argument("--init",action="store_true");g.add_argument("--backup",nargs="+",type=Path)
    p.add_argument("--tag",default="backup");p.add_argument("--full-check",action="store_true");a=p.parse_args()
    exe,env,d=config(a.config)
    if a.plan:print("TRIGENYS_BACKUP_PLAN_OK (local config only)");return
    capacity()
    if a.init:
        # Explicit init only, server refuses changed config; never infer from arbitrary errors.
        run(exe,env,["init","--repository-version=2"]);print("TRIGENYS_BACKUP_REPO_INITIALIZED");return
    result=backup(exe,env,a.backup,a.tag,full_check=a.full_check)
    print(json.dumps(result,sort_keys=True))
    print("TRIGENYS_OFFSITE_BACKUP_VERIFIED")
if __name__=="__main__":
    try:main()
    except (ValueError,OSError,subprocess.SubprocessError) as e:
        # Never echo paths, config values or subprocess details on unexpected exceptions.
        print("Backup stopped: "+(str(e) if type(e) is ValueError and not isinstance(e,json.JSONDecodeError) else "local I/O or client failure"),flush=True)
        raise SystemExit(1)
