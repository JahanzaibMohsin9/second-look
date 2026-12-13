#!/usr/bin/env bash
# Copies this folder to a VM and rebuilds it there. Usage: VM=... PROJECT=... ZONE=... SITE=... scripts/deploy.sh
set -euo pipefail
: "${VM:?}" "${PROJECT:?}" "${ZONE:?}" "${SITE:?}"
flags=(--project "$PROJECT" --zone "$ZONE" --tunnel-through-iap --quiet)
archive=".deploy.tgz"
# The built Flutter app goes along when it exists.
app=(flutter/pubspec.yaml)
for f in flutter/example/build/web flutter/example/build/app/outputs/flutter-apk/app-release.apk; do [ -e "$f" ] && app+=("$f"); done
# The archive holds the keys, so it is removed here and on the server whatever happens.
trap 'rm -f "$archive"' EXIT
(umask 077 && tar --mode=u=rwX,go=rX --exclude='skwasm*' --exclude='wimp*' --exclude='*.symbols' -czf "$archive" package.json package-lock.json tsconfig*.json scripts src demo server Dockerfile compose.yaml Caddyfile .dockerignore .env "${app[@]}")
gcloud compute scp "${flags[@]}" "$archive" "$VM:second-look.tgz"
gcloud compute ssh "$VM" "${flags[@]}" --command "set -eu; umask 077; trap 'rm -f ~/second-look.tgz' EXIT; mkdir -p ~/second-look; cd ~/second-look; rm -rf src demo server scripts flutter; tar -xzf ~/second-look.tgz; chmod -R u=rwX,go=rX . ; chmod 600 .env; echo SITE=$SITE >> .env; sudo docker compose up -d --build --remove-orphans > build.log 2>&1 || { tail -20 build.log; exit 1; }; sudo docker compose ps --format '{{.Service}} {{.Status}}'"
