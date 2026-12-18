"""Stage-only owner adapter; no runtime, auth, browser, or server starts."""
import argparse,base64,hashlib,json,os,re,stat,subprocess,sys
from pathlib import Path
BASE="5fd71c3f73c4151fef130bab1044185496fb1ea7"
REF="refs/heads/migration/remnashop-v1.1-remnawave-3.4"
PINS={"1.1.1":("fd26e04dad7fc3326e1c1527e8a07001a7a4e4bd","1058","6ceff4b2229cac8c2391ffbef5ec3882f1f36cc4c294cb99a92cbe9edf58d942"),"1.2.1":("08521ce2848f52ec94e726cb965edeca0242bc46","1069","4e2c0bb18af7d44583c738eb5e7f8ee0c6ea7abc4e0268e19da881b8a583ac5a")}
CONTRACT="ac103eb063cab43a79ccaab05dc7dcfd244c4f014ac35d11b6a356c9d16470a9"
ORIGIN="https://pay.ci.clean-pay.dev"
IMAGES={
 "node":"docker.io/library/node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5",
 "distroless":"gcr.io/distroless/nodejs24-debian13@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe",
 "postgres":"public.ecr.aws/docker/library/postgres@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73",
 "redis":"public.ecr.aws/docker/library/redis@sha256:ff02b58f971e7d7d156a1267e283fcbbeee91773b6aa36c49dac28ecfe28eadf"}
FILES={"Dockerfile":"c761e5b958c0e349c3e36cf7af3eed605325e43b33512808580fd3cae7bf1504","package-lock.json":"ac42edd6855894a4519874429306db8d6fe78e89784c7b97d5a27f01b25c983e","package.json":"1d7b32d42f9bd456ee65de5d0707bb460fdcfc8ab163acae135e831f1ce3e8ad",".npmrc":"89570b4333de5a4920e113d299e774c671b4e83ebfe34757ad27c3960a7bd269",".dockerignore":"703bfeaa26850c1cfd9b0b86c12e9d0bc192b578307de6df4db5d317fd1175e9","scripts/remnashop-v1/ci-s0-diagnostic/prepare.sh":"c481ca7e8cf3894e46c414c1ea2e3c738cf98671810b56836dc42c877cca59a8","scripts/security/compute-public-build-contract.mjs":"866b7735def786cc153d50c224a30f11e2a1c56246c7880418c06982625e9f26"}
BROWSER_URL="https://registry.npmjs.org/@sparticuz/chromium/-/chromium-158.0.1.tgz"
BROWSER_SRI="Dke+49EVhHZTFiaNV65V7+U0WCQMvQp1cDSs14zy5lSPu5hQgkv0Z13L9JOCfTKMGImHEhN9R/BlOugLE+G5Vw=="
GITHUB={"GITHUB_ACTIONS":"true","RUNNER_ENVIRONMENT":"github-hosted","RUNNER_OS":"Linux","RUNNER_ARCH":"X64","GITHUB_REPOSITORY":"flake92/clean-pay","GITHUB_REF":REF,"GITHUB_EVENT_NAME":"push","GITHUB_RUN_ATTEMPT":"1"}
PUBLIC={"NEXT_PUBLIC_APP_URL":ORIGIN,"TURNSTILE_ENABLED":"true","TURNSTILE_SITE_KEY":"ci-turnstile-site-key-not-real","NEXT_PUBLIC_BRAND_NAME":"Clean Pay","NEXT_PUBLIC_BRAND_LOGO_URL":"/clean-pay-logo.png"}
HEX=re.compile("[0-9a-f]{64}")
ID=re.compile(r"sha256:[0-9a-f]{64}")
def need(ok,why):
    if not ok: raise ValueError(why)
def parse(b):
    def pairs(rows):
        d=dict(rows)
        need(len(d)==len(rows),"duplicate manifest key")
        return d
    return json.loads(b,object_pairs_hook=pairs)
def samekeys(d,k):
    need(type(d) is dict and set(d)==set(k.split()),"unexpected manifest shape")
def sha(b): return hashlib.sha256(b).hexdigest()
def checked_file(p,cap=200_000_000):
    fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,"rb") as f:
        s=os.fstat(f.fileno())
        need(stat.S_ISREG(s.st_mode) and 0<s.st_size<=cap,"unbounded/nonregular input")
        b=f.read(cap+1)
        need(len(b)==s.st_size,"read changed")
        return b
def absolute_dir(p):
    q=Path(p)
    need(q.is_absolute() and q.resolve(strict=True)==q and q.is_dir(),"unsafe directory")
    return q
def admit(raw,expected,env):
    need(type(expected) is str and HEX.fullmatch(expected) and sha(raw)==expected,"independent reviewed manifest SHA missing or wrong")
    m=parse(raw)
    samekeys(m,"mode run_id run_sha revision stock origin browser_archive_sha256 node_sha256")
    need(all(env.get(k)==v for k,v in GITHUB.items()),"unexpected GitHub run scope")
    need(type(m["run_sha"]) is str and re.fullmatch("[0-9a-f]{40}",m["run_sha"]) and env.get("GITHUB_SHA")==m["run_sha"],"wrong independently reviewed workflow commit")
    need(type(m["run_id"]) is str and re.fullmatch("[1-9][0-9]*",m["run_id"]) and env.get("GITHUB_RUN_ID")==m["run_id"],"wrong independently reviewed run")
    need((m["mode"],m["revision"],m["origin"])==("stage-only",BASE,ORIGIN) and m["stock"] in PINS,"incorrect mode or versions")
    for k in ("browser_archive_sha256","node_sha256"):
        need(type(m[k]) is str and HEX.fullmatch(m[k]),"missing reviewed artifact digest")
    return m
def image_metadata(raw,ref):
    ls=parse(raw)
    need(type(ls) is list and len(ls)==1,"inconsistent image inspection")
    x=ls[0]
    need(x["Os"]=="linux" and x["Architecture"]=="amd64" and ID.fullmatch(x["Id"]),"wrong image platform or ID")
    need(x["RootFS"]["Layers"] and all(ID.fullmatch(v) for v in x["RootFS"]["Layers"]),"missing image layers")
    if ref is not None:
        allowed={ref}
        if ref==IMAGES["node"]:
            allowed.update({ref.removeprefix("docker.io/"),ref.removeprefix("docker.io/library/")})
        need(any(s in allowed for s in x["RepoDigests"]),"local input ref not bound to exact registry digest")
    else:
        labels=x["Config"]["Labels"]
        need(x["Config"]["User"] in {"1001","1001:1001"} and labels["org.opencontainers.image.revision"]==BASE and labels["io.clean-pay.public-build-contract-version"]=="1" and labels["io.clean-pay.public-build-contract-sha256"]==CONTRACT,"wrong assembled image identity")
    return {"id":x["Id"],"rootfs":x["RootFS"]["Layers"],"expected_ref":ref}
def stage_admitted(m,work,runner_temp,out,node,run,read=checked_file):
    # All calls go through owner executor which captures argv, timing, streams and exit.
    # work/runner_temp/out paths and fresh write-only scratch are independently admitted by CLI.
    head,rev,lock=PINS[m["stock"]]
    for relative,h in FILES.items():
        need(sha(read(work/relative))==h,"wrong pinned source "+relative)
    need(sha(read(work/"s0-upstream/backend/uv.lock"))==lock,"wrong stock lock")
    need(sha(read(node))==m["node_sha256"],"wrong reviewed node executable")
    git=["/usr/bin/git","-C",str(work)]
    stock=["/usr/bin/git","-C",str(work/"s0-upstream")]
    def get(label,args,**kw): return run(label,args,**kw).decode().strip()
    need(get("head",git+["rev-parse","HEAD"])==BASE and not get("tracked",git+["status","--porcelain","--untracked-files=no"]),"wrong or dirty checkout")
    need(get("stock-head",stock+["rev-parse","HEAD"])==head and not get("stock-status",stock+["status","--porcelain","--untracked-files=all"]),"wrong or dirty stock checkout")
    helper=work/"scripts/security/compute-public-build-contract.mjs"
    need(get("contract-version",[str(node),str(helper),"--version"],env=PUBLIC)=="1" and get("contract",[str(node),str(helper)],env=PUBLIC)==CONTRACT,"unexpected baked origin/contract")
    # Use archive as build context so s0-upstream and untracked fixture inputs cannot leak into build.
    context=out/"context.tar"
    run("context",git+["archive","--format=tar","--output="+str(context),BASE])
    s0env={**GITHUB,"GITHUB_RUN_ID":m["run_id"],"GITHUB_SHA":m["run_sha"],"GITHUB_WORKSPACE":str(work),"RUNNER_TEMP":str(runner_temp),"GITHUB_ENV":str(out/"prepare.env"),"S0_PREP":str(runner_temp/"s0-prep"),"S0_OUT":str(runner_temp/"s0-evidence"),"S0_PIN":head,"S0_HEAD":rev}
    run("stock-prepare",["/usr/bin/bash",str(work/"scripts/remnashop-v1/ci-s0-diagnostic/prepare.sh")],env=s0env)
    browser=out/"browser.npm.tgz"
    run("browser-fetch",["/usr/bin/curl","--disable","--fail","--silent","--show-error","--proto","=https","--connect-timeout","15","--max-time","120","--max-filesize","100000000","--output",str(browser),BROWSER_URL])
    b=read(browser)
    need(sha(b)==m["browser_archive_sha256"] and base64.b64encode(hashlib.sha512(b).digest()).decode()==BROWSER_SRI,"browser archive failed hash/SRI")
    docker=["/usr/bin/docker","--config",str(out/"docker-config"),"--host","unix:///var/run/docker.sock"]
    for role in ("node","distroless","redis"):
        run("pull-"+role,docker+["pull","--platform","linux/amd64",IMAGES[role]])
    args=docker+["build","--platform","linux/amd64","--target","runner","--pull=false","--iidfile",str(out/"app.iid")]
    for k,v in {"CLEAN_PAY_RELEASE":"local","CLEAN_PAY_REVISION":BASE,"CLEAN_PAY_PUBLIC_BUILD_CONTRACT_VERSION":"1","CLEAN_PAY_PUBLIC_BUILD_CONTRACT_SHA256":CONTRACT,**{("TURNSTILE_WIDGET_ID" if k=="TURNSTILE_SITE_KEY" else k):v for k,v in PUBLIC.items()}}.items():
        args.extend(["--build-arg",k+"="+v])
    # This is the final potentially network-facing action. Subsequent calls inspect local daemon only.
    run("build-runner",args+["-"],stdin=context)
    iid=read(out/"app.iid").decode().strip()
    need(ID.fullmatch(iid),"unexpected build IID")
    images={k:image_metadata(run("inspect-"+k,docker+["image","inspect",v]),v) for k,v in IMAGES.items()}
    app=image_metadata(run("inspect-app",docker+["image","inspect",iid]),None)
    need(app["id"]==iid,"built image changed")
    return {"phase":"staging-only","runtime_verified":False,"launch_authorized":False,"checkout":BASE,"stock":{"release":m["stock"],"commit":head,"revision":rev},"browser":{"artifact_sha256":sha(b),"extracted":False,"admitted":False},"images":images,"cleanpay_image":app,"build_contract":CONTRACT}

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--execute-reviewed-stage-only",action="store_true")
    p.add_argument("--manifest",type=Path)
    p.add_argument("--reviewed-sha")
    p.add_argument("--work",type=Path)
    p.add_argument("--node",type=Path)
    a=p.parse_args()
    out=None
    try:
        need(a.execute_reviewed_stage_only and all([a.manifest,a.reviewed_sha,a.work,a.node]),"no explicit independently reviewed staging manifest")
        need(os.geteuid()!=0,"do not stage as root")
        m=admit(checked_file(a.manifest,10000),a.reviewed_sha,os.environ)
        work=absolute_dir(a.work)
        runner=absolute_dir(os.environ["RUNNER_TEMP"])
        need((runner/"s0-prep").exists() is False and (runner/"s0-evidence").exists() is False,"stock preparation scratch not fresh")
        need(a.node.is_absolute() and a.node.resolve(strict=True)==a.node and os.access(a.node,os.X_OK),"unsafe node path")
        sock=Path("/var/run/docker.sock").stat()
        need(stat.S_ISSOCK(sock.st_mode),"local Docker daemon not admitted")
        out=runner/f"cleanpay-stage-{m['run_id']}-{m['stock']}"
        out.mkdir(mode=0o700)
        (out/"home").mkdir(mode=0o700)
        (out/"docker-config").mkdir(mode=0o700)
        (out/"prepare.env").touch(mode=0o600,exist_ok=False)
        (out/"manifest.json").write_bytes(checked_file(a.manifest,10000))
        need(sha((out/"manifest.json").read_bytes())==a.reviewed_sha,"manifest changed")
        (out/"plan.json").write_text(json.dumps({"mode":"stage-only","version":m["stock"],"revision":BASE,"reviewed_sha":a.reviewed_sha,"daemon_socket_dev_inode":[sock.st_dev,sock.st_ino],"no_runtime":True}))
        def run(label,argv,env=None,stdin=None):
            # No inherited credential/config/proxy/etc.; only audited synthetic public args.
            ce={"PATH":"/usr/bin:/bin:/usr/local/bin","HOME":str(out/"home"),"LANG":"C.UTF-8","DOCKER_BUILDKIT":"1",**(env or {})}
            (out/(label+".argv.json")).write_text(json.dumps(argv))
            with (out/(label+".stdout")).open("xb") as stdout,(out/(label+".stderr")).open("xb") as stderr:
                if stdin:
                    with stdin.open("rb") as inp:
                        r=subprocess.run(argv,cwd=work,env=ce,stdin=inp,stdout=stdout,stderr=stderr,timeout=1200)
                else: r=subprocess.run(argv,cwd=work,env=ce,stdin=subprocess.DEVNULL,stdout=stdout,stderr=stderr,timeout=1200)
            (out/(label+".exit")).write_text(str(r.returncode)+"\n")
            need(r.returncode==0,"staging step failed: "+label)
            return checked_file(out/(label+".stdout"),4_000_000) if (out/(label+".stdout")).stat().st_size else b""
        result=stage_admitted(m,work,runner,out,a.node,run)
        check=Path("/var/run/docker.sock").stat()
        need((check.st_dev,check.st_ino)==(sock.st_dev,sock.st_ino),"Docker daemon socket changed")
        result["daemon_socket_dev_inode"]=[sock.st_dev,sock.st_ino]
        result["reviewed_manifest_sha"]=a.reviewed_sha
        raw=(json.dumps(result,sort_keys=True,separators=(",",":"))+"\n").encode()
        (out/"staging-observation.json").write_bytes(raw)
        print("STAGED_ONLY "+sha(raw))
        return 0
    except (ValueError,KeyError,AttributeError,OSError,TypeError,subprocess.SubprocessError) as exc:
        if out is not None and (out/"plan.json").is_file():
            (out/"blocked.txt").write_text(type(exc).__name__+"\n"+str(exc)+"\n")
        print("BLOCKED: stage-only preparation failed", file=sys.stderr)
        return 78
if __name__=="__main__":
    raise SystemExit(main())
