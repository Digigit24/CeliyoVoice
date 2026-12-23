#!/usr/bin/env bash
# Updates CeliyoVoice on its server to origin/main, and connects it to DigiCRM.
#
#   sudo bash update.sh            update CeliyoVoice. Restarts only CeliyoVoice.
#   sudo bash update.sh connect    then give DigiCRM the address and secret. Restarts DigiCRM.
#   sudo bash update.sh rollback   put the previous CeliyoVoice back.
#
# The new version is built in a separate folder while the old one keeps running. The database is backed up first,
# and database changes only add things, so the old version still works after a rollback. No secret is printed.
set -Eeuo pipefail

APP=${APP:-/home/nodeapps/apps/voice_orchestrator/CeliyoVoice}
APP_USER=${APP_USER:-nodeapps}
PUBLIC_URL=${PUBLIC_URL:-https://voiceb.celiyo.com}
CRM_URL=${CRM_URL:-https://crm.celiyo.com}
CRM_ENV=${CRM_ENV:-/srv/apps/digicrm/app/digicrm/.env}
CRM_SERVICE=${CRM_SERVICE:-digicrm.service}
MODE=${1:-update}

say() { printf '\n== %s\n' "$*"; }
stop() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

# Sets NAME=value in an env file, keeping its owner and permissions. The value comes from stdin, not the command line.
set_env() {
  local file=$1 name=$2 value tmp
  read -r value
  tmp=$(mktemp)
  grep -vE "^[[:space:]]*(export[[:space:]]+)?$name[[:space:]]*=" "$file" > "$tmp" || true
  [ -z "$(tail -c1 "$tmp")" ] || echo >> "$tmp"
  printf '%s=%s\n' "$name" "$value" >> "$tmp"
  cat "$tmp" > "$file"
  rm -f "$tmp"
}
get_env() { { grep -E "^$2=" "$1" || true; } | tail -n1 | cut -d= -f2-; }

# ── The part for DigiCRM ─────────────────────────────────────────────────────
if [ "$MODE" = connect ]; then
  [ "$(id -u)" = 0 ] || stop "Run this with sudo."
  [ -f "$CRM_ENV" ] || stop "DigiCRM settings not found at $CRM_ENV."
  secret=$(get_env "$APP/voice-orchestrator/server/.env" DIGICRM_SERVICE_SECRET)
  [ ${#secret} -ge 32 ] || stop "Run the update first. It creates the secret."
  backup="$HOME/digicrm-env-before-ai-calling-$(date +%Y%m%d-%H%M%S)"
  (umask 077 && cat "$CRM_ENV" > "$backup")
  set_env "$CRM_ENV" CELIYO_VOICE_URL <<< "$PUBLIC_URL"
  set_env "$CRM_ENV" CELIYO_VOICE_SECRET <<< "$secret"
  say "Restarting DigiCRM"
  systemctl restart "$CRM_SERVICE" || true
  sleep 5
  if ! systemctl is-active --quiet "$CRM_SERVICE"; then
    cat "$backup" > "$CRM_ENV"
    systemctl restart "$CRM_SERVICE" || true
    stop "DigiCRM did not start with the new settings, so the old settings are back."
  fi
  say "DONE. Open DigiCRM, Calls, AI calls, Setup."
  exit 0
fi

# ── CeliyoVoice: runs as the user that owns its PM2 ──────────────────────────
if [ "$(id -un)" != "$APP_USER" ]; then
  [ "$(id -u)" = 0 ] || stop "Run this with sudo."
  daemon=$(pgrep -u "$APP_USER" -f 'PM2 v.*God Daemon' | head -n1) || stop "PM2 is not running for $APP_USER."
  node_dir=$(dirname "$(readlink -f "/proc/$daemon/exe")")
  daemon_path=$(tr '\0' '\n' < "/proc/$daemon/environ" | sed -n 's/^PATH=//p' | head -n1)
  pm2_home=$(tr '\0' '\n' < "/proc/$daemon/environ" | sed -n 's/^PM2_HOME=//p' | head -n1)
  user_home=$(getent passwd "$APP_USER" | cut -d: -f6)
  copy=$(mktemp /tmp/celiyovoice-update.XXXXXX)
  cat "$0" > "$copy"
  chmod 644 "$copy"
  status=0
  (cd / && runuser -u "$APP_USER" -- env -i HOME="$user_home" USER="$APP_USER" LANG=C.UTF-8 \
    PATH="$node_dir:$daemon_path:/usr/local/bin:/usr/bin:/bin" PM2_HOME="${pm2_home:-$user_home/.pm2}" \
    APP="$APP" APP_USER="$APP_USER" PUBLIC_URL="$PUBLIC_URL" CRM_URL="$CRM_URL" \
    bash "$copy" "$MODE") || status=$?
  rm -f "$copy"
  exit $status
fi

umask 077
SERVER=voice-orchestrator/server
NEXT=$APP.next
PREVIOUS=$APP.previous
FAILED=$APP.failed
BACKUPS=$HOME/celiyovoice-backups
STAMP=$(date +%Y%m%d-%H%M%S)

for tool in git node npm pm2 curl flock openssl; do command -v "$tool" > /dev/null || stop "$tool was not found."; done
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 20 || (a === 20 && b >= 6) ? 0 : 1)' \
  || stop "Node $(node -v) is too old. CeliyoVoice needs 20.6 or newer."
mkdir -p "$BACKUPS"
exec 9> "$BACKUPS/lock"
flock -n 9 || stop "Another update is running."

# The one PM2 app that runs from this folder: id, whether it reads .env by itself.
pm2 jlist 2> /dev/null > "$BACKUPS/pm2-$STAMP.json"
read -r PM2_ID READS_ENV <<< "$(node -e '
  const text = require("fs").readFileSync(process.argv[1], "utf8");
  const apps = JSON.parse(text.slice(text.search(/\[(\{|\])/)))
    .filter((app) => app.pm2_env.pm_exec_path.startsWith(process.argv[2] + "/") || app.pm2_env.pm_cwd.startsWith(process.argv[2] + "/"));
  if (apps.length === 1) console.log(apps[0].pm_id, /--env-file/.test(String(apps[0].pm2_env.node_args)) ? "yes" : "no");
' "$BACKUPS/pm2-$STAMP.json" "$APP")"
[ -n "${PM2_ID:-}" ] || stop "Did not find exactly one PM2 app running from $APP."

# Restarts the app with the settings in .env, also where PM2 keeps its own copy of them.
restart() {
  (cd "$APP/$SERVER" && node --env-file=.env -e '
    const { status } = require("child_process").spawnSync("pm2", ["restart", process.argv[1], "--update-env"], { stdio: "ignore" });
    process.exit(status ?? 1);' "$PM2_ID")
}
port() { node --env-file="$APP/$SERVER/.env" -p 'process.env.PORT || 4000'; }
healthy() {
  local port; port=$(port)
  for _ in $(seq 1 20); do
    sleep 2
    curl -fsS -m 5 "http://127.0.0.1:$port/health" 2> /dev/null | grep -q healthy && return 0
  done
  return 1
}
put_back() {
  rm -rf "$FAILED"
  mv "$APP" "$FAILED"
  mv "$PREVIOUS" "$APP"
  restart || true
}

if [ "$MODE" = rollback ]; then
  [ -d "$PREVIOUS" ] || stop "There is no previous version to go back to."
  put_back
  healthy || stop "The previous version is back in place but does not answer. See: pm2 logs $PM2_ID"
  say "DONE. The previous version runs again."
  exit 0
fi
[ "$MODE" = update ] || stop "Unknown command: $MODE"

cd "$APP" || stop "$APP was not found."
[ -d .git ] || stop "$APP is not a git folder."
changed=$(git status --porcelain --untracked-files=no | grep -v 'package-lock.json$' || true)
[ -z "$changed" ] || stop "These files were changed on the server and would be lost. Send this list to Claude:
$changed"

say "1/6 Getting the new version (running now: $(git log -1 --format='%h, %cd' --date=short))"
[ -w "$(dirname "$APP")" ] || stop "$APP_USER cannot create a folder next to $APP."
GIT_TERMINAL_PROMPT=0 git fetch -q origin main || stop "This server could not download the new version from GitHub (message above). Nothing was changed."
rm -rf "$NEXT"
git clone -q --no-hardlinks --no-checkout "$APP" "$NEXT"
git -C "$NEXT" fetch -q "$APP" refs/remotes/origin/main
git -C "$NEXT" checkout -q -B main FETCH_HEAD
git -C "$NEXT" remote set-url origin "$(git remote get-url origin)"
# Settings and other files that are not in git (a built web client, for example).
git ls-files -z --others | { grep -zvE '(^|/)(node_modules|logs)/|^voice-orchestrator/server/dist/' || true; } \
  | tar --null -T - -cf - | tar -xf - -C "$NEXT"
echo "New version: $(git -C "$NEXT" log -1 --format='%h, %cd' --date=short)"

say "2/6 Building it in a separate folder"
cd "$NEXT"
npm ci --include=dev --no-audit --no-fund > "$BACKUPS/build-$STAMP.log" 2>&1 \
  && npm run db:generate --workspace="$SERVER" >> "$BACKUPS/build-$STAMP.log" 2>&1 \
  && npm run build >> "$BACKUPS/build-$STAMP.log" 2>&1 \
  || { tail -n 25 "$BACKUPS/build-$STAMP.log"; stop "The build failed. Nothing was changed."; }

say "3/6 Settings"
cd "$NEXT/$SERVER"
if [ ! -f .env ]; then
  # PM2 holds the settings itself: write the ones CeliyoVoice knows to a file, so both agree from now on.
  node -e '
    const fs = require("fs");
    const text = fs.readFileSync(process.argv[1], "utf8");
    const app = JSON.parse(text.slice(text.search(/\[(\{|\])/))).find((a) => String(a.pm_id) === process.argv[2]);
    const names = [...fs.readFileSync("src/core/env.ts", "utf8").matchAll(/^  ([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]);
    fs.writeFileSync(".env", names.filter((n) => app.pm2_env[n] !== undefined).map((n) => `${n}=${JSON.stringify(String(app.pm2_env[n]))}\n`).join(""));
  ' "$BACKUPS/pm2-$STAMP.json" "$PM2_ID"
fi
cp -p .env "$BACKUPS/env-$STAMP"
if [ -z "$(get_env .env DIGICRM_SERVICE_SECRET)" ]; then
  # After a rollback, keep the secret DigiCRM may already have.
  secret=$(get_env "$FAILED/$SERVER/.env" DIGICRM_SERVICE_SECRET 2> /dev/null || true)
  set_env .env DIGICRM_SERVICE_SECRET <<< "${secret:-$(openssl rand -hex 32)}"
fi
set_env .env PUBLIC_BASE_URL <<< "$PUBLIC_URL"
set_env .env DIGICRM_WEBHOOK_URL <<< "$CRM_URL/api/ai-calling/webhook/"
node --env-file=.env -e 'require("./dist/core/env")' > "$BACKUPS/settings-$STAMP.log" 2>&1 \
  || { grep -oE '[A-Z][A-Z0-9_]{4,}' "$BACKUPS/settings-$STAMP.log" | sort -u | head; stop "A setting is missing or wrong (names above). Nothing was changed."; }
echo "Address, DigiCRM address and shared secret are set."

say "4/6 Backing up the database"
# libpq reads the connection from the environment, so the password never shows in the process list.
eval "$(node --env-file=.env -e '
  const url = new URL(process.env.DATABASE_URL);
  const set = (name, value) => value && console.log(`export ${name}=\x27${value.replace(/\x27/g, `\x27\\\x27\x27`)}\x27`);
  set("PGHOST", url.searchParams.get("host") || url.hostname.replace(/^\[|\]$/g, ""));
  set("PGPORT", url.port); set("PGUSER", decodeURIComponent(url.username)); set("PGPASSWORD", decodeURIComponent(url.password));
  set("PGDATABASE", decodeURIComponent(url.pathname.slice(1))); set("PGSSLMODE", url.searchParams.get("sslmode"));
  set("DB_SCHEMA", url.searchParams.get("schema") || "public");
')"
command -v pg_dump > /dev/null && command -v psql > /dev/null || stop "pg_dump and psql are needed for the backup. Nothing was changed."
pg_dump -Fc -n "\"$DB_SCHEMA\"" -f "$BACKUPS/database-$STAMP.dump" || stop "The backup failed. Nothing was changed."
echo "Saved $(du -h "$BACKUPS/database-$STAMP.dump" | cut -f1) to $BACKUPS/database-$STAMP.dump"

say "5/6 Updating the database"
prisma() { npx --no-install prisma "$@" --schema=src/db/prisma/schema.prisma; }
query() { psql -XAtq -v ON_ERROR_STOP=1 -v schema="$DB_SCHEMA" <<< "$1"; }
has_table() { [ -n "$(query "SELECT 1 FROM information_schema.tables WHERE table_schema = :'schema' AND table_name = '$1'")" ]; }
has_table calls && has_table agent_toolkits || stop "This database is older than expected. Nothing was changed. Tell Claude."
applied=
if has_table _prisma_migrations; then
  [ -z "$(query "SELECT migration_name FROM :\"schema\"._prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL")" ] \
    || stop "An earlier database update did not finish. Nothing was changed. Tell Claude."
  applied=$(query "SELECT migration_name FROM :\"schema\"._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL")
fi
# A database made with "prisma db push" has the tables but not the record of them. Record what is really there.
for folder in src/db/prisma/migrations/*/; do
  name=$(basename "$folder")
  grep -qx "$name" <<< "$applied" && continue
  case $name in
    202603*) present=yes ;;
    20260529000000_*) has_table mcp_sessions && present=yes || present=no ;;
    20261222000000_*) has_table call_campaigns && present=yes || present=no ;;
    20261222120000_*)
      [ -n "$(query "SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = :'schema' AND t.typname = 'VoiceProvider' AND e.enumlabel = 'SARVAM'")" ] && present=yes || present=no ;;
    *) present=no ;;
  esac
  [ "$present" = no ] || node --env-file=.env ../../node_modules/prisma/build/index.js migrate resolve --applied "$name" \
    --schema=src/db/prisma/schema.prisma > "$BACKUPS/migrate-$STAMP.log" 2>&1 \
    || { tail -n 15 "$BACKUPS/migrate-$STAMP.log"; stop "The database update failed. The old version still runs."; }
done
prisma migrate deploy > "$BACKUPS/migrate-$STAMP.log" 2>&1 \
  || { tail -n 15 "$BACKUPS/migrate-$STAMP.log"; stop "The database update failed. The old version still runs."; }
missing=$(node --env-file=.env -e '
  const { spawnSync } = require("child_process");
  const run = spawnSync("npx", ["--no-install", "prisma", "migrate", "diff", "--from-url", process.env.DATABASE_URL,
    "--to-schema-datamodel", "src/db/prisma/schema.prisma", "--script"], { encoding: "utf8" });
  if (run.status !== 0) { console.log("could not compare the database"); process.exit(0); }
  console.log((run.stdout.match(/CREATE TABLE "[^"]+"|ADD COLUMN\s+"[^"]+"|CREATE TYPE "[^"]+"|ADD VALUE \x27[^\x27]+\x27/g) || []).join("\n"));
')
[ -z "$missing" ] || stop "The database still misses something, so the old version keeps running. Tell Claude:
$missing"
echo "The database is up to date."

say "6/6 Switching to the new version"
cd "$HOME"
rm -rf "$PREVIOUS"
mv "$APP" "$PREVIOUS"
mv "$NEXT" "$APP"
restart || true
check() {
  (cd "$APP/$SERVER" && URL=$1 node --env-file=.env -e '
    const token = require("jsonwebtoken").sign({ tenant_id: crypto.randomUUID(), user_id: crypto.randomUUID() },
      process.env.DIGICRM_SERVICE_SECRET, { issuer: "digicrm", audience: "celiyovoice", expiresIn: 60 });
    fetch(process.env.URL + "/service/v1/status", { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) })
      .then((r) => r.json()).then((b) => process.exit(b.success && b.data.providers.length === 2 ? 0 : 1), () => process.exit(1));')
}
if ! healthy || ! check "http://127.0.0.1:$(port)"; then
  pm2 logs "$PM2_ID" --lines 25 --nostream 2> /dev/null | tail -n 25 || true
  put_back
  healthy && stop "The new version did not start (log above), so the old one is running again."
  stop "The new version did not start, and the old one does not answer either. See: pm2 logs $PM2_ID"
fi
# PM2 keeps its own copy of the settings unless the app reads .env, so save it for the next server restart.
if [ "$READS_ENV" = no ]; then
  cp -p "$PM2_HOME/dump.pm2" "$BACKUPS/dump-$STAMP.pm2" 2> /dev/null || true
  pm2 save > /dev/null
fi
check "$PUBLIC_URL" && echo "$PUBLIC_URL answers with the new version." || echo "NOTE: it runs, but $PUBLIC_URL did not answer from here."
say "DONE. CeliyoVoice $(git -C "$APP" log -1 --format=%h) is running. Next: sudo bash update.sh connect"
