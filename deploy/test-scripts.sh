#!/usr/bin/env bash
# The decisions of the deployment scripts, against stand-ins for Docker, GitHub and the host: which image is used,
# what a failure leaves behind, how a release is fetched and unpacked. No Docker, network or root needed.
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
TEMP="$(mktemp -d)"
trap 'rm -rf -- "$TEMP"' EXIT
export MOCK_LOG="$TEMP/docker.log" MOCK_RELEASE="$TEMP/release" CC_DESK_TUNNEL_COMMAND="$TEMP/bin/cc-desk-tunnel"
export PATH="$TEMP/bin:$PATH"
mkdir -p "$TEMP/bin" "$MOCK_RELEASE"

# A program directory as a release archive unpacks it, at a version of our choosing.
program() {
  mkdir -p "$1/deploy/docker" "$1/apps/desktop"
  for file in manage.sh install.sh; do tr -d '\r' < "$ROOT/deploy/$file" > "$1/deploy/$file"; done
  cp -r "$ROOT/deploy/auto-upgrade" "$1/deploy/"
  cp "$ROOT/deploy/compose.yml" "$1/deploy/"
  cp "$ROOT/deploy/docker/compose.yaml" "$1/deploy/docker/"
  printf '{\n  "version": "%s",\n}\n' "$2" > "$1/apps/desktop/package.json"
}
# The release on the stand-in GitHub: its archive and SHA256SUMS.
release() {
  rm -rf "$TEMP/archive" "$MOCK_RELEASE"/*
  program "$TEMP/archive" "$1"
  tar -czf "$MOCK_RELEASE/cc-desk-tunnel-server-$1.tar.gz" -C "$TEMP/archive" deploy apps
  (cd "$MOCK_RELEASE" && sha256sum "cc-desk-tunnel-server-$1.tar.gz" > SHA256SUMS)
}
cat > "$TEMP/bin/docker" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$MOCK_LOG"
case "$1 $2" in
  'pull '*) [[ "${FAIL_PULL:-0}" != 1 ]]; exit ;;
  'image inspect')
    [[ "${MISSING_IMAGE:-0}" != 1 ]] || exit 1
    [[ "$*" != *'{{.Id}}'* ]] || echo "sha256:${*: -1}"
    exit ;;
  'image rm') exit 0 ;;
  'inspect '*) echo healthy; exit ;;
  'exec '*) [[ -z "${MOCK_RUNNING:-}" ]] || echo "$MOCK_RUNNING"; exit ;;
esac
case " $* " in
  *' build '*) [[ "${FAIL_BUILD:-0}" != 1 ]]; exit ;;
  *' ps '*) [[ -n "${STOPPED:-}" ]] || echo mock-container ;;
esac
exit 0
MOCK
cat > "$TEMP/bin/curl" <<'MOCK'
#!/usr/bin/env bash
output='' url=''
while (($#)); do
  case "$1" in -o) output="$2"; shift ;; https://*) url="$1" ;; esac
  shift
done
file="$MOCK_RELEASE/${url##*/}"
[[ "$url" == "https://github.com/${MOCK_REPO:-rubyangxg/cc-desk-tunnel}/releases/"* && -f "$file" ]] || exit 22
version="$(ls "$MOCK_RELEASE" | sed -n 's/^cc-desk-tunnel-server-\(.*\)\.tar\.gz$/\1/p')"
[[ "$url" == */latest/download/* || "$url" == */download/v$version/* ]] || exit 22
if [[ -n "$output" ]]; then cp "$file" "$output"; else cat "$file"; fi
MOCK
cat > "$TEMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
echo "systemctl $*" >> "$MOCK_LOG"
case "$1" in is-enabled) echo enabled ;; is-active) echo active ;; esac
MOCK
chmod +x "$TEMP/bin/"*

DEPLOYED="$TEMP/deployed"
export PROXY_DEPLOY_CONFIG="$TEMP/config.env"
mkdir -p "$TEMP/data/config"
touch "$TEMP/data/.cc-desk-tunnel-data" "$TEMP/data/config/service.env"
deployment() {
  rm -rf "$DEPLOYED"
  program "$DEPLOYED" "$1"
  cat > "$PROXY_DEPLOY_CONFIG" <<CONFIG
PROJECT_NAME='fixture'
DATA_DIR='$TEMP/data'
PROXY_IMAGE='${2:-cc-desk-tunnel:local}'
MODE='nginx'
CONNECTION_URL='wss://fixture/ws'
CONTROL_PORT='8787'
CONTROL_BIND='127.0.0.1'
CONFIG
  : > "$MOCK_LOG"
}
manage() { bash "$DEPLOYED/deploy/manage.sh" "$@"; }
image() { sed -n "s/^PROXY_IMAGE='\(.*\)'$/\1/p" "$PROXY_DEPLOY_CONFIG"; }

# The prebuilt image of the program's own version.
deployment 1.2.3
manage pull
test "$(image)" = ghcr.io/rubyangxg/cc-desk-tunnel:1.2.3
! grep -q ' build ' "$MOCK_LOG"
! grep -q ' up ' "$MOCK_LOG"
# No image to pull: built here, and only then configured.
deployment 1.2.3
FAIL_PULL=1 CC_DESK_TUNNEL_UNPACKED=1 manage upgrade > /dev/null
test "$(image)" = cc-desk-tunnel:local
grep -q ' build --pull' "$MOCK_LOG"
grep -q ' up -d --no-build' "$MOCK_LOG"
# Neither: the deployment stays as it was and nothing restarts.
for failure in 'FAIL_PULL=1 FAIL_BUILD=1' 'FAIL_PULL=1 CC_DESK_TUNNEL_BUILD=0'; do
  deployment 1.2.3 old:1
  if env $failure CC_DESK_TUNNEL_UNPACKED=1 bash "$DEPLOYED/deploy/manage.sh" upgrade > /dev/null 2>&1; then
    echo "Upgrade went on with no image ($failure)." >&2; exit 1
  fi
  test "$(image)" = old:1
  ! grep -q ' up ' "$MOCK_LOG"
done
# Asked to build: no pull.
deployment 1.2.3
CC_DESK_TUNNEL_BUILD=1 CC_DESK_TUNNEL_UNPACKED=1 manage upgrade > /dev/null
! grep -q '^pull ' "$MOCK_LOG"
# up gets the image first when there is none yet, as after init.
deployment 1.2.3
MISSING_IMAGE=1 manage up
grep -q '^pull ghcr.io/rubyangxg/cc-desk-tunnel:1.2.3' "$MOCK_LOG"

# upgrade fetches the newest release, checks it, unpacks it and goes on with the script it brought. The image it
# replaces goes; one of the administrator's own stays.
release 1.3.0
deployment 1.2.3 ghcr.io/rubyangxg/cc-desk-tunnel:1.2.3
manage upgrade > "$TEMP/upgrade.log"
grep -q '"version": "1.3.0"' "$DEPLOYED/apps/desktop/package.json"
test "$(image)" = ghcr.io/rubyangxg/cc-desk-tunnel:1.3.0
grep -q '^image rm ghcr.io/rubyangxg/cc-desk-tunnel:1.2.3' "$MOCK_LOG"
deployment 1.2.3 my-own:1
manage upgrade > /dev/null
! grep -q '^image rm' "$MOCK_LOG"
# Nothing newer: nothing is fetched, and the image of the version here is used again. The same without GitHub.
release 1.2.3
deployment 1.2.3 old:1
manage upgrade > /dev/null
test "$(image)" = ghcr.io/rubyangxg/cc-desk-tunnel:1.2.3
release 1.2.0
deployment 1.2.3 old:1
manage upgrade > /dev/null
grep -q '"version": "1.2.3"' "$DEPLOYED/apps/desktop/package.json"
rm -f "$MOCK_RELEASE"/*
deployment 1.2.3 old:1
manage upgrade > /dev/null
test "$(image)" = ghcr.io/rubyangxg/cc-desk-tunnel:1.2.3
# A version asked for, and one that does not exist.
release 1.2.9
deployment 1.2.3
CC_DESK_TUNNEL_VERSION=1.2.9 manage upgrade > /dev/null
test "$(image)" = ghcr.io/rubyangxg/cc-desk-tunnel:1.2.9
deployment 1.2.3 old:1
if CC_DESK_TUNNEL_VERSION=9.9.9 manage upgrade > /dev/null 2>&1; then echo 'A missing version was accepted.' >&2; exit 1; fi
if CC_DESK_TUNNEL_VERSION=latest manage upgrade > /dev/null 2>&1; then echo 'A malformed version was accepted.' >&2; exit 1; fi
test "$(image)" = old:1
test ! -s "$MOCK_LOG"
# An archive that does not match SHA256SUMS is not unpacked.
release 1.3.0
echo tampered >> "$MOCK_RELEASE/cc-desk-tunnel-server-1.3.0.tar.gz"
deployment 1.2.3 old:1
if manage upgrade > /dev/null 2>&1; then echo 'A tampered archive was accepted.' >&2; exit 1; fi
grep -q '"version": "1.2.3"' "$DEPLOYED/apps/desktop/package.json"

# A backup holds the data without what is of the moment, and says where it is from. A restore asks first, saves
# what it replaces, takes the backup's data and token and keeps this machine's way in.
deployment 1.2.3
data="$TEMP/data" backups="$TEMP/backups"
mkdir -p "$data"/{home,workspace,tls,state/connections} "$backups"
printf "PROXY_TOKEN='from-backup'\nPROXY_TLS_MODE='direct'\nPROXY_CERT_NAME='old.example'\n" > "$data/config/service.env"
echo kept > "$data/home/marker"; echo moment > "$data/state/connections/key"; echo old > "$data/tls/control.crt"
(cd "$backups" && manage backup > /dev/null)
archive="$(ls "$backups"/cc-desk-tunnel-backup-*.tar.gz)"
tar -tzf "$archive" | grep -Fxq ./home/marker
! tar -tzf "$archive" | grep -q 'connections/key'
tar -xzOf "$archive" cc-desk-tunnel-backup.txt | grep -qx 'version=1.2.3'
if manage backup "$data/home/inside.tar.gz" > /dev/null 2>&1; then echo 'A backup inside the data was accepted.' >&2; exit 1; fi
printf "PROXY_TOKEN='here'\nPROXY_TLS_MODE='reverse-proxy'\nPROXY_CERT_NAME='new.example'\n" > "$data/config/service.env"
echo changed > "$data/home/marker"; echo added > "$data/home/added"; echo new > "$data/tls/control.crt"
if manage restore "$archive" < /dev/null > /dev/null 2>&1; then echo 'A restore went on unconfirmed.' >&2; exit 1; fi
test "$(cat "$data/home/marker")" = changed
manage restore "$archive" --yes > /dev/null
test "$(cat "$data/home/marker")" = kept
test ! -e "$data/home/added" && test ! -e "$data/.restore" && test ! -e "$data/.replaced"
grep -qx "PROXY_TOKEN='from-backup'" "$data/config/service.env"
grep -qx "PROXY_TLS_MODE='reverse-proxy'" "$data/config/service.env"
grep -qx "PROXY_CERT_NAME='new.example'" "$data/config/service.env"
test "$(cat "$data/tls/control.crt")" = new
grep -q ' up -d --no-build' "$MOCK_LOG"
test "$(tar -xzOf "$(ls "$backups"/*-before-restore.tar.gz)" ./home/added)" = added
# Data of a newer version is not given to an older one.
deployment 1.2.0
if manage restore "$archive" --yes > /dev/null 2>&1; then echo 'A newer backup was restored.' >&2; exit 1; fi
# A host is checked before anything else is done; underscores are fine (see the installer below).
if manage init --host https://example.com --data "$TEMP/none" > /dev/null 2>&1; then echo 'A URL was taken for a host.' >&2; exit 1; fi

# What the scripts say is in Chinese, or in English once CC_DESK_TUNNEL_LANG=en asks for it, which the commands
# after it keep, and an upgrade too; =zh goes back. Nothing in English is left in Chinese.
chinese() { LC_ALL=C.UTF-8 grep -qP '[\x{3000}-\x{9fff}\x{ff00}-\x{ffef}]' "$@"; }
deployment 1.2.3
if manage frob > /dev/null 2> "$TEMP/said"; then echo 'An unknown command was taken.' >&2; exit 1; fi
grep -qx '未知命令：frob' "$TEMP/said"
manage help | grep -qx '用法：'
CC_DESK_TUNNEL_LANG=en manage status > /dev/null
grep -qx "SCRIPT_LANG='en'" "$PROXY_DEPLOY_CONFIG"
manage frob > "$TEMP/said" 2>&1 || true
grep -qx 'Unknown command: frob' "$TEMP/said"
! chinese "$TEMP/said"
release 1.3.0
manage upgrade > "$TEMP/said" 2>&1
grep -q 'Downloading cc-desk-tunnel-server-1.3.0.tar.gz' "$TEMP/said"
grep -q 'CC Desk Tunnel deployment summary' "$TEMP/said"
! chinese "$TEMP/said"
CC_DESK_TUNNEL_LANG=zh manage status > /dev/null
grep -qx "SCRIPT_LANG='zh'" "$PROXY_DEPLOY_CONFIG"
manage frob > "$TEMP/said" 2>&1 || true
grep -qx '未知命令：frob' "$TEMP/said"

# The one-line installer, as root on Linux: a first install, then the command it leaves, then an upgrade.
if [[ "$(uname -s)" != Linux ]]; then
  echo 'PASS: image choice, failures, release upgrade, backup and restore, language. SKIP: the installer, which needs Linux.'
  exit 0
fi
for tool in id chown uname openssl; do
  case "$tool" in
    id) body='echo 0' ;;
    chown) body='exit 0' ;;
    uname) body='if [[ "$1" = -s ]]; then echo Linux; else echo x86_64; fi' ;;
    openssl) body='printf "%064d\n" 0' ;;
  esac
  printf '#!/usr/bin/env bash\n%s\n' "$body" > "$TEMP/bin/$tool"
  chmod +x "$TEMP/bin/$tool"
done
unset PROXY_DEPLOY_CONFIG
export CC_DESK_TUNNEL_DIR="$TEMP/installed"
release 1.3.0
: > "$MOCK_LOG"
tr -d '\r' < "$ROOT/deploy/install.sh" > "$TEMP/install.sh"
# In English, which the installation keeps for the installer run again.
printf 'y\n' | CC_DESK_TUNNEL_LANG=en bash "$TEMP/install.sh" init --host my_box.example.com --mode nginx \
  --data "$TEMP/installed-data" > "$TEMP/install.log" 2>&1
! chinese "$TEMP/install.log"
grep -q '"version": "1.3.0"' "$TEMP/installed/apps/desktop/package.json"
grep -q "CONNECTION_URL='wss://my_box.example.com/ws'" "$TEMP/installed/.local/docker.env"
grep -qx "SCRIPT_LANG='en'" "$TEMP/installed/.local/docker.env"
grep -q "deploy/manage.sh" "$CC_DESK_TUNNEL_COMMAND"
MISSING_IMAGE=1 bash "$CC_DESK_TUNNEL_COMMAND" up > /dev/null
grep -q "PROXY_IMAGE='ghcr.io/rubyangxg/cc-desk-tunnel:1.3.0'" "$TEMP/installed/.local/docker.env"
release 1.4.0
: > "$MOCK_LOG"
printf 'y\n' | bash "$TEMP/install.sh" > "$TEMP/reinstall.log" 2>&1
grep -q 'Found a deployment' "$TEMP/reinstall.log"
! chinese "$TEMP/reinstall.log"
grep -q "PROXY_IMAGE='ghcr.io/rubyangxg/cc-desk-tunnel:1.4.0'" "$TEMP/installed/.local/docker.env"
test "$(grep -c '^pull ' "$MOCK_LOG")" = 1
# Automatic upgrades stay off: neither installing nor upgrading touches systemd.
if grep -q systemctl "$MOCK_LOG"; then echo 'systemd was touched.' >&2; exit 1; fi
test ! -e "$TEMP/units"
grep -q 'running version 1.3.0' "$TEMP/reinstall.log"
# The version shown is the one running, not the program here, which an upgrade from the client leaves behind.
release 1.5.0
printf "n\n" | MOCK_RUNNING=1.4.7 bash "$TEMP/install.sh" > "$TEMP/running.log"
grep -q '(running version 1.4.7); the newest version is 1.5.0' "$TEMP/running.log"
# Stopped: the data directory's program where it is the newer one, as the container would start it.
printf "n\n" | STOPPED=1 bash "$TEMP/install.sh" > "$TEMP/stopped.log"
grep -q '(running version 1.4.0)' "$TEMP/stopped.log"
mkdir -p "$TEMP/installed-data/program/1.4.8/apps/server/src"
touch "$TEMP/installed-data/program/1.4.8/apps/server/src/main.ts"
echo 1.4.8 > "$TEMP/installed-data/program/current"
printf "n\n" | STOPPED=1 bash "$TEMP/install.sh" > "$TEMP/stopped.log"
grep -q '(running version 1.4.8)' "$TEMP/stopped.log"
echo 1.3.9 > "$TEMP/installed-data/program/current"
mv "$TEMP/installed-data/program/1.4.8" "$TEMP/installed-data/program/1.3.9"
printf "n\n" | STOPPED=1 bash "$TEMP/install.sh" > "$TEMP/stopped.log"
grep -q '(running version 1.4.0)' "$TEMP/stopped.log"
bash "$CC_DESK_TUNNEL_COMMAND" uninstall > /dev/null
test ! -e "$CC_DESK_TUNNEL_COMMAND"

# A fork's releases: CC_DESK_TUNNEL_REPO is where manage.sh looks, and only there.
export PROXY_DEPLOY_CONFIG="$TEMP/config.env"
release 1.3.0
deployment 1.2.3
CC_DESK_TUNNEL_REPO=someone/fork manage upgrade > /dev/null 2>&1
grep -q '"version": "1.2.3"' "$DEPLOYED/apps/desktop/package.json"
CC_DESK_TUNNEL_REPO=someone/fork MOCK_REPO=someone/fork manage upgrade > /dev/null
grep -q '"version": "1.3.0"' "$DEPLOYED/apps/desktop/package.json"

# The opt-in automatic upgrade (deploy/auto-upgrade): forward only, from the version that actually runs.
export CC_DESK_TUNNEL_DIR="$DEPLOYED" CC_DESK_TUNNEL_AUTO_UPGRADE_STATE="$TEMP/auto"
auto() {
  rm -rf "$TEMP/auto"
  bash "$ROOT/deploy/auto-upgrade/cc-desk-tunnel-auto-upgrade" > "$TEMP/auto.log" 2>&1
}
nothing_fetched() {
  grep -q "\"version\": \"$1\"" "$DEPLOYED/apps/desktop/package.json"
  test -z "$(ls -A "$TEMP/auto/backups")"
  if grep -qE '^compose .* (stop|up)( |$)' "$MOCK_LOG"; then echo 'The service was touched.' >&2; exit 1; fi
}
# An older release (the upstream 0.3.9 against a running 0.4.45) is skipped before any download or backup.
release 1.2.0
deployment 1.2.3
auto
grep -qx 'skip remote=1.2.0 is not newer than local=1.2.3' "$TEMP/auto.log"
nothing_fetched 1.2.3
# The program here is older than what runs (upgraded from the client): the running version counts.
release 1.4.0
deployment 1.2.3
MOCK_RUNNING=1.4.7 auto
grep -qx 'skip remote=1.4.0 is not newer than local=1.4.7' "$TEMP/auto.log"
nothing_fetched 1.2.3
release 1.4.7
deployment 1.2.3
MOCK_RUNNING=1.4.7 auto
grep -qx 'already current version=1.4.7' "$TEMP/auto.log"
nothing_fetched 1.2.3
# Newer: backed up, unpacked and the container replaced.
release 1.5.0
deployment 1.2.3
MOCK_RUNNING=1.4.7 auto
grep -q '^upgrade-success from=1.4.7 to=1.5.0 ' "$TEMP/auto.log"
grep -q '"version": "1.5.0"' "$DEPLOYED/apps/desktop/package.json"
test "$(image)" = ghcr.io/rubyangxg/cc-desk-tunnel:1.5.0
ls "$TEMP/auto/backups/"*-1.5.0.tar.gz "$TEMP/auto/backups/"*-docker.env > /dev/null
grep -qE '^compose .* stop$' "$MOCK_LOG"
# A tampered archive goes no further than its checksum.
echo tampered >> "$MOCK_RELEASE/cc-desk-tunnel-server-1.5.0.tar.gz"
deployment 1.2.3
if auto; then echo 'The automatic upgrade took a tampered archive.' >&2; exit 1; fi
nothing_fetched 1.2.3
# The repository is configurable and defaults to rubyangxg/cc-desk-tunnel.
release 1.5.0
deployment 1.2.3
if CC_DESK_TUNNEL_REPO=someone/fork auto; then echo 'The automatic upgrade ignored CC_DESK_TUNNEL_REPO.' >&2; exit 1; fi
nothing_fetched 1.2.3
CC_DESK_TUNNEL_REPO=someone/fork MOCK_REPO=someone/fork auto
grep -q '^upgrade-success from=1.2.3 to=1.5.0 ' "$TEMP/auto.log"

# manage.sh auto-upgrade: off until enabled, and disable takes it away again.
export CC_DESK_TUNNEL_SYSTEMD_DIR="$TEMP/units" CC_DESK_TUNNEL_SBIN="$TEMP/sbin"
deployment 1.2.3
manage auto-upgrade status | grep -q '未安装（默认关闭）'
if grep -q systemctl "$MOCK_LOG"; then echo 'systemd was touched.' >&2; exit 1; fi
CC_DESK_TUNNEL_REPO=someone/fork manage auto-upgrade enable > /dev/null
test -x "$TEMP/sbin/cc-desk-tunnel-auto-upgrade"
test -f "$TEMP/units/cc-desk-tunnel-auto-upgrade.service" -a -f "$TEMP/units/cc-desk-tunnel-auto-upgrade.timer"
dropin="$TEMP/units/cc-desk-tunnel-auto-upgrade.service.d/deployment.conf"
grep -qx "Environment=\"CC_DESK_TUNNEL_DIR=$DEPLOYED\"" "$dropin"
grep -qx 'Environment="CC_DESK_TUNNEL_REPO=someone/fork"' "$dropin"
grep -qx "Environment=\"PROXY_DEPLOY_CONFIG=$PROXY_DEPLOY_CONFIG\"" "$dropin"
grep -qx 'systemctl enable --now cc-desk-tunnel-auto-upgrade.timer' "$MOCK_LOG"
grep -q 'Description=.*SHA256SUMS' "$TEMP/units/cc-desk-tunnel-auto-upgrade.service"
manage auto-upgrade status | grep -q 'enabled / active（来源 someone/fork）'
if manage auto-upgrade sometimes > /dev/null 2>&1; then echo 'auto-upgrade took an unknown action.' >&2; exit 1; fi
manage auto-upgrade disable > /dev/null
grep -qx 'systemctl disable --now cc-desk-tunnel-auto-upgrade.timer' "$MOCK_LOG"
test -z "$(ls -A "$TEMP/units")" -a -z "$(ls -A "$TEMP/sbin")"
manage auto-upgrade status | grep -q '未安装'
# The questions of a first install, on a terminal (script(1) gives it one), in each language: every answer is
# checked as it is given and asked for again; the answers make the configuration.
for language in zh en; do
  export PROXY_DEPLOY_CONFIG="$TEMP/setup-$language.env"
  printf '%s\n' 'bad!host' setup.example.com 4 1 80 '' relative "$TEMP/setup-$language" short '' \
    | CC_DESK_TUNNEL_LANG=$language script -qec "bash '$DEPLOYED/deploy/manage.sh' setup" /dev/null > "$TEMP/setup.log"
  if [[ "$language" = zh ]]; then
    for said in '“bad!host”不是 IPv4 地址或域名' '请输入 1、2 或 3。' '端口应在 1024 到 65535 之间。' '请填写一个专用的绝对路径' \
      '凭据需要 24 到 512 位' 'CC Desk Tunnel 部署汇总'; do grep -qF "$said" "$TEMP/setup.log"; done
  else
    for said in '“bad!host” is not an IPv4 address' 'Enter 1, 2 or 3.' 'The port must be between 1024 and 65535.' \
      'Enter a dedicated absolute path' 'The token needs 24 to 512 characters' 'CC Desk Tunnel deployment summary'; do
      grep -qF "$said" "$TEMP/setup.log"
    done
    ! chinese "$TEMP/setup.log"
  fi
  grep -qx "CONNECTION_URL='wss://setup.example.com:8787/ws'" "$PROXY_DEPLOY_CONFIG"
  grep -qx "MODE='fingerprint'" "$PROXY_DEPLOY_CONFIG"
  grep -qx "DATA_DIR='$TEMP/setup-$language'" "$PROXY_DEPLOY_CONFIG"
  grep -qx "SCRIPT_LANG='$language'" "$PROXY_DEPLOY_CONFIG"
done
echo 'PASS: image choice, failures, release upgrade, backup and restore, language, installer, management command, setup questions.'
