#!/bin/bash
# model-request-network-cut.spec.ts, with a network that is really cut: Tars and its model server each run in a Docker
# container of their own, on a Docker network of their own, and the spec takes down the interface of the one Tars runs in.
# Linux and a Docker that needs no password (a rootless one). Nothing is downloaded: the image is this machine's own
# /etc, its programs and this checkout are mounted, and no container is given another capability than its own network's.
#
#   npx tsc -p electron/tsconfig.json && bash e2e/network-cut.sh <output folder, in this checkout>
#
# It ends with the number of tests that failed (three in all), and with 100 when they did not all play.
# net.ipv4.tcp_retries2=8, in the container of Tars alone: how long Linux sends again what nobody acknowledges before it
# gives the connection up, about 100 s, the least RFC 1122 asks for (ip-sysctl.rst). The default, 15, takes about 15 min.
set -u
cd "$(dirname "$0")/.." || exit 100
TREE=$PWD
OUT=${1:?the output folder}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
for tool in docker ip tar xvfb-run dbus-run-session; do
  PATH=$PATH:/usr/sbin:/sbin command -v "$tool" > /dev/null || { echo "network-cut: no $tool here"; exit 100; }
done
ID=tars-cut-$$
SHARED=(-v /usr:/usr:ro -v /opt:/opt:ro -v "$TREE:$TREE" -w "$TREE" --tmpfs /tmp:exec,mode=1777 --tmpfs /var --tmpfs /run
  --cap-add NET_ADMIN --network "$ID" -e "PATH=$PATH:/usr/sbin:/sbin")
finish() {
  docker logs "$ID-server" > "$OUT/server.out" 2>&1
  docker rm -f "$ID-server" "$ID-tars" > /dev/null 2>&1
  docker network rm "$ID" > /dev/null 2>&1
  docker rmi "$ID" > /dev/null 2>&1
}
trap finish EXIT

tar -C / --ignore-failed-read -cf - etc bin sbin lib lib64 2> "$OUT/image.log" | docker import - "$ID" >> "$OUT/image.log" 2>&1 \
  || { echo "network-cut: no image: $(tail -1 "$OUT/image.log")"; exit 100; }
docker network create "$ID" > /dev/null || { echo "network-cut: no network"; exit 100; }
docker run -d --name "$ID-server" "${SHARED[@]}" "$ID" node e2e/network-cut-server.mjs 8080 "$OUT/arrived.jsonl" > /dev/null \
  || { echo "network-cut: the model server did not start"; exit 100; }
for _ in $(seq 1 50); do grep -qs listening "$OUT/arrived.jsonl" && break; sleep 0.2; done
SERVER=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$ID-server")
[ -n "$SERVER" ] || { echo "network-cut: the model server has no address"; exit 100; }

docker run --rm --name "$ID-tars" "${SHARED[@]}" --shm-size 1g --sysctl net.ipv4.tcp_retries2=8 \
  -e HOME=/tmp/home -e LANG=C.UTF-8 -e NEXT_TELEMETRY_DISABLED=1 -e ELECTRON_DISABLE_SANDBOX=1 \
  -e "NO_PROXY=localhost,127.0.0.1,$SERVER" -e "no_proxy=localhost,127.0.0.1,$SERVER" \
  -e "E2E_CUT_SERVER=$SERVER:8080" -e "E2E_CUT_LOG=$OUT/arrived.jsonl" -e "PLAYWRIGHT_JSON_OUTPUT_NAME=$OUT/results.json" \
  "$ID" sh -c 'mkdir -p /tmp/home && exec xvfb-run -a -s "-screen 0 1920x1080x24" dbus-run-session -- node_modules/.bin/playwright test e2e/model-request-network-cut.spec.ts --reporter=list,json --output="$0"' "$OUT/out"

node -e '
  const all = [];
  const walk = s => { for (const x of s.specs ?? []) if (/network-cut/.test(x.file)) all.push([x.title, x.tests[0].results.at(-1)?.status]); (s.suites ?? []).forEach(walk); };
  try { walk(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))); } catch (e) { console.log(String(e)); }
  all.forEach(([t, s]) => console.log(`network-cut: ${s}: ${t}`));
  const red = all.filter(([, s]) => s === "failed" || s === "timedOut").length;
  process.exit(all.length === 3 && all.every(([, s]) => ["passed", "failed", "timedOut"].includes(s)) ? red : 100);
' "$OUT/results.json"
