#!/bin/sh
# src/ を変えたときに、bridge.jar を作り直す（JDK 17以降が要る）
set -e
cd "$(dirname "$0")"
out=$(mktemp -d)
javac --release 17 -encoding UTF-8 -d "$out" src/bridge/*.java
jar --create --file bridge.jar --date 2027-01-01T00:00:00Z -C "$out" bridge
rm -r "$out"
