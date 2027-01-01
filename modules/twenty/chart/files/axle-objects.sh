# shellcheck shell=bash
# Axle object storage for shell hooks (plan unit A3). Source this file; do not execute it. It sources the
# identity-token.sh that sits next to it (plan unit A2) for the `objects` token.
#
#   axle_objects get  <url> <file>                 download to a same-directory temp file and move into place on HTTP 200; 404 is an error and leaves an existing destination untouched
#   axle_objects put  <url> <file> [content-type]  upload (single shot, streamed from disk); prints the new version
#   axle_objects list <prefix-url>                 prints one key per line (folder markers skipped)
#   axle_objects rm   <url>                        delete; an absent object is not an error
#   axle_objects stat <url>                        prints the version, or nothing when absent
#   axle_objects_join <bucket-or-url> <key>        prints <url>/<key>
#
# Object URLs: gs://<bucket>/<key> (Cloud Storage JSON API) or az://<account>/<container>/<key> (Blob REST,
# x-ms-version 2024-11-04, Entra bearer, no shared key). A bare name is a GCS bucket (the pre-A3 form of
# BACKUP_BUCKET / SITE_BUCKET). The version is the GCS generation or the Blob ETag without quotes.
# Endpoints: AXLE_GCS_ENDPOINT (default https://storage.googleapis.com), AZURE_BLOB_ENDPOINT (template with
# {account}, default https://{account}.blob.core.windows.net).
#
# curl only (no jq). Uploads stream from disk (--upload-file; --data-binary @file buffered an 864 MB dump in
# curl and OOMKilled a 2 GiB hook). Put Blob is single shot, so an az:// upload is capped at 5000 MiB. The bearer token reaches curl through a header file descriptor, never argv, and errors
# go to stderr with the HTTP status, never a token or a response body.
#
# The copies under modules/*/chart/files, modules/*/migrations, modules/*/sync, charts/axle-hub/files/chat
# and services/module-tools are byte-identical to tools/objects/axle-objects.sh (tools/objects/test.sh checks);
# edit the original and copy.

# shellcheck disable=SC1091  # sibling identity-token.sh is copied beside this file; the tools/objects original has none
. "$(dirname "${BASH_SOURCE[0]}")/identity-token.sh"

AXLE_OBJECTS_BLOB_VERSION=2024-11-04

# Percent-encode every byte except unreserved characters; `/` too unless $2 is "path".
axle_objects_enc() {
  local LC_ALL=C s=$1 out='' c i
  for ((i = 0; i < ${#s}; i++)); do
    c=${s:i:1}
    case "$c" in
      [A-Za-z0-9.~_-]) out+=$c ;;
      /) if [ "${2:-}" = path ]; then out+=/; else out+=%2F; fi ;;
      *) out+=$(printf '%%%02X' "'$c") ;;
    esac
  done
  printf '%s' "$out"
}

# Splits an object URL into AXLE_OBJ_SCHEME (gs|az), AXLE_OBJ_BUCKET (bucket or container), AXLE_OBJ_ACCOUNT
# and AXLE_OBJ_KEY. A bare name is gs://<name>.
axle_objects_parse() {
  local u=$1 rest
  case "$u" in
    gs://*) AXLE_OBJ_SCHEME=gs; rest=${u#gs://}; AXLE_OBJ_ACCOUNT=''; AXLE_OBJ_BUCKET=${rest%%/*} ;;
    az://*) AXLE_OBJ_SCHEME=az; rest=${u#az://}; AXLE_OBJ_ACCOUNT=${rest%%/*}; rest=${rest#*/}
            [ "$rest" != "${u#az://}" ] || { echo "objects: $u has no container" >&2; return 1; }
            AXLE_OBJ_BUCKET=${rest%%/*} ;;
    *://*) echo "objects: unknown scheme in $u (gs:// or az://)" >&2; return 1 ;;
    */*) echo "objects: $u has no scheme (gs:// or az://)" >&2; return 1 ;;
    '') echo "objects: empty object url" >&2; return 1 ;;
    *) AXLE_OBJ_SCHEME=gs; AXLE_OBJ_ACCOUNT=''; AXLE_OBJ_BUCKET=$u; rest=$u ;;
  esac
  if [ "${rest#*/}" = "$rest" ]; then AXLE_OBJ_KEY=''; else AXLE_OBJ_KEY=${rest#*/}; fi
  [ -n "$AXLE_OBJ_BUCKET" ] || { echo "objects: $u has no bucket" >&2; return 1; }
  case "$AXLE_OBJ_SCHEME" in
    az) [[ "$AXLE_OBJ_ACCOUNT" =~ ^[a-z0-9]{3,24}$ ]] || { echo "objects: invalid storage account in $u" >&2; return 1; } ;;
  esac
}

axle_objects_join() {
  local base=${1%/} key=${2#/}
  case "$base" in *://*) ;; *) base="gs://$base" ;; esac
  printf '%s/%s' "$base" "$key"
}

# Blob path of the parsed key: segments encoded, `/` kept, a trailing `/` sent as %2F (curl --upload-file
# appends the local file name to a URL that ends in `/`).
axle_objects_blob_path() {
  local p
  p=$(axle_objects_enc "$AXLE_OBJ_KEY" path)
  case "$p" in */) p="${p%/}%2F" ;; esac
  printf '%s' "$p"
}

axle_objects_blob_base() {
  local t=${AZURE_BLOB_ENDPOINT:-}
  [ -n "$t" ] || t='https://{account}.blob.core.windows.net'
  t=${t%/}
  case "$t" in *'{account}'*) printf '%s' "${t//'{account}'/$AXLE_OBJ_ACCOUNT}" ;; *) printf '%s/%s' "$t" "$AXLE_OBJ_ACCOUNT" ;; esac
}

# curl with the bearer token (fd header file) and, for Blob, the version and date headers. Prints the HTTP
# status on stdout; the body goes to $AXLE_OBJ_OUT (default /dev/null).
axle_objects_curl() {
  local token code
  token=$(axle_identity_token objects) || { echo "objects: no access token for the pod identity" >&2; return 1; }
  if [ "$AXLE_OBJ_SCHEME" = az ]; then
    code=$(curl -gsS --max-time "${AXLE_OBJECTS_TIMEOUT:-300}" -o "${AXLE_OBJ_OUT:-/dev/null}" -w '%{http_code}' \
      -H @<(printf 'Authorization: Bearer %s\nx-ms-version: %s\nx-ms-date: %s\n' "$token" "$AXLE_OBJECTS_BLOB_VERSION" "$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S GMT')") \
      "$@") || code=000
  else
    code=$(curl -gsS --max-time "${AXLE_OBJECTS_TIMEOUT:-300}" -o "${AXLE_OBJ_OUT:-/dev/null}" -w '%{http_code}' \
      -H @<(printf 'Authorization: Bearer %s\n' "$token") "$@") || code=000
  fi
  unset token
  printf '%s' "$code"
}

axle_objects() {
  local cmd=${1:-} url=${2:-} gcs code tmp
  gcs=${AXLE_GCS_ENDPOINT:-https://storage.googleapis.com}; gcs=${gcs%/}
  axle_objects_parse "$url" || return 1
  tmp=$(mktemp "${TMPDIR:-/tmp}/axle-objects.XXXXXX")
  case "$cmd" in
    get)
      local file=${3:?objects get: <url> <file>} dest_dir dest_tmp
      dest_dir=$(dirname -- "$file")
      [ -d "$dest_dir" ] || { echo "objects: get $url -> destination directory missing" >&2; rm -f "$tmp"; return 1; }
      dest_tmp=$(mktemp "$dest_dir/.axle-objects-get.XXXXXX") || { echo "objects: get $url -> cannot create temp file" >&2; rm -f "$tmp"; return 1; }
      if [ "$AXLE_OBJ_SCHEME" = az ]; then
        code=$(AXLE_OBJ_OUT=$dest_tmp axle_objects_curl "$(axle_objects_blob_base)/$AXLE_OBJ_BUCKET/$(axle_objects_blob_path)")
      else
        code=$(AXLE_OBJ_OUT=$dest_tmp axle_objects_curl "$gcs/storage/v1/b/$AXLE_OBJ_BUCKET/o/$(axle_objects_enc "$AXLE_OBJ_KEY")?alt=media")
      fi
      if [ "$code" != 200 ]; then
        echo "objects: get $url -> HTTP $code" >&2
        rm -f "$dest_tmp" "$tmp"
        return 1
      fi
      mv -f -- "$dest_tmp" "$file" || { echo "objects: get $url -> cannot replace destination" >&2; rm -f "$dest_tmp" "$tmp"; return 1; } ;;
    put)
      local file=${3:?objects put: <url> <file> [content-type]} ctype=${4:-application/octet-stream} hdrs
      if [ "$AXLE_OBJ_SCHEME" = az ]; then
        code=$(AXLE_OBJ_OUT=/dev/null axle_objects_curl -X PUT -D "$tmp" -H 'x-ms-blob-type: BlockBlob' -H "Content-Type: $ctype" \
          --upload-file "$file" "$(axle_objects_blob_base)/$AXLE_OBJ_BUCKET/$(axle_objects_blob_path)")
        [ "$code" = 201 ] || { echo "objects: put $url -> HTTP $code" >&2; rm -f "$tmp"; return 1; }
        hdrs=$(tr -d '\r' < "$tmp")
        printf '%s' "$hdrs" | sed -n 's/^[Ee][Tt][Aa][Gg]: *"\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' | head -n1
      else
        code=$(AXLE_OBJ_OUT=$tmp axle_objects_curl -X POST -H "Content-Type: $ctype" --upload-file "$file" \
          "$gcs/upload/storage/v1/b/$AXLE_OBJ_BUCKET/o?uploadType=media&name=$(axle_objects_enc "$AXLE_OBJ_KEY")")
        [ "$code" = 200 ] || { echo "objects: put $url -> HTTP $code" >&2; rm -f "$tmp"; return 1; }
        tr -d '\n' < "$tmp" | sed -n 's/.*"generation" *: *"\([^"]*\)".*/\1/p'
      fi ;;
    list)
      local marker='' page
      while :; do
        if [ "$AXLE_OBJ_SCHEME" = az ]; then
          code=$(AXLE_OBJ_OUT=$tmp axle_objects_curl "$(axle_objects_blob_base)/$AXLE_OBJ_BUCKET?restype=container&comp=list&maxresults=5000&prefix=$(axle_objects_enc "$AXLE_OBJ_KEY")${marker:+&marker=$(axle_objects_enc "$marker")}")
          [ "$code" = 200 ] || { echo "objects: list $url -> HTTP $code" >&2; rm -f "$tmp"; return 1; }
          tr -d '\n' < "$tmp" | grep -o '<Name>[^<]*</Name>' | sed 's/^<Name>//; s/<\/Name>$//' \
            | sed 's/&lt;/</g; s/&gt;/>/g; s/&quot;/"/g; s/&apos;/'"'"'/g; s/&amp;/\&/g' | grep -v '/$' || true
          marker=$(tr -d '\n' < "$tmp" | grep -o '<NextMarker>[^<]*</NextMarker>' | sed 's/^<NextMarker>//; s/<\/NextMarker>$//' || true)
        else
          code=$(AXLE_OBJ_OUT=$tmp axle_objects_curl "$gcs/storage/v1/b/$AXLE_OBJ_BUCKET/o?prefix=$(axle_objects_enc "$AXLE_OBJ_KEY")&fields=items(name),nextPageToken&maxResults=1000${marker:+&pageToken=$(axle_objects_enc "$marker")}")
          [ "$code" = 200 ] || { echo "objects: list $url -> HTTP $code" >&2; rm -f "$tmp"; return 1; }
          page=$(tr -d '\n' < "$tmp")
          printf '%s' "$page" | grep -o '"name" *: *"[^"]*"' | sed 's/^"name" *: *"//; s/"$//' | grep -v '/$' || true
          marker=$(printf '%s' "$page" | grep -o '"nextPageToken" *: *"[^"]*"' | sed 's/^"nextPageToken" *: *"//; s/"$//' || true)
        fi
        [ -n "$marker" ] || break
      done ;;
    rm)
      if [ "$AXLE_OBJ_SCHEME" = az ]; then
        code=$(axle_objects_curl -X DELETE "$(axle_objects_blob_base)/$AXLE_OBJ_BUCKET/$(axle_objects_blob_path)")
        case "$code" in 202|404) ;; *) echo "objects: rm $url -> HTTP $code" >&2; rm -f "$tmp"; return 1 ;; esac
      else
        code=$(axle_objects_curl -X DELETE "$gcs/storage/v1/b/$AXLE_OBJ_BUCKET/o/$(axle_objects_enc "$AXLE_OBJ_KEY")")
        case "$code" in 204|200|404) ;; *) echo "objects: rm $url -> HTTP $code" >&2; rm -f "$tmp"; return 1 ;; esac
      fi ;;
    stat)
      if [ "$AXLE_OBJ_SCHEME" = az ]; then
        code=$(AXLE_OBJ_OUT=/dev/null axle_objects_curl -I -D "$tmp" "$(axle_objects_blob_base)/$AXLE_OBJ_BUCKET/$(axle_objects_blob_path)")
        case "$code" in
          200) tr -d '\r' < "$tmp" | sed -n 's/^[Ee][Tt][Aa][Gg]: *"\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' | head -n1 ;;
          404) ;;
          *) echo "objects: stat $url -> HTTP $code" >&2; rm -f "$tmp"; return 1 ;;
        esac
      else
        code=$(AXLE_OBJ_OUT=$tmp axle_objects_curl "$gcs/storage/v1/b/$AXLE_OBJ_BUCKET/o/$(axle_objects_enc "$AXLE_OBJ_KEY")?fields=generation")
        case "$code" in
          200) tr -d '\n' < "$tmp" | sed -n 's/.*"generation" *: *"\([^"]*\)".*/\1/p' ;;
          404) ;;
          *) echo "objects: stat $url -> HTTP $code" >&2; rm -f "$tmp"; return 1 ;;
        esac
      fi ;;
    *) echo "objects: usage: axle_objects get|put|list|rm|stat <url> ..." >&2; rm -f "$tmp"; return 2 ;;
  esac
  rm -f "$tmp"
}
