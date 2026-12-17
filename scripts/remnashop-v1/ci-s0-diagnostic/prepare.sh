#!/usr/bin/env bash
# Preparation only. No database or application is started here.
set -Eeuo pipefail
umask 077
export LC_ALL=C
die() { printf 'prepare: %s\n' "$*" >&2; exit 78; }

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${RUNNER_OS:-} == Linux && ${RUNNER_ARCH:-} == X64 ]] || die 'expected hosted Linux x64 Actions job'
[[ ${GITHUB_REPOSITORY:-} == flake92/clean-pay &&
   ${GITHUB_REF:-} == refs/heads/migration/remnashop-v1.1-remnawave-3.4 &&
   ${GITHUB_EVENT_NAME:-} == push ]] || die 'unexpected repository, ref, or event'
for name in RUNNER_TEMP GITHUB_WORKSPACE GITHUB_ENV S0_PREP S0_OUT; do
  v=${!name:-}
  [[ $v =~ ^/[A-Za-z0-9._/-]+$ && ! $v =~ (^|/)\.\.?(/|$) ]] || die "unsafe or missing $name"
done
[[ "$(realpath -e -- "$RUNNER_TEMP")" == "$RUNNER_TEMP" &&
   "$(realpath -e -- "$GITHUB_WORKSPACE")" == "$GITHUB_WORKSPACE" &&
   "$S0_PREP" == "$RUNNER_TEMP/s0-prep" && "$S0_OUT" == "$RUNNER_TEMP/s0-evidence" &&
   -f "$GITHUB_ENV" && ! -L "$GITHUB_ENV" && "$GITHUB_ENV" == "$RUNNER_TEMP/"* ]] || die 'unexpected runner paths'
[[ ! -L "$S0_OUT" ]] || die 'evidence path is a symlink'
mkdir -p -- "$S0_OUT"
[[ "$(realpath -e -- "$S0_OUT")" == "$S0_OUT" &&
   ! -e "$S0_OUT/prepare.log" && ! -L "$S0_OUT/prepare.log" &&
   ! -e "$S0_OUT/prepare.exit" && ! -L "$S0_OUT/prepare.exit" ]] || die 'evidence path already used or redirected'

prepare() (
  set -Eeuo pipefail
  src="$GITHUB_WORKSPACE/s0-upstream/backend"
  gitroot="$GITHUB_WORKSPACE/s0-upstream"
  case "${S0_PIN:-}:${S0_HEAD:-}" in
    fd26e04dad7fc3326e1c1527e8a07001a7a4e4bd:1058) lock=6ceff4b2229cac8c2391ffbef5ec3882f1f36cc4c294cb99a92cbe9edf58d942 ;;
    08521ce2848f52ec94e726cb965edeca0242bc46:1069) lock=4e2c0bb18af7d44583c738eb5e7f8ee0c6ea7abc4e0268e19da881b8a583ac5a ;;
    *) die 'unrecognized source/revision pin' ;;
  esac
  readonly py_url='https://github.com/astral-sh/python-build-standalone/releases/download/20261211/cpython-3.12.16%2B20261211-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz'
  readonly py_sha=cd332a11067f6b347839bc5f88a350b0bc00437a1e1db7629d66e03a7d4fba56
  readonly uv_wheel=uv-0.9.18-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl
  readonly uv_url="https://files.pythonhosted.org/packages/31/91/1042d0966a30e937df500daed63e1f61018714406ce4023c8a6e6d2dcf7c/$uv_wheel"
  readonly uv_sha=3332188fd8d96a68e5001409a52156dced910bf1bc41ec3066534cffcd46eb68
  readonly pg='public.ecr.aws/docker/library/postgres@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73'

  printf 'kind=PREPARE_ONLY\nstarted=%s\n' "$(date -u +%FT%TZ)"
  printf 'source_pin=%s\nexpected_revision=%s\nlock_sha256=%s\npython_url=%s\npython_sha256=%s\nuv_url=%s\nuv_sha256=%s\npostgres_image=%s\n' \
    "$S0_PIN" "$S0_HEAD" "$lock" "$py_url" "$py_sha" "$uv_url" "$uv_sha" "$pg"
  [[ "$(realpath -e -- "$src")" == "$src" &&
     "$(git -C "$gitroot" rev-parse --show-toplevel)" == "$gitroot" &&
     "$(git -C "$gitroot" rev-parse HEAD)" == "$S0_PIN" &&
     -z "$(git -C "$gitroot" status --porcelain --untracked-files=all)" ]] || die 'wrong, dirty or missing stock checkout'
  printf '%s  %s\n' "$lock" "$src/uv.lock" | sha256sum --strict -c
  [[ ! -e "$src/.venv" && ! -L "$src/.venv" ]] || die 'pre-existing backend .venv'
  mkdir -- "$S0_PREP"
  mkdir -- "$S0_PREP/home" "$S0_PREP/docker-config" "$S0_PREP/cache"
  readonly basic_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  clean() { env -i PATH="$basic_path" HOME="$S0_PREP/home" LANG=C.UTF-8 LC_ALL=C.UTF-8 "$@"; }
  download() {
    clean curl --disable --fail --silent --show-error --location \
      --max-redirs 5 --connect-timeout 15 --max-time 180 \
      --proto '=https' --proto-redir '=https' --output "$2" "$1"
  }
  printf 'step=download_and_verify_pinned_python_and_uv\n'
  download "$py_url" "$S0_PREP/python.tar.gz"
  download "$uv_url" "$S0_PREP/$uv_wheel"
  (cd "$S0_PREP"; printf '%s  python.tar.gz\n%s  %s\n' "$py_sha" "$uv_sha" "$uv_wheel" | sha256sum --strict -c)
  tar --no-same-owner --no-same-permissions -xzf "$S0_PREP/python.tar.gz" -C "$S0_PREP"
  readonly py="$S0_PREP/python/bin/python3.12"
  [[ "$(clean "$py" -I -S -c 'from sys import version_info; print(".".join(map(str,version_info[:3])))')" == 3.12.16 ]] || die 'Python version mismatch'
  sha256sum -- "$py"
  printf 'step=bootstrap_uv_from_verified_local_wheel\n'
  clean "$py" -I -m venv "$S0_PREP/uv-bootstrap"
  clean "$S0_PREP/uv-bootstrap/bin/python" -I -m pip --isolated --disable-pip-version-check \
    install --no-index --no-deps "$S0_PREP/$uv_wheel"
  readonly uv="$S0_PREP/uv-bootstrap/bin/uv"
  uv_version="$(clean "$uv" --version)"
  [[ "$uv_version" == "uv 0.9.18" || "$uv_version" == "uv 0.9.18 ("* ]] || die 'uv version mismatch'
  printf '%s\n' "$uv_version"
  printf 'step=uv_sync_locked_no_project\n'
  (
    cd -- "$src"
    clean UV_CACHE_DIR="$S0_PREP/cache" UV_NO_ENV_FILE=1 UV_PYTHON_DOWNLOADS=never UV_PYTHON_PREFERENCE=only-system \
      "$uv" --no-config sync --locked --group dev --no-install-project --python "$py"
  )
  printf '%s  %s\n' "$lock" "$src/uv.lock" | sha256sum --strict -c
  vpy="$src/.venv/bin/python"
  [[ -x "$vpy" && "$(realpath -e -- "$vpy")" == "$(realpath -e -- "$py")" ]] || die 'venv interpreter is not pinned'
  clean "$vpy" -I - <<'PY'
from importlib.metadata import version
from sys import version_info
if version_info[:3] != (3, 12, 16):
    raise SystemExit("venv python version mismatch")
for name, expected in (("alembic", "1.16.5"), ("asyncpg", "0.30.0"), ("sqlalchemy", "2.0.45")):
    found = version(name)
    if found != expected:
        raise SystemExit(f"{name} must be {expected}, found {found}")
    print(f"{name}={found}")
PY

  printf 'step=pull_exact_postgres_digest_no_container_start\n'
  clean timeout --kill-after=10s 240s docker --config "$S0_PREP/docker-config" --host unix:///var/run/docker.sock \
    pull --platform linux/amd64 "$pg"
  clean docker --config "$S0_PREP/docker-config" --host unix:///var/run/docker.sock \
    image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$pg" | grep -Fx -- "$pg"
  arch="$(clean docker --config "$S0_PREP/docker-config" --host unix:///var/run/docker.sock \
     image inspect --format '{{.Os}}/{{.Architecture}}' "$pg")"
  [[ $arch == linux/amd64 ]] || die 'PostgreSQL image architecture mismatch'
  image_id="$(clean docker --config "$S0_PREP/docker-config" --host unix:///var/run/docker.sock \
     image inspect --format '{{.Id}}' "$pg")"
  [[ $image_id =~ ^sha256:[0-9a-f]{64}$ ]] || die 'invalid PostgreSQL image ID'
  printf 'S0_SRC=%s\nS0_PY=%s\nS0_PG_IMAGE=%s\n' "$src" "$vpy" "$pg" >>"$GITHUB_ENV"
  printf 'postgres_image_id=%s\nprepare_result=PASS\n' "$image_id"
)
# A conditional invocation would disable errexit in the function; use a pipeline with exact status.
set +e
prepare 2>&1 | tee -- "$S0_OUT/prepare.log"
statuses=("${PIPESTATUS[@]}")
set -e
rc=${statuses[0]}
if (( statuses[1] != 0 )); then rc=${statuses[1]}; fi
printf '%s\n' "$rc" >"$S0_OUT/prepare.exit"
exit "$rc"
