#!/usr/bin/env bash
# The whole lock cross-test, in one command:
#
#   1. the workspace's tests (golden vectors from zwave-js, the simulated lock, the bridge over
#      a real MQTT broker), and that the vector file is what zwave-js generates today;
#   2. the lock scenarios in all four pairings of controller side and device side:
#        zwave-js driver  x zwave-js mock lock     zwave-js driver  x Rust simulator
#        zwave-bridge     x Rust simulator         zwave-bridge     x zwave-js mock lock
#
# Needs cargo, node 22 and mosquitto (MOSQUITTO or PATH). Run it in the
# container with ./run-in-container.sh, which brings all of them.
#
#   PORT_BASE (default 47030) + 1..9 are the 127.0.0.1 ports used.
#   SKIP_CARGO_TESTS=1 skips step 1's cargo test.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
JS="$ROOT/tools/zwave-js"
BASE="${PORT_BASE:-47030}"
SERIAL=$((BASE + 1)); CONTROL=$((BASE + 2)); WS=$((BASE + 3)); MQTT=$((BASE + 5))
export MOSQUITTO="${MOSQUITTO:-mosquitto}"
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
export ZWAVE_BRIDGE="$TARGET/release/zwave-bridge" ZWAVE_SIM="$TARGET/release/zwave-sim"
OUT="$JS/.cache/cross-test"; rm -rf "$OUT"; mkdir -p "$OUT"
RESULTS="$OUT/results.txt"; : >"$RESULTS"
FAILED=0
STACK_PID=""

note() { printf '\n== %s\n' "$*"; }
record() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >>"$RESULTS"; [ "$3" = PASS ] || FAILED=1; }
stop_stack() {
	[ -n "$STACK_PID" ] && kill -TERM "$STACK_PID" 2>/dev/null && wait "$STACK_PID" 2>/dev/null
	STACK_PID=""
	sleep 1
}
trap stop_stack EXIT
start_stack() { # logfile command...
	local log="$1"; shift
	"$@" >"$log" 2>&1 &
	STACK_PID=$!
	for _ in $(seq 1 120); do
		grep -q '^READY' "$log" && return 0
		kill -0 "$STACK_PID" 2>/dev/null || break
		sleep 0.5
	done
	echo "stack did not start:"; cat "$log"; return 1
}
# Runs a scenario script, records one line per scenario, prints the lock's node id on fd 3.
scenarios() { # pairing command...
	local pairing="$1"; shift
	local log="$OUT/$pairing.scenarios.txt"
	timeout 600 "$@" >"$log" 2>&1
	local code=$?
	cat "$log"
	while read -r verdict name rest; do
		case "$verdict" in PASS | FAIL) record "$pairing" "$name" "$verdict" ;; esac
	done <"$log"
	[ $code -eq 0 ] || record "$pairing" "(scenario run)" "FAIL"
	NODE="$(sed -n 's/^NODE //p' "$log" | tail -1)"
}
cd "$ROOT"
note "build"
cargo build --release -p zwave-bridge -p zwave-sim || exit 1
(cd "$JS" && npm ci --no-audit --no-fund >/dev/null) || exit 1

note "golden vectors are what zwave-js generates"
# Everything but the Node version the fixture was written with must be the same.
same_vectors() {
	node -e '
		const fs = require("node:fs");
		const [a, b] = process.argv.slice(1).map((f) => JSON.parse(fs.readFileSync(f, "utf8")));
		delete a.generator.node; delete b.generator.node;
		process.exit(JSON.stringify(a) === JSON.stringify(b) ? 0 : 1);
	' "$1" "$2"
}
if (cd "$JS" && node gen-vectors.mjs "$OUT/vectors.json" >/dev/null) &&
	same_vectors "$OUT/vectors.json" "$ROOT/crates/zwave-cc/tests/fixtures/zwave_js_vectors.json"; then
	record vectors "fixture matches zwave-js" PASS
else
	record vectors "fixture matches zwave-js" FAIL
fi

if [ "${SKIP_CARGO_TESTS:-0}" != 1 ]; then
	note "cargo test --workspace"
	if ZWAVE_BRIDGE_REQUIRE_MQTT=1 cargo test --workspace >"$OUT/cargo-test.txt" 2>&1; then
		record rust "cargo test --workspace ($(grep -c '\.\.\. ok$' "$OUT/cargo-test.txt") tests)" PASS
	else
		record rust "cargo test --workspace" FAIL
		grep -E 'FAILED|panicked' -A6 "$OUT/cargo-test.txt" | head -60
	fi
fi

note "zwave-js driver x zwave-js mock lock"
if start_stack "$OUT/js-mock.stack.txt" env MOCK_S2=1 MOCK_RF_NOTIFY=1 "$JS/run-mock-stack.sh" "$SERIAL" "$WS" "$CONTROL"; then
	sleep 5
	scenarios zwavejs_x_mock node "$JS/ws-scenarios.mjs" mock "$WS" "$CONTROL"
else record zwavejs_x_mock "(stack)" FAIL; fi
stop_stack

note "zwave-js driver x Rust simulator"
if start_stack "$OUT/js-sim.stack.txt" "$JS/run-rust-sim-stack.sh" "$SERIAL" "$WS"; then
	scenarios zwavejs_x_sim node "$JS/ws-scenarios.mjs" sim "$WS" "$JS/.cache/sim-$SERIAL"
else record zwavejs_x_sim "(stack)" FAIL; fi
stop_stack

note "zwave-bridge x Rust simulator"
if start_stack "$OUT/bridge-sim.stack.txt" "$JS/run-bridge-stack.sh" sim "$SERIAL" "$MQTT"; then
	scenarios zwbridge_x_sim node "$JS/mqtt-scenarios.mjs" sim "$MQTT" "$JS/.cache/bridge-$SERIAL"
	if grep -qE '2468|135790' "$JS/.cache/bridge-$SERIAL/bridge.log"; then
		record zwbridge_x_sim "no code in the bridge's debug log" FAIL
	else
		record zwbridge_x_sim "no code in the bridge's debug log" PASS
	fi
else record zwbridge_x_sim "(stack)" FAIL; fi
stop_stack

note "zwave-bridge x zwave-js mock lock"
if start_stack "$OUT/bridge-mock.stack.txt" env MOCK_RF_NOTIFY=1 "$JS/run-bridge-stack.sh" mock "$SERIAL" "$MQTT" "$CONTROL"; then
	sleep 3
	scenarios zwbridge_x_mock node "$JS/mqtt-scenarios.mjs" mock "$MQTT" "$CONTROL"
else record zwbridge_x_mock "(stack)" FAIL; fi
stop_stack

note "results"
column -t -s "$(printf '\t')" "$RESULTS" 2>/dev/null || cat "$RESULTS"
echo
echo "$(grep -c 'PASS$' "$RESULTS") passed, $(grep -vc 'PASS$' "$RESULTS") failed (logs: $OUT)"
exit $FAILED
