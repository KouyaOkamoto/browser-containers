#!/bin/sh
# bridge/ を変えたときに、bridge.jar を作り直す（JDK 21以降が要る）
set -e
cd "$(dirname "$0")"
out=$(mktemp -d)
javac --release 21 -encoding UTF-8 -Xlint:-options -d "$out" bridge/*.java 2>&1 | grep -v "^warning\|Unsafe\|\^$" || true
test -f "$out/bridge/Launcher.class"
jar --create --file bridge.jar --no-manifest --date 2027-01-01T00:00:00Z -C "$out" bridge
rm -r "$out"
