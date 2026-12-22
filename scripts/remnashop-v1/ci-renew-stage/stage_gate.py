"""One-shot admission for a staged build. Never grants runtime permission."""
import hashlib,json,os,re,subprocess,sys,tempfile
from pathlib import Path
from stage_prepare import BASE, REF, ORIGIN, PINS, CONTRACT
REPO="flake92/clean-pay"
REPO_ID=1275097006
ACTOR_ID=80347136
ACTOR="flake92"
DIR="scripts/remnashop-v1/ci-renew-stage"
WF=".github/workflows/cleanpay-renew-stage.yml"
MARKER=".github/cleanpay-renew-stage.once"
SPEC=DIR+"/reviewed-stage.json"
# Frozen as part of externally approved C; not derived from the checkout while running.
# Byte provenance checked offline; C still requires independent approval before publication.
PINNED_REVIEWED_SPEC_SHA="772e6cfcbf6dc402e899a4196740203b9d07063de502f59f5d4f56df18778a84"
C_FILES=sorted([WF,SPEC,DIR+"/stage_gate.py",DIR+"/stage_prepare.py"])
HEX=re.compile(r"[0-9a-f]{64}")
OID=re.compile(r"[0-9a-f]{40}")
def require(ok,why):
    if not ok: raise ValueError(why)
def sha(b): return hashlib.sha256(b).hexdigest()
def parse(raw):
    def pairs(items):
        d=dict(items)
        require(len(items)==len(d),"duplicate JSON member")
        return d
    return json.loads(raw,object_pairs_hook=pairs)
def tree_admit(env,event,git,pinned):
    for k,v in {"GITHUB_ACTIONS":"true","RUNNER_ENVIRONMENT":"github-hosted","RUNNER_OS":"Linux","RUNNER_ARCH":"X64","GITHUB_REPOSITORY":REPO,"GITHUB_REPOSITORY_ID":str(REPO_ID),"GITHUB_REF":REF,"GITHUB_EVENT_NAME":"push","GITHUB_RUN_ATTEMPT":"1","GITHUB_ACTOR":ACTOR,"GITHUB_ACTOR_ID":str(ACTOR_ID),"GITHUB_TRIGGERING_ACTOR":ACTOR}.items():
        require(env.get(k)==v,"wrong hosted actor/repo/branch/event: "+k)
    require(event["repository"]["id"]==REPO_ID and event["repository"]["full_name"]==REPO and event["sender"]["id"]==ACTOR_ID and event["sender"]["type"]=="User" and event["sender"]["login"]==ACTOR,"unexpected event actor/repository")
    require(event["ref"]==REF and event["before"]==BASE and all(event[k] is False for k in ("created","forced","deleted")),"not an exact normal push")
    M=git("rev-parse","HEAD").strip()
    require(OID.fullmatch(M) and env.get("GITHUB_SHA")==M and event["after"]==M,"wrong event head")
    m=git("rev-list","--parents","-n1",M).split()
    require(len(m)==2 and m[0]==M and OID.fullmatch(m[1]),"wrong marker parent")
    C=m[1]
    require(git("rev-list","--parents","-n1",C).split()==[C,BASE],"wrong reviewed parent")
    require(git("diff","--name-status","--no-renames",BASE,C).splitlines()==["A\t"+p for p in C_FILES],"wrong reviewed file set")
    require(git("diff","--name-status","--no-renames",C,M).splitlines()==["A\t"+MARKER],"wrong marker change")
    for commit,path in [(C,p) for p in C_FILES]+[(M,MARKER)]:
        row=git("ls-tree",commit,"--",path).rstrip("\n")
        require(re.fullmatch(r"100644 blob [0-9a-f]{40}\t"+re.escape(path),row),"wrong Git object mode")
    require(type(pinned) is str and HEX.fullmatch(pinned) is not None,"independent static spec review is missing")
    raw=git("show",C+":"+SPEC).encode()
    require(sha(raw)==pinned,"reviewed static spec checksum mismatch")
    marker=f"RENEW-STAGE-ONLY\nbase={BASE}\ncode={C}\nspec={pinned}\n"
    require(git("show",M+":"+MARKER)==marker,"marker does not bind exact code and static spec")
    s=parse(raw)
    require(type(s) is dict and set(s)=={"mode","revision","origin","build_contract","node_sha256","browser_archive_sha256"} and (s["mode"],s["revision"],s["origin"],s["build_contract"])==("stage-only",BASE,ORIGIN,CONTRACT),"wrong reviewed static spec")
    for name in ("node_sha256","browser_archive_sha256"):
        require(type(s[name]) is str and HEX.fullmatch(s[name]) is not None,"unreviewed exact executable/archive digest: "+name)
    version=env.get("STAGE_STOCK")
    require(version in PINS and tuple(PINS[version][:2])==(env.get("STAGE_PIN"),env.get("STAGE_HEAD")),"wrong frozen matrix")
    run_id=env.get("GITHUB_RUN_ID")
    require(type(run_id) is str and re.fullmatch("[1-9][0-9]*",run_id),"wrong GitHub-provided run ID")
    # Derive dynamic run binding separately from authenticated hosted event.
    # This generated envelope is not independent evidence; the pinned static digest is.
    return {"mode":"stage-only","run_id":run_id,"run_sha":M,"revision":BASE,"stock":version,"origin":ORIGIN,"node_sha256":s["node_sha256"],"browser_archive_sha256":s["browser_archive_sha256"]}
def main():
    try:
        require(len(sys.argv)==2 and sys.argv[1] in {"check","stage"},"choose check or stage")
        env=os.environ
        workspace=Path(env["GITHUB_WORKSPACE"])
        require(workspace.is_absolute() and workspace.resolve(strict=True)==workspace,"workspace not canonical")
        def git(*argv):
            return subprocess.check_output(["/usr/bin/git","-C",str(workspace),*argv],text=True,stderr=subprocess.PIPE,timeout=15,env={"PATH":"/usr/bin:/bin","HOME":"/nonexistent"})
        import stage_prepare
        event=parse(stage_prepare.checked_file(Path(env["GITHUB_EVENT_PATH"]),5_000_000))
        expected=tree_admit(env,event,git,PINNED_REVIEWED_SPEC_SHA)
        require(not git("status","--porcelain","--untracked-files=no"),"reviewed workflow checkout dirty")
        print("STAGE_ADMISSION_ONLY: static candidate and hosted identity match; no runtime authorization")
        if sys.argv[1]=="check": return 0
        require(os.geteuid()!=0,"root launch rejected")
        node=Path(env["STAGE_NODE"]).resolve(strict=True)
        temp=stage_prepare.absolute_dir(env["RUNNER_TEMP"])
        with tempfile.TemporaryDirectory(prefix="renew-stage-envelope.",dir=temp) as path:
            manifest=Path(path)/"manifest.json"
            body=json.dumps(expected,separators=(",",":"),sort_keys=True).encode()
            manifest.write_bytes(body)
            sys.argv=[str(stage_prepare.__file__),"--execute-reviewed-stage-only","--manifest",str(manifest),"--reviewed-sha",sha(body),"--work",str(workspace/"stage-src"),"--node",str(node)]
            return stage_prepare.main()
    except (ValueError,KeyError,TypeError,OSError,subprocess.SubprocessError) as exc:
        print("BLOCKED: stage-only admission rejected", file=sys.stderr)
        return 78
if __name__=="__main__": raise SystemExit(main())
