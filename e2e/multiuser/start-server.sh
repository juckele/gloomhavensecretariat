#!/usr/bin/env bash
# Starts a throwaway ghs-server for the multi-user tests.
# Its home folder (database, application.properties) is a fresh temp folder, so it never touches ~/.ghs, unless
# GHS_SERVER_HOME names one.
#
#   GHS_SERVER_JAR  path to ghs-server-*.jar (required, build it with `mvn -DskipTests package` in ghs-server)
#   GHS_JAVA        java 17+ binary (default: java)
#   GHS_SERVER_PORT port (default: 8099)
#   GHS_SERVER_HOME home folder to use and keep, for a server a test restarts (default: a fresh temp folder, removed)
set -euo pipefail

: "${GHS_SERVER_JAR:?set GHS_SERVER_JAR to the ghs-server jar}"
JAVA="${GHS_JAVA:-java}"
PORT="${GHS_SERVER_PORT:-8099}"

if [ -n "${GHS_SERVER_HOME:-}" ]; then
  HOME_DIR="$GHS_SERVER_HOME"
else
  HOME_DIR="$(mktemp -d -t ghs-e2e-XXXXXX)"
  trap 'rm -rf "$HOME_DIR"' EXIT
fi
mkdir -p "$HOME_DIR/.ghs"
cat > "$HOME_DIR/.ghs/application.properties" <<EOF
server.port=$PORT
ghs-server.public=true
ghs-server.gameCodesDump=false
ghs-server.lastestClientOnStartup=false
ghs-server.checkOnStartup=false
ghs-server.defaultClientSettings=false
management.server.port=-1
EOF
"$JAVA" -Duser.home="$HOME_DIR" -Djava.awt.headless=true -jar "$GHS_SERVER_JAR" -Djava.awt.headless=true
