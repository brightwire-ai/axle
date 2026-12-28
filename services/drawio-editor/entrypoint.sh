#!/bin/sh
set -eu

ancestors="${DRAWIO_FRAME_ANCESTORS:-'none'}"
# Allow only 'none', 'self', or space-separated https:// (or http://localhost) origins.
for tok in $ancestors; do
  case "$tok" in
    "'none'"|"'self'"|https://*|http://localhost:*|http://127.0.0.1:*) ;;
    *) echo "invalid DRAWIO_FRAME_ANCESTORS token: $tok" >&2; exit 2 ;;
  esac
done

mkdir -p /tmp/client_temp /tmp/proxy_temp /tmp/fastcgi_temp /tmp/uwsgi_temp /tmp/scgi_temp
sed "s|__FRAME_ANCESTORS__|${ancestors}|g" /etc/nginx/drawio.conf.template > /tmp/nginx.conf
exec nginx -c /tmp/nginx.conf -g "daemon off;"
