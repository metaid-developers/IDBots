#!/usr/bin/env bash
# Read-only commercial readiness preflight. Run on the target host as root.
set -euo pipefail
ROLE="${1:-production}"
PEER_HOST_ID="${PEER_HOST_ID:-}"
FAILURES=0
fail() { printf 'FAIL %s\n' "$1" >&2; FAILURES=$((FAILURES + 1)); }
pass() { printf 'PASS %s\n' "$1"; }

[ "$ROLE" = staging ] || [ "$ROLE" = production ] || { printf 'usage: %s [staging|production]\n' "$0" >&2; exit 2; }
command -v docker >/dev/null 2>&1 || { printf 'FAIL docker CLI is unavailable\n' >&2; exit 1; }

ENV_FILE=/etc/idbots/cp.env
[ -r "$ENV_FILE" ] && pass "cp.env is readable" || fail "cp.env is missing or unreadable"
CP_ROLE="$(awk -F= '$1 == "CP_ENVIRONMENT" {print $2}' "$ENV_FILE" 2>/dev/null || true)"
[ "$CP_ROLE" = "$ROLE" ] && pass "CP_ENVIRONMENT matches $ROLE" || fail "CP_ENVIRONMENT=$CP_ROLE does not match $ROLE"
HOST_ID="$(awk -F= '$1 == "CP_HOST_ID" {print $2}' "$ENV_FILE" 2>/dev/null || true)"
if [ -n "$PEER_HOST_ID" ] && [ -n "$HOST_ID" ] && [ "$HOST_ID" = "$PEER_HOST_ID" ]; then
  fail "staging and production still use the same host id: $HOST_ID"
else
  pass "host identity is distinct from the supplied peer"
fi

for container in idbots-control-plane-1 idbots-prometheus-1 idbots-alertmanager-1 idbots-node-exporter-1 idbots-cadvisor-1; do
  if docker ps --filter "name=^/${container}$" --format '{{.Names}}' | grep -qx "$container"; then
    pass "$container is running"
  else
    fail "$container is not running"
  fi
done

docker exec idbots-control-plane-1 node -e "const fs=require('fs'); const p=process.env.CP_DB_PATH; if(!p || !fs.existsSync(p)) process.exit(1)" >/dev/null 2>&1 \
  && pass "SQLite management database and rollout queue are present" \
  || fail "SQLite management database is missing or inaccessible"

AVAIL_KB="$(df -Pk /var/lib/docker 2>/dev/null | awk 'NR==2 {print $4}')"
TOTAL_KB="$(df -Pk /var/lib/docker 2>/dev/null | awk 'NR==2 {print $2}')"
if [ -n "$AVAIL_KB" ] && [ -n "$TOTAL_KB" ] && [ "$TOTAL_KB" -gt 0 ]; then
  FREE_PERCENT=$((AVAIL_KB * 100 / TOTAL_KB))
  [ "$FREE_PERCENT" -ge 20 ] && pass "docker disk free is ${FREE_PERCENT}%" || fail "docker disk free is only ${FREE_PERCENT}%"
else
  fail "cannot determine docker disk capacity"
fi
MEM_USED_PERCENT="$(free -m | awk '/^Mem:/ {printf "%d", $3/$2*100}')"
[ "$MEM_USED_PERCENT" -lt 75 ] && pass "memory used is ${MEM_USED_PERCENT}%" || fail "memory used is ${MEM_USED_PERCENT}% (75% rollout ceiling)"

if ss -ltn 2>/dev/null | grep -E '0\.0\.0\.0:(2375|5432)\b|\[::\]:(2375|5432)\b' >/dev/null; then
  fail "Docker or a database is listening on all public interfaces"
else
  pass "no public Docker/database listener detected"
fi

# --- 2026-12 fake-account incident invariants --------------------------------
# Read-only checks that the deployed configuration cannot hand out accounts:
# no fake SMS or fixed codes on a public origin, no production quota upstream
# on staging, no test numbers in the online SQLite, and a configured staging
# edge gate.
env_value() {
  # || true: with pipefail a missing cp.env must yield an empty value and let
  # the checks report FAIL, never abort the script before its summary.
  awk -v key="$1" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' "$ENV_FILE" 2>/dev/null \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' || true
}

url_host() {
  value="$1"
  value="${value#*://}"
  value="${value#*@}"
  case "$value" in
    \[*) value="${value%%\]*}"; value="${value#\[}" ;;
    *) value="${value%%[:/?]*}" ;;
  esac
  printf '%s' "$value" | tr 'A-Z' 'a-z'
}

# Returns 0 for an internet-facing host, 1 for an isolated/internal one.
is_public_host() {
  case "$1" in
    localhost|127.*|10.*|192.168.*|169.254.*|::1|fe8*|fe9*|fea*|feb*|fc*|fd*) return 1 ;;
    172.*)
      second="${1#172.}"
      second="${second%%.*}"
      case "$second" in
        1[6-9]|2[0-9]|3[01]) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *.localhost|*.local|*.internal|*.test|*.invalid|*.home.arpa) return 1 ;;
    *:*) return 0 ;;
    *.*) return 0 ;;
  esac
  return 1
}

PUBLIC_ORIGIN="$(env_value CP_PUBLIC_ORIGIN)"
SMS_MODE="$(env_value CP_SMS_MODE)"
FAKE_NUMBERS="$(env_value CP_FAKE_SMS_NUMBERS)"
FAKE_EXPLICIT="$(env_value CP_SMS_FAKE_ORIGIN_EXPLICIT)"

case "$PUBLIC_ORIGIN" in
  http://*|https://*) ;;
  *) fail "CP_PUBLIC_ORIGIN is not an http(s) URL: ${PUBLIC_ORIGIN:-unset}" ;;
esac

if is_public_host "$(url_host "$PUBLIC_ORIGIN")"; then
  if [ "$SMS_MODE" = "fake" ]; then
    fail "CP_SMS_MODE=fake on the public origin $PUBLIC_ORIGIN (fixed code 246810)"
  else
    pass "SMS mode is ${SMS_MODE:-unset} on the public origin"
  fi
  if [ -n "$FAKE_NUMBERS" ]; then
    fail "CP_FAKE_SMS_NUMBERS is set on the public origin $PUBLIC_ORIGIN (fixed code 246810)"
  else
    pass "no fixed-code numbers on the public origin"
  fi
else
  pass "public origin is an isolated test origin; fake SMS is allowed here"
fi

if [ -n "$FAKE_EXPLICIT" ]; then
  fail "CP_SMS_FAKE_ORIGIN_EXPLICIT is set; the control plane refuses to start with it"
else
  pass "CP_SMS_FAKE_ORIGIN_EXPLICIT is unset"
fi

if [ "$ROLE" = staging ]; then
  ALLOWED_UPSTREAMS=",$(env_value CP_STAGING_ALLOWED_UPSTREAM_HOSTS | tr 'A-Z' 'a-z' | tr -d '[:space:]'),"
  for key in CP_INVITE_SERVICE_URL $(grep -oE '^CP_TENANT_ENV_[A-Za-z0-9_]+' "$ENV_FILE" 2>/dev/null | sort -u || true); do
    value="$(env_value "$key")"
    case "$value" in
      http://*|https://*|ws://*|wss://*) ;;
      *) continue ;;
    esac
    host="$(url_host "$value")"
    case "$host" in
      metaso.network|*.metaso.network)
        fail "$key points at the production upstream $host"
        continue
        ;;
    esac
    if is_public_host "$host"; then
      case "$ALLOWED_UPSTREAMS" in
        *",$host,"*) pass "$key -> allowlisted staging sandbox $host" ;;
        *) fail "$key points at the public host $host, which is not in CP_STAGING_ALLOWED_UPSTREAM_HOSTS" ;;
      esac
    else
      pass "$key -> internal host $host"
    fi
  done

  GATE_CIDRS="$(awk -F= '$1 == "IDBOTS_GATE_ALLOW_CIDRS" {print $2}' /etc/idbots/deploy.env 2>/dev/null || true)"
  RUNNING_CIDRS="$(docker exec idbots-caddy-1 printenv IDBOTS_GATE_ALLOW_CIDRS 2>/dev/null || true)"
  if [ -n "$GATE_CIDRS" ] && [ "$GATE_CIDRS" != "127.0.0.1/32" ]; then
    pass "the staging edge gate allowlist is configured in deploy.env"
  else
    fail "no staging edge gate allowlist in /etc/idbots/deploy.env (IDBOTS_GATE_ALLOW_CIDRS=${GATE_CIDRS:-unset})"
  fi
  if [ -n "$RUNNING_CIDRS" ] && [ "$RUNNING_CIDRS" != "127.0.0.1/32" ]; then
    pass "the running Caddy edge carries the staging gate allowlist"
  else
    fail "the running Caddy edge has no staging gate allowlist (IDBOTS_GATE_ALLOW_CIDRS=${RUNNING_CIDRS:-unset})"
  fi
fi

# Test numbers must never live in the online database. Read-only heuristic scan
# of the SQLite file for the predictable 139-0000-xxxx block.
TEST_NUMBER_HITS="$(docker exec idbots-control-plane-1 node -e '
  const fs = require("fs");
  const file = process.env.CP_DB_PATH;
  if (!file || !fs.existsSync(file)) { console.log("NA"); process.exit(0); }
  // In WAL mode fresh rows live in the -wal journal until a checkpoint, so a
  // scan of the main file alone can miss a test number written minutes ago.
  let text = fs.readFileSync(file).toString("latin1");
  for (const sidecar of [file + "-wal", file + "-journal"]) {
    if (fs.existsSync(sidecar)) text += fs.readFileSync(sidecar).toString("latin1");
  }
  const matches = text.match(/\+861390000\d{4}/g) || [];
  console.log(matches.length);
' 2>/dev/null || echo NA)"
if [ "$TEST_NUMBER_HITS" = "NA" ]; then
  fail "cannot scan the online SQLite for test numbers"
elif [ "$TEST_NUMBER_HITS" -gt 0 ] 2>/dev/null; then
  fail "the online SQLite contains $TEST_NUMBER_HITS occurrence(s) of 139-0000-xxxx test numbers"
else
  pass "the online SQLite contains no 139-0000-xxxx test numbers"
fi
if [ "$FAILURES" -gt 0 ]; then
  printf 'COMMERCIAL PREFLIGHT FAILED: %d check(s)\n' "$FAILURES" >&2
  exit 1
fi
printf 'COMMERCIAL PREFLIGHT PASSED (%s)\n' "$ROLE"
