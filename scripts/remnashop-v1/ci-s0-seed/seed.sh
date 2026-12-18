#!/usr/bin/env bash
# Separate, opt-in S0 seed derivative; baseline schema.sh is unchanged.
set +x
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
die() { printf 'BLOCKED: %s\n' "$*" >&2; exit 78; }

: "${S0_HEAD:?}" "${S0_PIN:?}" "${S0_SRC:?}" "${S0_PREP:?}" "${S0_OUT:?}" "${S0_PY:?}" "${S0_PG_IMAGE:?}" "${RUNNER_TEMP:?}" "${GITHUB_WORKSPACE:?}"
[[ "${S0_SEED_MODE:-}" == synthetic-fixture-v1 && "${S0_SEED_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || die 'explicit synthetic seed mode and module digest required'
seed_module="$GITHUB_WORKSPACE/scripts/remnashop-v1/ci-s0-seed/seed.py"
[[ -f "$seed_module" && ! -L "$seed_module" && "$(realpath -e -- "$seed_module")" == "$seed_module" ]] || die 'unexpected seed module path'
printf '%s  %s\n' "$S0_SEED_SHA256" "$seed_module" | sha256sum --strict -c >/dev/null || die 'seed module digest mismatch'
case "$S0_HEAD:$S0_PIN" in
  1058:fd26e04dad7fc3326e1c1527e8a07001a7a4e4bd|1069:08521ce2848f52ec94e726cb965edeca0242bc46) ;;
  *) die "unknown version pin" ;;
esac
[[ "$S0_PG_IMAGE" == public.ecr.aws/docker/library/postgres@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73 ]] || die 'unexpected image'
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux && "${RUNNER_ARCH:-}" == X64 ]] || die 'hosted Linux x64 required'
[[ -z "${DOCKER_CONFIG:-}" && -S /var/run/docker.sock ]] || die 'unexpected Docker configuration'
[[ "$S0_OUT" == "$RUNNER_TEMP/"* && "$S0_PREP" == "$RUNNER_TEMP/"* ]] || die 'unexpected scratch parent'
[[ "$S0_OUT" != "$S0_PREP" && -d "$S0_OUT" && "$(realpath -e "$S0_OUT")" == "$S0_OUT" ]] || die 'unexpected evidence path'
[[ "$S0_SRC" == "$GITHUB_WORKSPACE/s0-upstream/backend" &&
   "$(realpath -e -- "$S0_SRC")" == "$S0_SRC" ]] || die 'unexpected source path'
[[ "$S0_PY" == "$S0_SRC/.venv/bin/python" && -x "$S0_PY" &&
   "$(realpath -e -- "$S0_PY")" == "$S0_PREP/python/bin/python3.12" ]] || die 'unexpected Python path or target'
[[ -r "$S0_SRC/alembic.ini" && ! -e "$S0_SRC/.env" && ! -e "$S0_SRC/../.env" && ! -e "$S0_SRC/../../.env" ]] || die 'missing Alembic config or detected dotenv'
[[ "$(id -u)" != 0 && "$(id -g)" != 0 && "$(id -u)" == "$(id -ru)" && "$(id -g)" == "$(id -rg)" ]] || die 'nonroot runner required'
[[ "$(git -C "$S0_SRC" rev-parse HEAD)" == "$S0_PIN" ]] || die 'source git pin mismatch'
git -C "$S0_SRC" diff --quiet "$S0_PIN" -- || die 'worktree differs from the exact stock Git pin'
[[ -z "$(git -C "$S0_SRC" ls-files --others --exclude-standard -- .)" ]] || die 'unexpected untracked backend files'
lock=$(sha256sum "$S0_SRC/uv.lock"); lock=${lock%% *}
case "$S0_HEAD:$lock" in
  1058:6ceff4b2229cac8c2391ffbef5ec3882f1f36cc4c294cb99a92cbe9edf58d942|1069:4e2c0bb18af7d44583c738eb5e7f8ee0c6ea7abc4e0268e19da881b8a583ac5a) ;;
  *) die 'source lock mismatch' ;;
esac
[[ "$("$S0_PY" -I -S -V)" == 'Python 3.12.16' ]] || die 'wrong Python version'
avail=$(df -B1 --output=avail "$S0_PREP" | tail -1)
mem=$(awk '$1 == "MemAvailable:" {print $2}' /proc/meminfo)
[[ "$avail" =~ ^[0-9]+$ && "$mem" =~ ^[0-9]+$ && "$avail" -ge 1073741824 && "$mem" -ge 1048576 ]] || die 'requires at least 1 GiB available disk and RAM'
[[ "$(findmnt -n -o FSTYPE --target "$S0_PREP")" != tmpfs ]] || die 'non-RAM scratch required'

[[ "$S0_OUT" == "$RUNNER_TEMP/s0-evidence" && "$S0_PREP" == "$RUNNER_TEMP/s0-prep" && "$(stat -c '%u:%a' "$S0_OUT")" == "$(id -u):700" ]] || die 'unexpected owned evidence staging'
run=$(mktemp -d "$S0_PREP/s0-db.XXXXXXXXXX")
docker_local() { timeout --kill-after=5s 45s docker -H unix:///var/run/docker.sock "$@"; }
cid=
cleanup() {
  local rc=$? cleanup_rc=0
  set +e
  if [[ "$cid" =~ ^[0-9a-f]{64}$ ]]; then
    docker_local logs "$cid" >"$run/postgres.stdout" 2>"$run/postgres.stderr"
    scrub postgres.stdout || cleanup_rc=1
    scrub postgres.stderr || cleanup_rc=1
    if ! docker_local rm -fv "$cid" >"$S0_OUT/cleanup.stdout.log" 2>"$S0_OUT/cleanup.stderr.log"; then
      cleanup_rc=1
    fi
  fi
  rm -f -- "$run/pg.env" "$run/runtime.env" "$run/identity.json" "$run/seed.py" "$run/seed.digest" "$run/seed.claim"
  rm -f -- "$run/"*.stdout "$run/"*.stderr
  if (( rc == 0 && cleanup_rc != 0 )); then rc=1; fi
  printf '%s\n' "$cleanup_rc" > "$S0_OUT/cleanup.exit.txt"
  printf '%s\n' "$rc" > "$S0_OUT/schema.exit.txt"
  exit "$rc"
}
scrub() {
  "$S0_PY" -I -B - "$run" "$S0_OUT" "$1" <<'SCRUB'
from pathlib import Path
import sys
run, out = map(Path, sys.argv[1:3])
name = sys.argv[3]
data = (run/name).read_bytes()
for line in (run/"runtime.env").read_bytes().splitlines():
    key, val = line.split(b"=", 1)
    if key in {b"DATABASE_PASSWORD", b"DATABASE_NAME", b"APP_CRYPT_KEY", b"APP_JWT_SECRET", b"REMNAWAVE_TOKEN"} and val:
        data = data.replace(val, b"[synthetic-credential-redacted]")
(out/(name + ".log")).write_bytes(data)
SCRUB
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$run/home" "$run/media"
password=$(openssl rand -hex 32)
jwt=$(openssl rand -hex 32)
fernet=$(openssl rand -base64 32 | tr '/+' '_-')
db=cleanpay_synthetic_renew_s0
install -m 0600 -- "$seed_module" "$run/seed.py"
printf '%s\n' "$S0_SEED_SHA256" >"$run/seed.digest"
printf 'POSTGRES_DB=%s\nPOSTGRES_USER=postgres\nPOSTGRES_PASSWORD=%s\nPOSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=peer\n' "$db" "$password" >"$run/pg.env"
printf '%s\n' "HOME=$run/home" "APP_MEDIA_DIR=$run/media" "APP_DOMAIN=s0.example.invalid" "APP_CRYPT_KEY=$fernet" "APP_JWT_SECRET=$jwt" \
  "BOT_API_URL=http://127.0.0.1:9" "REMNAWAVE_HOST=http://127.0.0.1:9" "REMNAWAVE_TOKEN=$jwt" \
  'REDIS_HOST=127.0.0.1' 'REDIS_PORT=9' \
  "DATABASE_NAME=$db" "DATABASE_PASSWORD=$password" 'DATABASE_HOST=127.0.0.1' 'DATABASE_PORT=5432' \
  'DATABASE_USER=postgres' >"$run/runtime.env"
unset password jwt fernet

{
  printf 'kind=live migrations and synthetic fixture; no application/payment/worker started\n'
  printf 'source=%s head=%s lock=%s image=%s\n' "$S0_PIN" "$S0_HEAD" "$lock" "$S0_PG_IMAGE"
  printf '(cd %q && exec %q -B -m alembic -c alembic.ini upgrade head)\n' "$S0_SRC" "$S0_PY"
  printf 'fresh independent asyncpg read-only connections before and after; check DB identity, expected revision, empty native tables\n'
  printf 'storage=%s memory=%sKiB\n' "$avail" "$mem"
  printf 'seed_mode=%s seed_module_sha256=%s\n' "$S0_SEED_MODE" "$S0_SEED_SHA256"
  date -u +%FT%TZ
} >"$S0_OUT/schema.preflight.txt"
image_id=$(docker_local image inspect --format '{{.Id}}' "$S0_PG_IMAGE")
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'exact image was not staged'
name=cleanpay-s0-$(openssl rand -hex 12)
# Create+start separately to capture and clean up the exact owned CID even on failed start.
cid=$(docker_local create --pull=never --network=none --name "$name" \
  --pids-limit=128 --memory=256m --memory-swap=256m --security-opt no-new-privileges \
  --env-file "$run/pg.env" "$S0_PG_IMAGE" \
  postgres -c listen_addresses=127.0.0.1 -c unix_socket_directories=/var/run/postgresql \
  -c max_connections=12 -c shared_buffers=32MB -c log_statement=none)
[[ "$cid" =~ ^[0-9a-f]{64}$ ]] || die 'invalid owned CID'
docker_local start "$cid" >/dev/null
inspect=$(docker_local inspect --format '{{.Id}} {{.Name}} {{.Image}} {{.State.Running}} {{.State.Pid}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{.HostConfig.Privileged}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}' "$cid")
read -r seen actual_name actual_image running pid mode published privileged memory pids <<<"$inspect"
[[ "$seen" == "$cid" && "$actual_name" == "/$name" && "$actual_image" == "$image_id" && "$running" == true && "$pid" =~ ^[1-9][0-9]*$ && "$mode" == none && "$published" == 0 && "$privileged" == false && "$memory" == 268435456 && "$pids" == 128 ]] || die 'Docker ownership, resources or networking failed inspection'
# Learn the exact container namespace inode, then check it again inside every unprivileged child.
netns=$(sudo -n stat -Lc '%d:%i' "/proc/$pid/ns/net")
[[ "$netns" =~ ^[0-9]+:[0-9]+$ && "$netns" != "$(stat -Lc '%d:%i' /proc/self/ns/net)" ]] || die 'not a private namespace'
printf 'network=none private_netns=%s ports=%s image_id=%s container_memory=%s pids=%s\n' "$netns" "$published" "$image_id" "$memory" "$pids" >> "$S0_OUT/schema.preflight.txt"

# This convenience wrapper executes only fixed helpers/argv with an empty environment.
in_namespace() {
  timeout --kill-after=5s "$1" sudo -n /usr/bin/env -i PATH="$PATH" LC_ALL=C \
    /usr/bin/nsenter --net="/proc/$pid/ns/net" -- /usr/bin/setpriv \
    --reuid="$(id -u)" --regid="$(id -g)" --clear-groups --no-new-privs \
    "$S0_PY" -I -B "$run/validate.py" "$netns" "${@:2}"
}
cat >"$run/validate.py" <<'PY'
import asyncio
import errno
import hashlib
import ipaddress
import resource
import socket
import types
import json
import os
from pathlib import Path
import subprocess
import sys
import time

netns, action, out, src, head = sys.argv[1:]
run = Path(__file__).parent

def require(ok, why):
    if not ok:
        raise SystemExit(why)

def verify_isolation():
    ns = os.stat("/proc/self/ns/net")
    require(f"{ns.st_dev}:{ns.st_ino}" == netns, "namespace changed")
    require(os.getuid() != 0 and os.getgid() != 0 and not os.getgroups(), "not unprivileged")
    status = dict(x.split(":", 1) for x in Path("/proc/self/status").read_text().splitlines() if ":" in x)
    require(status["NoNewPrivs"].strip() == "1", "NoNewPrivs not set")
    require(not any(int(status[k], 16) for k in ("CapEff", "CapPrm", "CapInh", "CapAmb")), "unexpected capability")
    def ip(*args):
        return json.loads(subprocess.check_output(["ip", "-j", *args], timeout=5))
    links = ip("address", "show")
    require(len(links) == 1 and links[0]["ifname"] == "lo" and "UP" in links[0]["flags"], "unexpected interfaces")
    require(any(a["local"] == "127.0.0.1" for a in links[0]["addr_info"]), "IPv4 loopback not enabled")
    for a in links[0]["addr_info"]:
        require(ipaddress.ip_address(a["local"]).is_loopback, "non-loopback address")
    for family in ("-4", "-6"):
        for route in ip(family, "route", "show", "table", "all"):
            dest = route.get("dst", "default")
            require(
                route.get("dev") == "lo" and not route.get("gateway") and
                (dest in {"127.255.255.255", "ff00::/8"} and route.get("type") in {"broadcast", "multicast"}
                 or dest != "default" and ipaddress.ip_network(dest, strict=False).is_loopback),
                "non-loopback route",
            )

def gate_seed_sockets():
    # Pathname AF_UNIX is outside the network namespace's isolation. Deny
    # non-IP socket creation, io_uring and listeners. Anonymous socketpair
    # remains possible for asyncio; inherited descriptors are closed.
    import ctypes
    lib = ctypes.CDLL("/usr/lib/x86_64-linux-gnu/libseccomp.so.2")
    lib.seccomp_init.argtypes = (ctypes.c_uint32,)
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = (ctypes.c_char_p,)
    lib.seccomp_syscall_resolve_name.restype = ctypes.c_int
    lib.seccomp_rule_add_array.argtypes = (ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p)
    lib.seccomp_rule_add_array.restype = ctypes.c_int
    lib.seccomp_load.argtypes = (ctypes.c_void_p,)
    lib.seccomp_load.restype = ctypes.c_int
    lib.seccomp_release.argtypes = (ctypes.c_void_p,)
    lib.seccomp_release.restype = None

    class Compare(ctypes.Structure):
        _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_int),
                    ("datum_a", ctypes.c_uint64), ("datum_b", ctypes.c_uint64)]

    allow, deny = 0x7fff0000, 0x00050000 | errno.EPERM
    ctx = lib.seccomp_init(allow)
    require(ctx, "cannot initialize seed socket fence")
    try:
        nr = lib.seccomp_syscall_resolve_name(b"socket")
        require(nr >= 0, "missing socket syscall")

        def rule(op, value):
            c = Compare(0, op, value, 0)
            require(lib.seccomp_rule_add_array(ctx, deny, nr, 1, ctypes.byref(c)) == 0,
                    "cannot restrict socket family")

        # SCMP_CMP_LT=2 / EQ=4 / GT=6. Nonoverlapping intervals preserve
        # only AF_INET and AF_INET6. No route/interface exists except lo.
        require(socket.AF_INET == 2 and socket.AF_INET6 == 10, "unexpected IP family ABI")
        rule(2, 2)
        for family in range(3, 10):
            rule(4, family)
        rule(6, 10)
        for name in (b"io_uring_setup", b"bind", b"listen"):
            sysno = lib.seccomp_syscall_resolve_name(name)
            require(sysno >= 0 and lib.seccomp_rule_add_array(ctx, deny, sysno, 0, None) == 0,
                    "cannot restrict auxiliary socket syscall")
        cap = resource.getrlimit(resource.RLIMIT_NOFILE)[1]
        require(3 <= cap <= 1048576, "unexpected inherited descriptor ceiling")
        os.closerange(3, cap)
        require(lib.seccomp_load(ctx) == 0, "cannot apply seed socket fence")
    finally:
        lib.seccomp_release(ctx)
    try:
        socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close()
    except PermissionError as exc:
        require(exc.errno == errno.EPERM, "unexpected Unix socket refusal")
    else:
        raise SystemExit("Unix socket fence not effective")

verify_isolation()
require(action in {"before", "migrate", "after", "seed"}, "unknown stage")
if action == "seed":
    gate_seed_sockets()
settings = dict(line.split("=", 1) for line in (run/"runtime.env").read_text().splitlines())
require(settings["DATABASE_HOST"] == "127.0.0.1" and settings["DATABASE_PORT"] == "5432", "unexpected DB endpoint")
os.environ.update(settings)
import asyncpg

async def read_database():
    kwargs = dict(
        host="127.0.0.1", port=5432, database=settings["DATABASE_NAME"], user="postgres",
        password=settings["DATABASE_PASSWORD"], timeout=3, command_timeout=10,
        ssl=False, server_settings={"default_transaction_read_only": "on"},
    )
    deadline = time.monotonic() + (40 if action == "before" else 0)
    while True:
        try:
            async with asyncio.timeout(4):
                conn = await asyncpg.connect(**kwargs)
            break
        except (OSError, TimeoutError, asyncpg.CannotConnectNowError):
            if time.monotonic() >= deadline:
                raise
            await asyncio.sleep(.5)
    try:
        row = dict(await conn.fetchrow("""
            select current_database() db, current_user actor, d.oid::bigint oid,
                   inet_server_addr()::text addr, inet_server_port() port,
                   pg_backend_pid() backend, extract(epoch from pg_postmaster_start_time())::text start,
                   current_setting('server_version_num')::integer version,
                   current_setting('transaction_read_only') ro,
                   (select system_identifier::text from pg_control_system()) cluster,
                   pg_is_in_recovery() recovery
              from pg_database d where d.datname=current_database()
        """))
        require(row["db"] == settings["DATABASE_NAME"] and row["actor"] == "postgres", "wrong database role or name")
        require(row["addr"] in ("127.0.0.1", "127.0.0.1/32") and row["port"] == 5432
                and row["version"] // 10000 == 17 and row["ro"] == "on" and not row["recovery"], "wrong server")
        if action in ("before", "migrate"):
            require(await conn.fetchval("""
                select count(*) from pg_class c join pg_namespace n on c.relnamespace=n.oid
                where n.nspname='public' and c.relkind in ('r','p','v','m','S','f')
            """) == 0, "source database is not empty")
        if action != "before":
            old = json.loads((run/"identity.json").read_text())
            require(all(old[k] == row[k] for k in ("db","actor","oid","addr","port","start","version","cluster"))
                    and old["backend"] != row["backend"], "database identity changed or reused backend")
        if action in ("after", "seed"):
            versions = await conn.fetch("select version_num from public.alembic_version")
            require([v["version_num"] for v in versions] == [head], "wrong exact migration revision")
            sizes = {t: await conn.fetchval(f"select count(*) from public.{t}")
                     for t in ("users","subscriptions","transactions")}
            require(all(value == 0 for value in sizes.values()), "native tables unexpectedly contain data")
            print(json.dumps({"revision": head, "tables": sizes, "server_version": row["version"],
                              "independent_readback": True}, sort_keys=True))
        elif action == "before":
            (run/"identity.json").write_text(json.dumps(row))
            print("PASS: authentic loopback PostgreSQL 17 standalone database; public schema empty (fresh reader)")
        else:
            print("PASS: independently rechecked same empty database identity before Alembic", flush=True)
    finally:
        await conn.close(timeout=5)

asyncio.run(read_database())
if action == "seed":
    require(settings["DATABASE_NAME"] == "cleanpay_synthetic_renew_s0", "wrong seed fixture database")
    source = (run/"seed.py").read_bytes()
    require(hashlib.sha256(source).hexdigest() == (run/"seed.digest").read_text().rstrip("\n"),
            "private seed source digest mismatch")
    with (run/"seed.claim").open("x", encoding="ascii") as claim:
        claim.write("one attempt; no replay after failure\n")
    identity = json.loads((run/"identity.json").read_text())
    os.chdir(src)
    sys.path.insert(0, src)
    from sqlalchemy.engine import URL
    dsn = URL.create("postgresql+asyncpg", username=settings["DATABASE_USER"],
                     password=settings["DATABASE_PASSWORD"], host="127.0.0.1",
                     port=5432, database=settings["DATABASE_NAME"])
    module = types.ModuleType("cleanpay_s0_seed_fixture")
    module.__file__ = str(run/"seed.py")
    sys.modules[module.__name__] = module
    try:
        exec(compile(source, module.__file__, "exec"), module.__dict__)
        asyncio.run(module.run_seed(dsn=dsn, expected_pg=identity, revision=head))
    except Exception as exc:
        print("FAIL: synthetic seed or independent readback (" + type(exc).__name__ + ")", file=sys.stderr)
        raise SystemExit(1) from None
if action == "migrate":
    os.chdir(src)
    # Validate upstream configuration using its own code, then exec its unmodified CLI.
    sys.path.insert(0, src)
    from app.core.config import AppConfig
    cfg = AppConfig.get().database
    require(cfg.host == "127.0.0.1" and cfg.port == 5432 and cfg.name == settings["DATABASE_NAME"]
            and cfg.user == "postgres" and cfg.password.get_secret_value() == settings["DATABASE_PASSWORD"], "stock env changed target")
    verify_isolation()
    os.environ["PYTHONPATH"] = src
    os.execve(sys.executable, [sys.executable, "-B", "-m", "alembic", "-c", "alembic.ini", "upgrade", "head"], os.environ)
PY

stage() {
  local action=$1 seconds=$2 rc=0
  in_namespace "$seconds" "$action" "$S0_OUT" "$S0_SRC" "$S0_HEAD" \
    >"$run/$action.stdout" 2>"$run/$action.stderr" || rc=$?
  scrub "$action.stdout"
  scrub "$action.stderr"
  printf '%s\n' "$rc" >"$S0_OUT/$action.exit.txt"
  if (( rc != 0 )); then printf 'FAIL: %s exit=%s; sealed evidence retained\n' "$action" "$rc" >&2; return "$rc"; fi
  cat "$S0_OUT/$action.stdout.log"
}
stage before 55s
stage migrate 240s
stage after 30s
stage seed 120s
date -u +%FT%TZ > "$S0_OUT/schema.finished.txt"
printf 'PASS: Alembic and independent synthetic fixture readback at revision %s, no application or payment executed.\n' "$S0_HEAD"
