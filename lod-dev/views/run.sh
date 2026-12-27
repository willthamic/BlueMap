#!/bin/sh
# run.sh <dist folder> <cache folder> <output folder> [live map url]: renders all views, four at a time
cd "$(dirname "$0")"
port=$((8200 + $$ % 700))
node serve.mjs $port "$1" "$2" $4 &
server=$!
trap "kill $server" EXIT
sleep 1
node -e 'console.log(Object.keys(require("./views.json")).join("\n"))' | xargs -P 4 -n 1 timeout 200 node shot.mjs $port "$3"
