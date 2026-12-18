#!/usr/bin/env python3
"""Unpublished ECR public metadata observer; no image layers or runtime."""
import argparse, hashlib, json, os, re, sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener, getproxies

HOST = "https://public.ecr.aws"
PATH = "/v2/docker/library/postgres"
BASE = "sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73"
IID = "sha256:1bea307dfb3ee30541a7acf7de14b58bcd6948da98e5d31a04c627c4d35ec64b"
INDEX = {"application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"}
MANIFEST = {"application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"}
CONFIG = {"application/vnd.oci.image.config.v1+json", "application/vnd.docker.container.image.v1+json"}
LAYER = {"application/vnd.oci.image.layer.v1.tar", "application/vnd.oci.image.layer.v1.tar+gzip",
         "application/vnd.oci.image.layer.v1.tar+zstd", "application/vnd.docker.image.rootfs.diff.tar.gzip"}
MAX = 65536
BOUNDARY = dict(runtime_verified=False, launch_authorized=False, filesystem_layers_requested=False)
LOCK = dict(base_digest=BASE, config_iid=IID, platform="linux/amd64", pg_version_env="17.11", **BOUNDARY)

class Blocked(Exception):
    pass

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None

def must(ok, reason):
    if not ok:
        raise Blocked(reason)

def digest(b):
    return "sha256:" + hashlib.sha256(b).hexdigest()

def sha(v):
    return isinstance(v, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", v)

def pairs(rows):
    obj = dict(rows)
    must(len(obj) == len(rows), "duplicate_key")
    return obj

def decode(raw):
    obj = json.loads(raw.decode("utf8"), object_pairs_hook=pairs)
    must(isinstance(obj, dict), "not_json_object")
    return obj

def jsonb(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()

def desc(d, allowed, cap):
    must(sha(d.get("digest")) and d.get("mediaType") in allowed and type(d.get("size")) is int
         and 0 < d["size"] <= cap and "urls" not in d and "data" not in d, "invalid_descriptor")
    return {k: d[k] for k in ("digest", "mediaType", "size")}

def select(i):
    rows = i["manifests"]
    must(type(rows) is list and 0 < len(rows) <= 100, "invalid_index")
    found = []
    for d in rows:
        p = d.get("platform", {})
        if p.get("os") == "linux" and p.get("architecture") == "amd64":
            must(p.get("variant") in (None, "", "v1") and not p.get("features") and not p.get("os.features"),
                 "unexpected_amd64_variant")
            found.append(d)
    must(len(found) == 1, "amd64_not_unique")
    return desc(found[0], MANIFEST, MAX)

def observe(out, log):
    proxies = getproxies()
    for p in (v for k, v in proxies.items() if k in ("http", "https", "all")):
        must(urlsplit(p).username is None and urlsplit(p).password is None, "credentialed_proxy_refused")
    op = build_opener(ProxyHandler(proxies), NoRedirect())
    def get(phase, path, accept, expected=None, size=None, token=None):
        headers = {"Accept": accept, "Accept-Encoding": "identity"}
        if token is not None:
            headers["Authorization"] = "Bearer " + token
        try:
            with op.open(Request(HOST+path, headers=headers, method="GET"), timeout=10) as r:
                must(r.status == 200 and r.geturl() == HOST+path and
                     r.headers.get("Content-Encoding", "identity").lower() == "identity", "transport_shape")
                raw = r.read(MAX+1)
                must(0 < len(raw) <= MAX and (size is None or len(raw) == size), "body_size")
                if expected:
                    must(digest(raw) == expected and r.headers.get_all("Docker-Content-Digest", []) in
                         ([], [expected]), "body_digest")
                log.write(jsonb({"phase": phase, "http": 200, **({"digest": expected, "size": len(raw)}
                                                                  if expected else {})}))
                log.flush()
                return raw
        except HTTPError as e:
            log.write(jsonb({"phase": phase, "http": e.code, "redirect_followed": False}))
            raise Blocked("http_" + phase) from None
        except (TimeoutError, URLError, OSError) as e:
            log.write(jsonb({"phase": phase, "error_class": type(e).__name__}))
            raise Blocked("transport_" + phase) from None
    a = decode(get("anonymous_token", "/token/?service=public.ecr.aws&scope=aws", "application/json"))
    token = a.get("token") or a.get("access_token")
    must(isinstance(token, str) and re.fullmatch(r"[A-Za-z0-9_./~+|=-]{10,8192}", token), "invalid_token")
    del a
    accept = ", ".join(sorted(INDEX | MANIFEST))
    raw = get("base", PATH+"/manifests/"+BASE, accept, BASE, token=token)
    base = decode(raw)
    must(base.get("schemaVersion") == 2 and base.get("mediaType") in INDEX | MANIFEST, "bad_base_type")
    (out/"ecr-base.raw.json").write_bytes(raw)
    chosen = select(base) if base["mediaType"] in INDEX else dict(digest=BASE, mediaType=base["mediaType"], size=len(raw))
    if chosen["digest"] != BASE:
        raw = get("amd64_manifest", PATH+"/manifests/"+chosen["digest"], accept,
                  chosen["digest"], chosen["size"], token)
    manifest = decode(raw)
    must(manifest.get("schemaVersion") == 2 and manifest.get("mediaType") == chosen["mediaType"], "bad_manifest_type")
    (out/"ecr-linux-amd64.manifest.raw.json").write_bytes(raw)
    config = desc(manifest["config"], CONFIG, MAX)
    must(config["digest"] == IID, "unexpected_config_iid")
    layer_rows = manifest["layers"]
    must(type(layer_rows) is list and 0 < len(layer_rows) <= 40, "bad_layer_count")
    layers = [desc(x, LAYER, 2**40) for x in layer_rows]
    raw = get("config", PATH+"/blobs/"+IID, config["mediaType"], IID, config["size"], token)
    del token
    c = decode(raw)
    must(c.get("os") == "linux" and c.get("architecture") == "amd64" and
         c.get("variant") in (None, "", "v1") and c["rootfs"]["type"] == "layers", "bad_config_platform")
    ids = c["rootfs"]["diff_ids"]
    must(type(ids) is list and len(ids) == len(layers) and all(sha(x) for x in ids), "bad_diff_ids")
    settings = c["config"]
    envpairs = [line.split("=", 1) for line in settings["Env"]]
    values = pairs(envpairs)
    must(values.get("PG_MAJOR") == "17" and values.get("PG_VERSION") == "17.11" and
         values.get("PG_SHA256") == "dd27f2b3c59e73ed14aa3324901242bf69a032a6347805f274e6260322d42979" and
         values.get("PGDATA") == "/var/lib/postgresql/data" and
         settings.get("Volumes") == {"/var/lib/postgresql/data": {}}, "bad_version_or_volume_metadata")
    (out/"ecr-linux-amd64.config.raw.json").write_bytes(raw)
    return dict(status="BASE_METADATA_VERIFIED", base_media_type=base["mediaType"],
                platform_manifest=chosen, config=config, layers=layers, diff_ids=ids,
                pg_version_env=values["PG_VERSION"], declared_volumes=sorted(settings["Volumes"]))

def main():
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--self-check", action="store_true")
    g.add_argument("--observe-public-ecr-base-metadata-only", metavar="ABSENT_OUTPUT_DIR")
    a = ap.parse_args()
    if a.self_check:
        d = dict(digest=BASE, mediaType=sorted(MANIFEST)[0], size=1, platform=dict(os="linux", architecture="amd64"))
        must(select({"manifests":[d]})["digest"] == BASE, "selector_self_check")
        for fn, arg in ((select, {"manifests":[d, d]}), (decode, b'{"k":1,"k":2}')):
            try:
                fn(arg)
            except Blocked:
                continue
            raise Blocked("ambiguous_input_was_accepted")
        print("STATIC_STRUCTURE_PASS_NO_NETWORK")
        return 0
    os.umask(0o077)
    out = Path(a.observe_public_ecr_base_metadata_only)
    must(out.is_absolute() and out.parent.resolve(strict=True) == out.parent, "unsafe_output_parent")
    out.mkdir(mode=0o700)  # no exist_ok, no overwrite
    (out/"expected-lock.json").write_bytes(jsonb(LOCK))
    with (out/"transport.ndjson").open("xb") as f:
        try:
            report = observe(out, f)
        except Blocked as e:
            report = {"status":"BLOCKED", "reason":str(e), "raw_members_may_be_partial":True}
        except (KeyError, TypeError, AttributeError, ValueError, RecursionError, OSError) as e:
            report = {"status":"BLOCKED", "error_class":type(e).__name__, "raw_members_may_be_partial":True}
    rc = 0 if report["status"] == "BASE_METADATA_VERIFIED" else 78
    report.update(BOUNDARY, expected=LOCK, derived_iid=None, installed_elf_sha256=None, held_mounts=None,
                  active_hba=None, server_version_num=None)
    (out/"oci-metadata-diff.json").write_bytes(jsonb(report))
    (out/"exit.txt").write_text(str(rc)+"\n", encoding="ascii")
    print(report["status"])
    return rc

if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Blocked, OSError) as e:
        print("BLOCKED " + type(e).__name__, file=sys.stderr)
        sys.exit(78)
