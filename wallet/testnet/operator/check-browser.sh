#!/bin/bash
# Run only with a private user/network namespace and matching isolated loopback.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
test "$(ip -o link |wc -l)" -eq 1
test -z "$(ip route list default)"
test -z "$(ip -6 route list default)"
python3 -IB -c 'import socket;assert socket.if_nameindex()==[(1,"lo")]'
test "$(id -u)" = 0
awk 'NR==1 && $1==0 && $2!=0 && $3==1{ok=1} END{exit !(NR==1 && ok)}' /proc/self/uid_map
test -n "$CARGO_TARGET_DIR" && test -n "$TMPDIR"
tmp=$(mktemp -d "$TMPDIR/reader-XXXXXXXX")
pids=()
cleanup() {
  trap - EXIT
  for pid in "${pids[@]}"; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
cp -R dist "$tmp/web"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=test-wallet.covex.studio' \
    -addext 'subjectAltName=DNS:test-wallet.covex.studio' -keyout "$tmp/privkey.pem" -out "$tmp/fullchain.pem" 2>/dev/null
pin=$(openssl x509 -in "$tmp/fullchain.pem" -pubkey -noout | openssl pkey -pubin -outform DER |
  openssl dgst -sha256 -binary | openssl base64 -A)
sed -e 's/@V4@/127.0.0.1/g' -e 's/@V6@/[::1]/g' -e "s|/etc/nginx/tls/covex.studio|$tmp|g" \
  -e "s|/srv/covex-test-wallet/current|$tmp|g" test-wallet.conf.in > "$tmp/reader.conf"
cat >"$tmp/nginx.conf" <<EOF
user root;
daemon off;
master_process off;
worker_processes 1;
pid $tmp/nginx.pid;
error_log $tmp/nginx.log warn;
events { worker_connections 128; }
http {
  access_log off;
  client_body_temp_path $tmp/request;
  proxy_temp_path $tmp/replies;
  fastcgi_temp_path $tmp/fastcgi;
  uwsgi_temp_path $tmp/uwsgi;
  scgi_temp_path $tmp/scgi;
  include $tmp/reader.conf;
}
EOF
/usr/sbin/nginx -v
/usr/sbin/nginx -t -q -p "$tmp/" -c "$tmp/nginx.conf"
if [[ "${1:-}" = --config-only ]]; then exit 0; fi
test "$#" = 0
"$CARGO_TARGET_DIR/debug/examples/browser_source" --isolated-fixture > "$tmp/node" &
source_pid=$!
pids+=("$source_pid")
"$CARGO_TARGET_DIR/release/covex-testnet14-read" --serve > "$tmp/service" &
pids+=("$!")
/usr/sbin/nginx -p "$tmp/" -c "$tmp/nginx.conf" &
pids+=("$!")
for i in {1..100}; do
  if grep -Fq ready "$tmp/node" && grep -Fq 'listening on loopback' "$tmp/service" && test -s "$tmp/nginx.pid"; then break; fi
  sleep .02
done
grep -Fq ready "$tmp/node"
grep -Fq 'listening on loopback' "$tmp/service"
test -s "$tmp/nginx.pid"
timeout -k 5s 45s node check-browser.mjs "$pin"
wait "$source_pid"
pids=("${pids[@]:1}")
grep -F 'fixture stopped after 4 sessions, 15 reads, 1 exact synthetic address' "$tmp/node"
cleanup
python3 -IB - <<'PY'
import socket
for port in (80,443,18214,18944):
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        s.bind(('127.0.0.1',port))
print('All four listener ports released.')
PY
