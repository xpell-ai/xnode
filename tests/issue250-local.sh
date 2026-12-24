#!/bin/bash
# Disposable, one invocation per clean cluster. Run from XNode root.
set -euo pipefail
umask 077
export XPELL_PG_TEST_BIN="$(cd /opt/homebrew/opt/postgresql@17/bin && pwd -P)"
export PATH="$XPELL_PG_TEST_BIN:/opt/homebrew/opt/openssl/bin:$PATH"
[[ "$(postgres --version)" = 'postgres (PostgreSQL) 17.12 (Homebrew)' ]]
[[ "$(uname -m)" = arm64 ]]
s=$(mktemp -d /private/tmp/issue-76-poc248.XXXXXXXX)
export XPELL_PG_TEST_CLUSTER="$s/data" XPELL_PG_TEST_SOCKET="$s" XPELL_PG_TEST_CA="$s/server.pem"
port=$(python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1',0)); print(s.getsockname()[1])")
[[ "$port" -gt 10240 ]]
export XPELL_PG_TEST_PORT="$port"
openssl req -x509 -newkey rsa:2048 -noenc -keyout "$s/server.key" -out "$s/server.pem" -days 2 -subj /CN=localhost -addext 'subjectAltName=IP:127.0.0.1,DNS:localhost' 2>"$s/key.log"
openssl req -x509 -newkey rsa:2048 -noenc -keyout "$s/other.key" -out "$s/other.pem" -days 1 -subj /CN=localhost 2>>"$s/key.log"
initdb -D "$s/data" --locale=C -E UTF8 --auth-local=trust --auth-host=scram-sha-256 >"$s/init.log"
cat >>"$s/data/postgresql.conf" <<CFG
max_connections=6
superuser_reserved_connections=0
ssl=on
ssl_cert_file='$s/server.pem'
ssl_key_file='$s/server.key'
log_min_error_statement=panic
log_min_messages=fatal
listen_addresses='127.0.0.1'
port=$port
unix_socket_directories='$s'
CFG
if [[ "${XPELL_TEST_COUNTS:-}" == 1 ]]; then
  printf "shared_preload_libraries='pg_stat_statements'\npg_stat_statements.track='all'\n" >>"$s/data/postgresql.conf"
fi
cleanup() {
  if [[ -f "$s/data/postmaster.pid" ]]; then pg_ctl -D "$s/data" -m fast -w stop; fi
  if [[ ! -e "$s/data/postmaster.pid" && "$s" == /private/tmp/issue-76-poc248.???????? ]]; then
    python3 -c 'import shutil,sys;shutil.rmtree(sys.argv[1])' "$s"
  fi
}
trap cleanup EXIT
pg_ctl -D "$s/data" -l "$s/log" -w start
node --input-type=module <<'JS'
import fs from 'node:fs';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
const {XPELL_PG_TEST_CLUSTER:cluster,XPELL_PG_TEST_BIN:binary,XPELL_PG_TEST_SOCKET:socket,XPELL_PG_TEST_PORT:p}=process.env,port=+p;
const pid=+fs.readFileSync(cluster+'/postmaster.pid','utf8').split('\n')[0];
const marker={_purpose:'issue76-postgresql-qualification',_version:1,pid,cluster,port,socket,binary,version:execFileSync(binary+'/postgres',['--version'],{encoding:'utf8'}).trim(),binary_sha256:crypto.createHash('sha256').update(fs.readFileSync(binary+'/postgres')).digest('hex')};
fs.writeFileSync(socket+'/fixture-identity.json',JSON.stringify(marker));
console.log('FIXTURE',port,marker.version,marker.binary_sha256);
JS
if [[ "${NATIVE250:-}" = 1 ]]; then node --import ./tests/postgresql-network-guard.mjs --test --test-concurrency=1 tests/issue250.test.mjs; elif [[ "${SETTLE250:-}" = 1 ]]; then node --import ./tests/postgresql-network-guard.mjs ../router/server/test/Issue250.settlement.mjs; else node ../router/server/test/Issue250.local.mjs; fi
