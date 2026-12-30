#!/bin/sh
# Use only in an isolated Linux namespace with the loopback interface.
set -eu
umask 077
python3 -IB -c 'import socket, sys; sys.exit([name for _, name in socket.if_nameindex()] != ["lo"])' \
    || { echo 'Isolate network first.' >&2; exit 2; }
if [ "$(id -u)" = 0 ]; then
    # In a disposable user namespace uid 0 maps only to the caller.
    awk 'NR == 1 && $1 == 0 && $2 != 0 && $3 == 1 { ok=1 } END { exit !(NR==1 && ok) }' /proc/self/uid_map ||
        { echo 'Do not run with host root privileges.' >&2; exit 2; }
fi
cd "$(dirname "$0")"
tmp=$(mktemp -d)
pid=
cleanup() {
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
sh pack-web.sh "$tmp/output"
(
    cd "$tmp/output"
    sha256sum --strict -c covex-test-wallet.tar.gz.sha256 >/dev/null
    tar -xzf covex-test-wallet.tar.gz --no-same-owner
    sha256sum --strict -c SHA256SUMS >/dev/null
)
mkdir "$tmp/logs"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=test-wallet.covex.studio' \
    -addext 'subjectAltName=DNS:test-wallet.covex.studio' \
    -keyout "$tmp/privkey.pem" -out "$tmp/fullchain.pem" 2>/dev/null
port=$(python3 -IB -c 'import socket
s = socket.socket()
s.bind(("127.0.0.1",0))
print(s.getsockname()[1])')
sed -e "s|listen 443 ssl;|listen 127.0.0.1:$port ssl;|" \
    -e "s|/srv/covex-test-wallet/current/web|$tmp/output/web|" \
    -e "s|/etc/nginx/tls/covex.studio/|$tmp/|g" \
    "$tmp/output/ops/test-wallet.conf" > "$tmp/test.conf"
cat > "$tmp/nginx.conf" <<EOF
user root root;
daemon off;
master_process off;
worker_processes 1;
pid $tmp/nginx.pid;
error_log $tmp/logs/error.log crit;
events { worker_connections 64; }
http {
    access_log off;
    client_body_temp_path $tmp/request;
    proxy_temp_path $tmp/replies;
    fastcgi_temp_path $tmp/fastcgi;
    uwsgi_temp_path $tmp/uwsgi;
    scgi_temp_path $tmp/scgi;
    include $tmp/test.conf;
}
EOF
/usr/sbin/nginx -v
/usr/sbin/nginx -t -q -p "$tmp/" -c "$tmp/nginx.conf"
/usr/sbin/nginx -p "$tmp/" -c "$tmp/nginx.conf" &
pid=$!
python3 -IB - "$tmp" "$port" <<'PY'
import http.client as http
import pathlib, socket, ssl, sys, time
directory, port = pathlib.Path(sys.argv[1]), int(sys.argv[2])
name = "test-wallet.covex.studio"
context = ssl.create_default_context(cafile=str(directory / "fullchain.pem"))
def get(path, status, method='GET', host=name):
    deadline = time.monotonic() + 3
    while True:
        try:
            raw = socket.create_connection(('127.0.0.1', port), 2)
            break
        except ConnectionRefusedError:
            if time.monotonic() > deadline:
                raise
            time.sleep(.05)
    with context.wrap_socket(raw, server_hostname=name) as sock:
        sock.sendall(f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n'.encode('ascii'))
        reply = http.HTTPResponse(sock, method=method)
        reply.begin()
        assert reply.status == status, (path, reply.status)
        payload = reply.read()
        if status != 200: return
        assert 'no-store' == reply.headers['Cache-Control']
        assert 'no-referrer' == reply.headers['Referrer-Policy']
        assert 'DENY' == reply.headers['X-Frame-Options']
        assert 'noindex' in reply.headers['X-Robots-Tag']
        policy = reply.headers['Content-Security-Policy']
        for token in ("default-src 'none'", "frame-ancestors 'none'", "object-src 'none'", "'wasm-unsafe-eval'"):
            assert token in policy
        assert "'unsafe-eval'" not in policy and "'unsafe-inline'" not in policy
        assert reply.headers['Cross-Origin-Opener-Policy'] == ('unsafe-none' if path == '/connect.html' else 'same-origin')
        assert not reply.getheader('Set-Cookie') and not reply.getheader('Access-Control-Allow-Origin')
        if path.endswith('.mjs'): assert reply.headers['Content-Type'] == 'text/javascript'
        if path.endswith('.wasm'): assert reply.headers['Content-Type'] == 'application/wasm'
        expected = directory / 'output' / 'web' / (path.lstrip('/') or 'index.html')
        assert payload == (b'' if method == 'HEAD' else expected.read_bytes())
assets = sorted((directory / 'output' / 'web').iterdir())
for doc in assets: get('/'+doc.name, 200)
get('/',200)
get('/',200,'HEAD')
get('/',405,'POST')
get('/',421,host='other.example')
get('/connect.html?target=bad',400)
for path in ('/api/health','/kaspa/testnet-14/wrpc/json','/sw.js','/ops/test-wallet.conf','/ignored'):
    get(path,404)
print(f'Static TLS wallet: {len(assets)} exact files, homepage, HEAD and eight refusals verified.')
PY
