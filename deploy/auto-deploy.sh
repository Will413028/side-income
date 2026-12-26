#!/usr/bin/env bash
# Deploys main's newest commit once CI has published its images. side-income-deploy.timer runs it as root every
# 5 minutes. CI publishes images only for a main commit whose gate passed, so an image that exists is the go-ahead:
# the VM asks nobody for a CI result and CI holds no way into the VM.
# Each main commit is tried once (STATE_DIR/attempted), whether it succeeded or not: a failed one is not retried
# every 5 minutes, and a rollback by hand (deploy.sh <older sha>) stays until main moves.
# Try the same commit again: rm STATE_DIR/attempted. Stop deploying: systemctl stop side-income-deploy.timer.
#   auto-deploy.sh              one check, and a deploy when there is something to deploy
#   auto-deploy.sh check-stale  tells when no check has succeeded for STALE_AFTER (the daily unit runs it, so a
#                               stopped or broken timer does not go unnoticed)
set -euo pipefail

DOCKER=${DOCKER:-docker}
GIT=${GIT:-git}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
ENV_FILE=${ENV_FILE:-/etc/side-income/compose.env}
REPO=${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
DEPLOY=${DEPLOY:-$REPO/deploy/deploy.sh}
REGISTRY=${REGISTRY:-ghcr.io/will413028/side-income-web}
STATE_DIR=${STATE_DIR:-/var/lib/side-income-deploy}
UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
NOTIFY_COMMAND=${NOTIFY_COMMAND:-} # a program that takes the message as its one argument; empty: the journal only
STALE_AFTER=${STALE_AFTER:-7200}
WAIT_LIMIT=${WAIT_LIMIT:-3600} # CI takes 8 to 20 minutes
NOW=${NOW:-$(date +%s)}
CLOCK=${CLOCK:-$(TZ=Asia/Taipei date +%H%M)}

log() { printf 'auto-deploy: %s\n' "$*" >&2; }
notify() {
  log "$*"
  [[ -z $NOTIFY_COMMAND ]] || "$NOTIFY_COMMAND" "side-income: $*" || log "notification not delivered"
}
read_state() { cat "$STATE_DIR/$1" 2>/dev/null || true; }
write_state() { printf '%s\n' "$2" >"$STATE_DIR/$1.tmp" && mv "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"; }

mkdir -p "$STATE_DIR"

if [[ ${1:-} == check-stale ]]; then
  last=$(read_state checked)
  if ((NOW - ${last:-0} > STALE_AFTER)); then
    notify "自動部署已超過 $((STALE_AFTER / 3600)) 小時沒有成功檢查新版，請看 systemctl status side-income-deploy.timer"
  fi
  exit 0
fi

cd "$REPO"
"$GIT" fetch --quiet origin || { log "git fetch failed; next check tries again"; exit 0; }
target=$("$GIT" rev-parse --verify "refs/remotes/origin/main^{commit}")
write_state checked "$NOW"
[[ $(read_state attempted) != "$target" ]] || exit 0

image=$(sed -n 's/^APP_IMAGE=//p' "$ENV_FILE" | tail -n 1)
deployed=$("$GIT" rev-parse --verify "${image##*:}^{commit}")
short=${target:0:7}
if [[ $deployed == "$target" ]]; then write_state attempted "$target"; exit 0; fi
if ! "$GIT" merge-base --is-ancestor "$deployed" "$target"; then
  write_state attempted "$target"
  notify "沒有部署 ${short}：它不包含正在跑的 ${image}，部署會退回舊程式"
  exit 0
fi

# Never beside the daily run (09:00, resumed 11:00) or the pages the Mac posts at 09:15: a deploy moves the
# checkout and the schema under them. The windows leave a deploy time to finish before each start.
clock=$((10#$CLOCK))
if ((clock >= 845 && clock < 930)) || ((clock >= 1045 && clock < 1105)); then log "waiting: close to a scheduled run"; exit 0; fi
case $("$SYSTEMCTL" show -p ActiveState --value side-income-daily.service) in
  inactive | failed) ;;
  *) log "waiting: the daily run is active"; exit 0 ;;
esac

# The app image is published last, so when it exists all three do.
if ! "$DOCKER" manifest inspect "$REGISTRY:$target" >/dev/null 2>&1; then
  read -r sha since told <<<"$(read_state waiting)" || true
  if [[ ${sha:-} != "$target" ]]; then write_state waiting "$target $NOW no"
  elif [[ $told == no ]] && ((NOW - since > WAIT_LIMIT)); then
    write_state waiting "$target $since yes"
    notify "main 的 ${short} 超過 $((WAIT_LIMIT / 60)) 分鐘還沒有映像，CI 可能失敗了"
  fi
  exit 0
fi

log "deploying $target over $image"
status=0
"$DEPLOY" "$target" || status=$?
if ((status == 75)); then log "nothing was tried; next check tries again"; exit 0; fi
write_state attempted "$target"
if ((status != 0)); then
  now=$(sed -n 's/^APP_IMAGE=//p' "$ENV_FILE" | tail -n 1)
  notify "部署 ${short} 失敗，APP_IMAGE 是 ${now}。看 journalctl -u side-income-deploy，並確認網站正常"
  exit 1
fi

# Unit files are installed by hand (docs/operations.md), so a change to one would otherwise be missed.
for unit in deploy/systemd/*; do
  cmp -s "$unit" "$UNIT_DIR/${unit##*/}" || notify "已部署 ${short}，但 ${unit##*/} 和主機上裝的不同，需要重新安裝"
done

# Only this project's images, and never the running deploy's or the one before it (the rollback target).
current=$(sed -n 's/^APP_IMAGE=//p' "$ENV_FILE" | tail -n 1)
"$DOCKER" image ls side-income-web --format '{{.Repository}}:{{.Tag}}' | while read -r old; do
  base=${old%-browser}; base=${base%-stealth}
  [[ $base == "$current" || $base == "$image" ]] || "$DOCKER" rmi "$old" >/dev/null </dev/null || log "kept $old"
done
