#!/usr/bin/env bash
# Deploys main's newest commit once CI has published its images. side-income-deploy.timer runs it as root every
# 5 minutes. CI publishes images only for a main commit whose gate passed, so an image that exists is the go-ahead:
# the VM asks nobody for a CI result and CI holds no way into the VM.
# Each main commit is tried once (STATE_DIR/attempted), whether it succeeded or not: a failed one is not retried
# every 5 minutes, and a rollback by hand (deploy.sh <older sha>) stays until main moves.
# Try the same commit again: rm STATE_DIR/attempted. Stop deploying: systemctl stop side-income-deploy.timer.
# Whatever keeps a commit from being deployed is told once: a failure, an interruption or a refusal at once, and
# any other reason (no image, a failing pull) when the commit has waited WAIT_LIMIT.
#   auto-deploy.sh              one check, and a deploy when there is something to deploy
#   auto-deploy.sh check-stale  tells when no check has ended normally for STALE_AFTER (the daily unit runs it, so
#                               a stopped or broken timer does not go unnoticed)
set -euo pipefail

DOCKER=${DOCKER:-docker}
GIT=${GIT:-git}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
TIMEOUT=${TIMEOUT:-timeout}
ENV_FILE=${ENV_FILE:-/etc/side-income/compose.env}
REPO=${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
DEPLOY=${DEPLOY:-$REPO/deploy/deploy.sh}
REGISTRY=${REGISTRY:-ghcr.io/will413028/side-income-web}
STATE_DIR=${STATE_DIR:-/var/lib/side-income-deploy}
UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
NOTIFY_COMMAND=${NOTIFY_COMMAND:-} # takes the message as its one argument, exits non-zero when it is not delivered; empty: the journal only
STALE_AFTER=${STALE_AFTER:-7200}
WAIT_LIMIT=${WAIT_LIMIT:-7200} # CI takes 8 to 20 minutes, and the daily run can hold a deploy back for over an hour
NOW=${NOW:-$(date +%s)}
CLOCK=${CLOCK:-$(TZ=Asia/Taipei date +%H%M)}

log() { printf 'auto-deploy: %s\n' "$*" >&2; }
read_state() { cat "$STATE_DIR/$1" 2>/dev/null || true; }
write_state() { printf '%s\n' "$2" >"$STATE_DIR/$1.tmp" && mv "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"; }
app_image() { sed -n 's/^APP_IMAGE=//p' "$ENV_FILE" | tail -n 1; }
# One file per message, kept until it is delivered; every run sends what is left.
notify() {
  log "$*"
  [[ -n $NOTIFY_COMMAND ]] || return 0
  local file
  if file=$(mktemp "$STATE_DIR/unsent.XXXXXX") && printf 'side-income: %s\n' "$*" >"$file"; then return 0; fi
  # A full disk is a reason to tell, not to stay silent.
  "$TIMEOUT" 30 "$NOTIFY_COMMAND" "side-income: $*" </dev/null || log "not delivered"
}
send() {
  local file
  [[ -n $NOTIFY_COMMAND ]] || return 0
  for file in "$STATE_DIR"/unsent.*; do
    [[ -e $file ]] || continue
    if "$TIMEOUT" 30 "$NOTIFY_COMMAND" "$(cat "$file")" </dev/null; then rm -f "$file"; else log "not delivered, kept for the next run"; return 0; fi
  done
}
# This commit is settled: say why and never try it again.
settle() { notify "$*"; write_state attempted "$target"; rm -f "$STATE_DIR/waiting"; }
# Not deployed yet; tells once when that has lasted too long, whatever the reason.
wait_more() {
  local sha since told
  log "waiting: $*"
  read -r sha since told <<<"$(read_state waiting)" || true
  if [[ ${sha:-} != "$target" ]]; then write_state waiting "$target $NOW no"
  elif [[ $told == no ]] && ((NOW - since > WAIT_LIMIT)); then
    write_state waiting "$target $since yes"
    notify "main 的 ${short} 等了超過 $((WAIT_LIMIT / 60)) 分鐘還沒部署：$*"
  fi
  exit 0
}

mkdir -p "$STATE_DIR"

if [[ ${1:-} == check-stale ]]; then
  last=$(read_state checked)
  if ((NOW - ${last:-0} > STALE_AFTER)); then
    notify "自動部署已超過 $((STALE_AFTER / 3600)) 小時沒有正常檢查新版，請看 systemctl status side-income-deploy.timer"
  fi
  send
  exit 0
fi

# A run that ends in an error is not a check, so check-stale tells when every run does.
# shellcheck disable=SC2154
trap 'status=$?; if ((status == 0)); then write_state checked "$NOW"; fi; send' EXIT
# Without this a run killed by the unit's timeout reaches the EXIT trap with status 0.
trap 'exit 143' TERM INT HUP

cd "$REPO"
image=$(app_image)
deployed=$("$GIT" rev-parse --verify "${image##*:}^{commit}")

# The last deploy was cut off (a reboot, the unit's timeout), so nobody knows whether APP_IMAGE works: it must not
# become the next deploy's rollback target. Automatic deploys stop until a person removes the file.
interrupted=$(read_state deploying)
if [[ -n $interrupted ]]; then
  target=$interrupted
  [[ $(read_state attempted) == "$target" ]] || settle "部署 ${target:0:7} 中途被中斷，自動部署已停住，APP_IMAGE 是 ${image}。確認網站正常（或手動執行 deploy.sh）後，刪除 $STATE_DIR/deploying 恢復"
  exit 0
fi

"$GIT" fetch --quiet origin
target=$("$GIT" rev-parse --verify "refs/remotes/origin/main^{commit}")
short=${target:0:7}
[[ $(read_state attempted) != "$target" ]] || exit 0
if [[ $deployed == "$target" ]]; then write_state attempted "$target"; exit 0; fi
if ! "$GIT" merge-base --is-ancestor "$deployed" "$target"; then
  settle "沒有部署 ${short}：它不包含正在跑的 ${image}，部署會退回舊程式"
  exit 0
fi
# A removal is safe only when the running image no longer uses what it removes. One deploy can now carry several
# merges, so nothing here can tell; a person does (docs/operations.md, Migration 規則).
migrations=$("$GIT" diff "$deployed" "$target" -- web/drizzle-pg)
if [[ $'\n'$migrations =~ $'\n'\+--[[:space:]]*contract: ]]; then
  settle "沒有自動部署 ${short}：它有刪除欄位或表的 migration。確認 ${image} 已不使用後，手動執行 deploy.sh"
  exit 0
fi

# Never beside the daily run (09:00, resumed 11:00) or the pages the Mac posts at 09:15: a deploy moves the
# checkout and the schema under them. A deploy that is still running at 09:00 holds the daily unit back (its flock).
clock=$((10#$CLOCK))
if ((clock >= 845 && clock < 930)) || ((clock >= 1045 && clock < 1105)); then wait_more "接近排程時間"; fi
case $("$SYSTEMCTL" show -p ActiveState --value side-income-daily.service) in
  inactive | failed) ;;
  *) wait_more "每日執行還在跑" ;;
esac

# The app image is published last, so when it exists all three do.
"$DOCKER" manifest inspect "$REGISTRY:$target" >/dev/null 2>&1 || wait_more "讀不到映像（CI 失敗、還沒跑完，或 GHCR 套件不是公開的）"

log "deploying $target over $image"
write_state deploying "$target"
status=0
"$DEPLOY" "$target" || status=$?
rm -f "$STATE_DIR/deploying"
if ((status == 75)); then wait_more "deploy.sh 無法開始（拉映像失敗或另一個部署在跑）"; fi
if ((status != 0)); then
  settle "部署 ${short} 失敗，APP_IMAGE 是 $(app_image)。看 journalctl -u side-income-deploy，並確認網站正常"
  exit 1
fi
write_state attempted "$target"
rm -f "$STATE_DIR/waiting"

# Unit files are installed by hand (docs/operations.md), so a change to one would otherwise be missed.
for unit in deploy/systemd/*; do
  cmp -s "$unit" "$UNIT_DIR/${unit##*/}" || notify "已部署 ${short}，但 ${unit##*/} 和主機上裝的不同，需要重新安裝"
done

# Only this project's images, and never the running deploy's or the one before it (the rollback target).
current=$(app_image)
"$DOCKER" image ls side-income-web --format '{{.Repository}}:{{.Tag}}' | while read -r old; do
  base=${old%-browser}; base=${base%-stealth}
  [[ $base == "$current" || $base == "$image" ]] || "$DOCKER" rmi "$old" >/dev/null </dev/null || log "kept $old"
done
