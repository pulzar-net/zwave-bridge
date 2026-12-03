#!/usr/bin/env bash
# Starts the Rust simulator (zwave-sim, built in ../../target/release) and
# zwave-js's zwave-server driving it over TCP. Foreground; SIGTERM stops both.
#
#   ./run-rust-sim-stack.sh <serialPort> <wsPort>
#
# The simulator reads commands from the FIFO .cache/sim-<serialPort>/in
# (press lock, keypad lock 1234, jam lock on, ...) and prints to sim.log.
set -euo pipefail
cd "$(dirname "$0")"
SERIAL_PORT="${1:?usage: run-rust-sim-stack.sh <serialPort> <wsPort>}"
WS_PORT="${2:?usage: run-rust-sim-stack.sh <serialPort> <wsPort>}"
SIM="${ZWAVE_SIM:-../../target/release/zwave-sim}"
RUN_DIR="$PWD/.cache/sim-$SERIAL_PORT"
rm -rf "$RUN_DIR"; mkdir -p "$RUN_DIR"; mkfifo "$RUN_DIR/in"

SIM_PID=""; SERVER_PID=""
cleanup() {
	trap - EXIT INT TERM
	[ -n "$SERVER_PID" ] && kill -TERM "$SERVER_PID" 2>/dev/null || true
	[ -n "$SIM_PID" ] && kill -TERM "$SIM_PID" 2>/dev/null || true
	sleep 0.5
	[ -n "$SERVER_PID" ] && kill -KILL "$SERVER_PID" 2>/dev/null || true
	[ -n "$SIM_PID" ] && kill -KILL "$SIM_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

exec 3<>"$RUN_DIR/in"
"$SIM" "127.0.0.1:$SERIAL_PORT" <&3 >"$RUN_DIR/sim.log" 2>&1 &
SIM_PID=$!
for _ in $(seq 1 50); do grep -q "listening on" "$RUN_DIR/sim.log" 2>/dev/null && break; sleep 0.1; done

ZWAVEJS_CACHE_DIR="$RUN_DIR/zwave-js" node node_modules/@zwave-js/server/dist-esm/bin/server.js \
	"tcp://127.0.0.1:$SERIAL_PORT" --config zwave-server.config.cjs \
	--port "$WS_PORT" --host 127.0.0.1 --disable-dns-sd >"$RUN_DIR/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 600); do
	(exec 4<>"/dev/tcp/127.0.0.1/$WS_PORT") 2>/dev/null && break
	kill -0 "$SERVER_PID" 2>/dev/null || { echo "zwave-server exited, see $RUN_DIR/server.log" >&2; exit 1; }
	sleep 0.1
done
echo "READY serial=tcp://127.0.0.1:$SERIAL_PORT ws=ws://127.0.0.1:$WS_PORT fifo=$RUN_DIR/in logs=$RUN_DIR"
wait -n "$SIM_PID" "$SERVER_PID" || true
echo "a process exited, stopping the stack" >&2
