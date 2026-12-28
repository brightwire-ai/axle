#!/usr/bin/env bash
# Operator-seat object storage for tools/migrate (plan unit A12). Source after lib/common.sh; do not execute.
# The pod-side twin is tools/objects/axle-objects.sh (hooks, sidecar); this one runs on the hub-admin's seat with
# the operator's own logins and the CLIs:
#
#   gs://<bucket>/<key>             gcloud storage, profile $OBJECTS_CLOUDSDK_CONFIG (default the Axle profile;
#                                   obj_src uses the source profile)
#   az://<account>/<container>/<key> azcopy (uploads, sync: --put-md5, AZCOPY_AUTO_LOGIN_TYPE=AZCLI by default) and
#                                   az storage blob (list, exists, download) with --auth-mode login; no account key
#
#   obj_put <file> <url>             upload, then <url>.sha256 beside it ("<hex>  <name>", sha256sum format)
#   obj_get <url> <file>             download; verified against <url>.sha256 when that object exists
#   obj_cp <src> <dst>               plain copy (either side may be local), no sidecar
#   obj_sync <dir> <url-prefix>      local tree -> prefix (gcloud storage rsync -r / azcopy sync --put-md5)
#                                    OBJECTS_PROTECT_PREFIXES (comma-separated) is not uploaded and is not
#                                    deleted on the target. website/dev/ does not cover website/source.
#   obj_sync_down <url-prefix> <dir> prefix -> local tree (source side)
#   obj_ls <url-prefix>              keys under the prefix relative to it, one per line, sorted
#   obj_exists <url>                 0 exists, 1 absent, 2 the store could not be asked
#   obj_bucket_exists <url>          0 the bucket / container of <url> exists, 1 absent, 2 the store could not be asked
#                                    (expired login, permission): callers must not read 2 as "not provisioned"
#   obj_verify <dir> <url-prefix> <out.json>  names and MD5s of the local tree vs the prefix; writes the report,
#                                    fails on a missing or different object (extra remote objects are listed only)
#   obj_https <az-url>               https Blob URL of an az:// URL (AZURE_BLOB_ENDPOINT template honoured)
#
# Values of credentials never pass through here; object contents are customer data and are never printed.

OBJECTS_CLOUDSDK_CONFIG="${OBJECTS_CLOUDSDK_CONFIG:-$AXLE_CLOUDSDK_CONFIG}"
export AZCOPY_AUTO_LOGIN_TYPE="${AZCOPY_AUTO_LOGIN_TYPE:-AZCLI}"

obj_gcloud() { CLOUDSDK_CONFIG="$OBJECTS_CLOUDSDK_CONFIG" gcloud "$@"; }
# obj_azcopy <copy|sync> <args...>  azcopy with its output kept back; a failure says why on stderr (a 403 names the role)
obj_azcopy() {
  command -v azcopy >/dev/null || { echo "objects: az:// needs azcopy v10 on PATH (docs/migration/azure-spoke-migration.md section 0)" >&2; return 127; }
  local out rc=0
  out=$(azcopy "$@" --log-level=ERROR --output-level=essential 2>&1) || rc=$?
  [ "$rc" = 0 ] && return 0
  if grep -qE 'AuthorizationPermissionMismatch|AuthorizationFailure|403' <<<"$out"; then
    echo "objects: azcopy $1 refused (403): the az identity needs Storage Blob Data Contributor on the container (docs/migration/azure-spoke-migration.md section 0)" >&2
  else
    echo "objects: azcopy $1 failed (rc $rc): $(grep -m3 -iE 'error|fail' <<<"$out" | tr '\n' ' ')" >&2
  fi
  return "$rc"
}
# obj_src <obj_* call...>  the same helpers with the source gcloud profile (gs:// reads of the source spoke)
obj_src() { OBJECTS_CLOUDSDK_CONFIG="$SOURCE_CLOUDSDK_CONFIG" "$@"; }

# obj_parse <url>  sets OBJ_SCHEME (gs|az|local), OBJ_ACCOUNT, OBJ_BUCKET (bucket or container), OBJ_KEY
obj_parse() {
  local u=$1 rest
  OBJ_ACCOUNT=""; OBJ_BUCKET=""; OBJ_KEY=""
  case "$u" in
    gs://*) OBJ_SCHEME=gs; rest=${u#gs://}; OBJ_BUCKET=${rest%%/*} ;;
    az://*) OBJ_SCHEME=az; rest=${u#az://}; OBJ_ACCOUNT=${rest%%/*}
            [ "$rest" != "$OBJ_ACCOUNT" ] || { echo "objects: $u has no container" >&2; return 1; }
            rest=${rest#*/}; OBJ_BUCKET=${rest%%/*}
            [[ "$OBJ_ACCOUNT" =~ ^[a-z0-9]{3,24}$ ]] || { echo "objects: invalid storage account in $u" >&2; return 1; } ;;
    *://*) echo "objects: unknown scheme in $u (gs:// or az://)" >&2; return 1 ;;
    *) OBJ_SCHEME=local; return 0 ;;
  esac
  if [ "${rest#*/}" = "$rest" ]; then OBJ_KEY=""; else OBJ_KEY=${rest#*/}; fi
  [ -n "$OBJ_BUCKET" ] || { echo "objects: $u has no bucket" >&2; return 1; }
}

obj_https() {
  obj_parse "$1" || return 1
  [ "$OBJ_SCHEME" = az ] || { echo "objects: $1 is not an az:// URL" >&2; return 1; }
  local t=${AZURE_BLOB_ENDPOINT:-} key
  [ -n "$t" ] || t='https://{account}.blob.core.windows.net'
  t=${t%/}; key=$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe="/"))' "$OBJ_KEY")
  case "$t" in *'{account}'*) t=${t//'{account}'/$OBJ_ACCOUNT} ;; *) t="$t/$OBJ_ACCOUNT" ;; esac
  printf '%s/%s%s' "$t" "$OBJ_BUCKET" "${key:+/$key}"
}

obj_cp() { # obj_cp <src> <dst>
  local s=$1 d=$2 ss ds
  obj_parse "$s" || return 1; ss=$OBJ_SCHEME
  obj_parse "$d" || return 1; ds=$OBJ_SCHEME
  if [ "$ss" = local ] && [ "$ds" = local ]; then cp "$s" "$d"; return; fi
  if [ "$ss" = gs ] || [ "$ds" = gs ]; then
    [ "$ss" = az ] || [ "$ds" = az ] && { echo "objects: gs:// <-> az:// in one copy is not supported; stage locally" >&2; return 1; }
    obj_gcloud storage cp "$s" "$d" >/dev/null; return
  fi
  if [ "$ds" = az ]; then
    obj_azcopy copy "$s" "$(obj_https "$d")" --put-md5 --overwrite=true
  else
    obj_parse "$s"
    az storage blob download --auth-mode login --account-name "$OBJ_ACCOUNT" --container-name "$OBJ_BUCKET" --name "$OBJ_KEY" --file "$d" --overwrite true --only-show-errors >/dev/null
  fi
}

obj_put() { # obj_put <file> <url>
  local f=$1 u=$2 sum t
  [ -f "$f" ] || { echo "objects: no file $f" >&2; return 1; }
  obj_cp "$f" "$u" || return 1
  sum=$(sha256sum "$f" | cut -d' ' -f1)
  t=$(mktemp); printf '%s  %s\n' "$sum" "$(basename "$u")" > "$t"
  obj_cp "$t" "$u.sha256" || { rm -f "$t"; return 1; }
  rm -f "$t"
}

obj_exists() { # 0 exists, 1 absent, 2 the store could not be asked (a transport or permission error)
  local out v
  obj_parse "$1" || return 2
  case "$OBJ_SCHEME" in
    gs) out=$(obj_gcloud storage ls "$1" 2>&1) && return 0
        grep -qiE 'matched no objects|not found|404' <<<"$out" && return 1
        echo "objects: cannot stat $1: $(tail -1 <<<"$out")" >&2; return 2 ;;
    az) v=$(az storage blob exists --auth-mode login --account-name "$OBJ_ACCOUNT" --container-name "$OBJ_BUCKET" --name "$OBJ_KEY" --query exists -o tsv --only-show-errors) \
          || { echo "objects: cannot stat $1" >&2; return 2; }
        [ "$v" = true ] && return 0; return 1 ;;
    local) [ -e "$1" ] && return 0; return 1 ;;
  esac
}

obj_bucket_exists() {
  local out v
  obj_parse "$1" || return 2
  case "$OBJ_SCHEME" in
    gs) out=$(obj_gcloud storage ls "gs://$OBJ_BUCKET/" 2>&1) && return 0
        grep -qi 'matched no objects' <<<"$out" && return 0   # an empty bucket
        grep -qiE 'BucketNotFound|bucket does not exist|404' <<<"$out" && return 1
        echo "objects: cannot ask whether gs://$OBJ_BUCKET exists: $(tail -1 <<<"$out")" >&2; return 2 ;;
    az) v=$(az storage container exists --auth-mode login --account-name "$OBJ_ACCOUNT" --name "$OBJ_BUCKET" --query exists -o tsv --only-show-errors 2>&1) \
          || { echo "objects: cannot ask whether container $OBJ_ACCOUNT/$OBJ_BUCKET exists: $(tail -1 <<<"$v")" >&2; return 2; }
        [ "$v" = true ] && return 0; return 1 ;;
    local) [ -d "$1" ] && return 0; return 1 ;;
  esac
}

obj_get() { # obj_get <url> <file>
  local u=$1 f=$2 want have t
  local rc=0
  obj_cp "$u" "$f" || return 1
  obj_exists "$u.sha256" || rc=$?
  [ "$rc" != 2 ] || return 1   # a sidecar that cannot be looked up is not a missing sidecar
  if [ "$rc" = 0 ]; then
    t=$(mktemp); obj_cp "$u.sha256" "$t" || { rm -f "$t"; return 1; }
    want=$(awk '{print $1; exit}' "$t"); rm -f "$t"
    have=$(sha256sum "$f" | cut -d' ' -f1)
    [ "$want" = "$have" ] || { echo "objects: sha256 of $u is $have, its .sha256 says $want" >&2; return 1; }
  fi
}

# Prefixes the target owns. Empty input prints nothing. A bad prefix is an error.
obj_protect_prefixes() {
  OBJECTS_PROTECT_PREFIXES="${OBJECTS_PROTECT_PREFIXES:-}" python3 - <<'PY'
import os, sys
out = []
for part in os.environ.get("OBJECTS_PROTECT_PREFIXES", "").split(","):
    p = part.strip().strip("/")
    if not p:
        continue
    if p.startswith("/") or ".." in p.split("/"):
        sys.exit("objects: bad protect prefix %r" % part)
    out.append(p + "/")
print("\n".join(out))
PY
}

obj_sync() { # obj_sync <dir> <url-prefix>
  local d=${1%/} u=${2%/} stage prefixes rc=0
  obj_parse "$u" || return 1
  prefixes=$(obj_protect_prefixes) || return 1
  stage=$d
  if [ -n "$prefixes" ]; then
    stage=$(mktemp -d)
    python3 - "$d" "$stage" "$prefixes" <<'PY' || { rm -rf "$stage"; return 1; }
import os, shutil, sys
src, dst, prefs = sys.argv[1], sys.argv[2], [p for p in sys.argv[3].splitlines() if p]
for root, _dirs, files in os.walk(src):
    rel = os.path.relpath(root, src)
    rel = "" if rel == "." else rel.replace(os.sep, "/") + "/"
    for name in files:
        key = (rel + name) if rel else name
        if any(key.startswith(p) for p in prefs):
            continue
        target = os.path.join(dst, *key.split("/"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copy2(os.path.join(root, name), target)
PY
  fi
  case "$OBJ_SCHEME" in
    gs) obj_gcloud storage rsync -r "$stage" "$u" >/dev/null || rc=$? ;;
    az) obj_azcopy sync "$stage" "$(obj_https "$u")" --recursive=true --put-md5 || rc=$? ;;
    *) echo "objects: obj_sync needs a gs:// or az:// prefix" >&2; rc=1 ;;
  esac
  [ "$stage" = "$d" ] || rm -rf "$stage"
  return $rc
}

obj_sync_down() { # obj_sync_down <url-prefix> <dir>
  local u=${1%/} d=${2%/}
  mkdir -p "$d"; obj_parse "$u" || return 1
  case "$OBJ_SCHEME" in
    gs) obj_gcloud storage rsync -r "$u" "$d" >/dev/null ;;
    az) obj_azcopy sync "$(obj_https "$u")" "$d" --recursive=true ;;
    *) echo "objects: obj_sync_down needs a gs:// or az:// prefix" >&2; return 1 ;;
  esac
}

# obj_list_json <url-prefix>  -> [{"name": <key relative to the prefix>, "md5": <base64 or "">, "size": n}]
#   0 listed (an empty prefix is []), 1 bad URL, 2 the store could not be asked (a transport or permission error):
#   callers that count objects must not read a failed list as "none".
obj_list_json() {
  local u=${1%/} p raw err rc=0
  obj_parse "$u" || return 1
  p=${OBJ_KEY:+$OBJ_KEY/}
  err=$(mktemp)
  case "$OBJ_SCHEME" in
    # --fetch-encrypted-object-hashes: CMEK objects (every tenant bucket) list without md5_hash otherwise. The listing
    # carries noncurrent generations of a versioned bucket (noncurrent_time set); only live objects are kept below.
    gs) raw=$(obj_gcloud storage objects list "gs://$OBJ_BUCKET/${p}**" --fetch-encrypted-object-hashes --format=json 2>"$err") || rc=$?
        if [ "$rc" -ne 0 ] && grep -qi 'matched no objects' "$err"; then raw='[]'; rc=0; fi ;;
    az) raw=$(az storage blob list --auth-mode login --account-name "$OBJ_ACCOUNT" --container-name "$OBJ_BUCKET" ${p:+--prefix "$p"} --num-results '*' \
          --query '[].{name:name, md5:properties.contentSettings.contentMd5, size:properties.contentLength}' -o json --only-show-errors 2>"$err") || rc=$? ;;
    *) rm -f "$err"; echo "objects: obj_ls needs a gs:// or az:// prefix" >&2; return 1 ;;
  esac
  if [ "$rc" -ne 0 ]; then echo "objects: cannot list $u/: $(tail -1 "$err")" >&2; rm -f "$err"; return 2; fi
  rm -f "$err"
  python3 -c 'import json,sys; p=sys.argv[1]; s=sys.stdin.read(); d=json.loads(s) if s.strip() else []
print(json.dumps([{"name": o["name"][len(p):], "md5": o.get("md5_hash") or o.get("md5Hash") or o.get("md5") or "", "size": int(o.get("size") or 0)} for o in (d or []) if o.get("name","").startswith(p) and not o["name"].endswith("/") and not o.get("noncurrent_time") and not o.get("soft_delete_time")]))' "$p" <<<"$raw" \
    || { echo "objects: cannot parse the listing of $u/" >&2; return 2; }
}
obj_ls() { obj_list_json "$1" | python3 -c 'import json,sys; [print(n) for n in sorted(o["name"] for o in json.load(sys.stdin))]'; }

obj_verify() { # obj_verify <dir> <url-prefix> <out.json>
  local d=${1%/} u=${2%/} out=$3 remote prefixes rc=0
  remote=$(mktemp); obj_list_json "$u" > "$remote" || { rm -f "$remote"; return 1; }
  prefixes=$(obj_protect_prefixes) || { rm -f "$remote"; return 1; }
  python3 - "$d" "$u" "$remote" "$out" "$prefixes" <<'PY' || rc=$?
import base64, hashlib, json, os, sys, time
d, url, remote, out = sys.argv[1:5]
prefs = [p for p in sys.argv[5].splitlines() if p]
def protected(name):
    return any(name.startswith(p) for p in prefs)
local = {}
for r, _ds, fs in os.walk(d):
    for f in fs:
        p = os.path.join(r, f)
        rel = os.path.relpath(p, d).replace(os.sep, "/")
        if protected(rel):
            continue
        h = hashlib.md5()
        with open(p, 'rb') as fh:
            for b in iter(lambda: fh.read(1 << 20), b''): h.update(b)
        local[rel] = base64.b64encode(h.digest()).decode()
rem = {o['name']: o.get('md5') or '' for o in json.load(open(remote)) if not protected(o['name'])}
missing = sorted(set(local) - set(rem))
mismatched = sorted(n for n in set(local) & set(rem) if rem[n] and rem[n] != local[n])
no_md5 = sorted(n for n in set(local) & set(rem) if not rem[n])
extra = sorted(set(rem) - set(local))
rep = {'local': d, 'remote': url, 'checkedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
       'localFiles': len(local), 'remoteFiles': len(rem), 'missing': missing, 'mismatched': mismatched,
       'remoteWithoutMd5': no_md5, 'extraRemote': extra, 'protectedPrefixes': prefs,
       'ok': not missing and not mismatched and not no_md5}
os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
json.dump(rep, open(out, 'w'), indent=1)
print(json.dumps({k: rep[k] if not isinstance(rep[k], list) else len(rep[k]) for k in ('localFiles', 'remoteFiles', 'missing', 'mismatched', 'remoteWithoutMd5', 'extraRemote', 'ok')}))
sys.exit(0 if rep['ok'] else 1)
PY
  rm -f "$remote"; return $rc
}
