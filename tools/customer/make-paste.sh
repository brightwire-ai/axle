#!/usr/bin/env bash
# make-paste.sh: render the one line a customer admin pastes into Azure Cloud Shell (Bash). The line carries
# tools/customer/bootstrap.sh itself (gzip, base64) and the operator's PUBLIC certificate (base64 DER), so Cloud
# Shell fetches nothing: the axle repository is private and the customer has no access to it.
#
#   make-paste.sh <slug> <cert.pem|cert.cer> [bootstrap flags...]
#   make-paste.sh --new-key <slug> [bootstrap flags...]
#
# --new-key first makes the per-customer key pair in ${AXLE_SP_DIR:-~/.azure-<slug>/sp} (the private key never
# leaves this machine): <slug>-axle-terraform.pem (key + certificate, for az login), .pfx (Terraform) and .cer
# (public). It refuses to overwrite an existing key. Extra flags (--region, --budget-amount, --budget-email,
# --billing-scope, --github-org, --check, --legacy-terraform-consent) are passed to bootstrap.sh; --slug,
# --cert-b64 and --thumbprint are set here. The certificate input may be a combined key + certificate PEM: only
# the certificate is put in the line.
# The line goes to stdout (or to -o FILE); notes for the operator go to stderr.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; }

NEW_KEY=0; OUT=""
if [ "${1:-}" = --new-key ]; then NEW_KEY=1; shift; fi
case "${1:-}" in -h|--help|"") usage; [ -n "${1:-}" ] && exit 0; exit 2 ;; esac
SLUG=$1; shift
[[ "$SLUG" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || { echo "error: slug must be lower case letters, digits and dashes" >&2; exit 2; }
APP="$SLUG-axle-terraform"
DIR=${AXLE_SP_DIR:-$HOME/.azure-$SLUG/sp}

if [ "$NEW_KEY" = 1 ]; then
  CERT="$DIR/$APP.cer"
  for f in "$DIR/$APP.pem" "$DIR/$APP.pfx" "$CERT"; do
    [ ! -e "$f" ] || { echo "error: $f exists; this customer already has a key pair (drop --new-key)" >&2; exit 1; }
  done
  install -d -m 700 "$DIR"
  umask 077
  openssl req -x509 -newkey rsa:4096 -sha256 -days 365 -nodes -subj "/CN=$APP" \
    -keyout "$DIR/key.pem" -out "$CERT" 2>/dev/null
  cat "$DIR/key.pem" "$CERT" > "$DIR/$APP.pem"
  # Terraform's azurerm and azuread providers read a PKCS#12 bundle, not PEM.
  openssl pkcs12 -export -inkey "$DIR/key.pem" -in "$CERT" -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES \
    -macalg sha1 -passout pass: -out "$DIR/$APP.pfx"
  rm -f "$DIR/key.pem"
  chmod 600 "$DIR"/*
  echo "new key pair in $DIR ($APP.pem, .pfx, .cer); the private key stays here" >&2
else
  CERT=${1:-}
  [ -n "$CERT" ] || { usage >&2; exit 2; }
  shift
  [ -r "$CERT" ] || { echo "error: cannot read $CERT" >&2; exit 1; }
fi

PASS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o) OUT=$2; shift 2 ;;
    --slug|--cert-b64|--cert-url|--cert-file|--thumbprint) echo "error: $1 is set by make-paste.sh" >&2; exit 2 ;;
    --check|--yes|-y|--legacy-terraform-consent) PASS+=("$1"); shift ;;
    --*) [ $# -ge 2 ] || { echo "error: $1 needs a value" >&2; exit 2; }; PASS+=("$1" "$2"); shift 2 ;;
    *) echo "error: unexpected argument $1" >&2; exit 2 ;;
  esac
done

# Only the certificate: openssl x509 reads the CERTIFICATE block and ignores a private key next to it.
CERT_B64=$(openssl x509 -in "$CERT" -outform der 2>/dev/null | openssl base64 -A) \
  || { echo "error: $CERT holds no X.509 certificate" >&2; exit 1; }
[ -n "$CERT_B64" ] || { echo "error: $CERT holds no X.509 certificate" >&2; exit 1; }
THUMB=$(openssl x509 -in "$CERT" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr '[:lower:]' '[:upper:]')
END=$(openssl x509 -in "$CERT" -noout -enddate | sed 's/^notAfter=//')

REV=$(git -C "$HERE" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
if [ -n "$(git -C "$HERE" status --porcelain -- bootstrap.sh 2>/dev/null)" ]; then REV="$REV+local"; fi
SCRIPT_B64=$(sed "s/^VERSION=\"dev\"/VERSION=\"axle $REV\"/" "$HERE/bootstrap.sh" | gzip -9n | openssl base64 -A)

ARGS="--slug $SLUG --cert-b64 $CERT_B64 --thumbprint $THUMB"
if [ ${#PASS[@]} -gt 0 ]; then
  for a in "${PASS[@]}"; do ARGS="$ARGS $(printf '%q' "$a")"; done
fi
LINE="f=\$(mktemp) && echo $SCRIPT_B64 | base64 -d | gunzip > \"\$f\" && bash \"\$f\" $ARGS; rc=\$?; rm -f \"\$f\"; (exit \$rc)"

if [ -n "$OUT" ]; then printf '%s\n' "$LINE" > "$OUT"; else printf '%s\n' "$LINE"; fi
{
  echo "paste line for $SLUG: ${#LINE} characters, bootstrap.sh at axle $REV"
  echo "certificate $THUMB (public only), valid until $END"
  echo "the admin pastes it into Cloud Shell (Bash); render again with --check for a read-only line"
} >&2
