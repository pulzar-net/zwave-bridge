#!/usr/bin/env bash
# Starts zwave-js mock-server (one lock node) + zwave-server against it. Foreground; Ctrl-C / SIGTERM stops both.
#
#   ./run-mock-stack.sh <serialPort> <wsPort> [controlPort]
#
#   serialPort   127.0.0.1 TCP port of the mock Serial API  (tcp://127.0.0.1:<serialPort>)
#   wsPort       127.0.0.1 port of zwave-server            (ws://127.0.0.1:<wsPort>)
#   controlPort  HTTP control port of the mock lock (default serialPort+1), see mock-lock.config.cjs
#
# Env: MOCK_S2=1, MOCK_RF_NOTIFY=1, MOCK_NUM_USERS, ZWAVEJS_LOGLEVEL, KEEP_CACHE=1 (keep the driver cache between runs)
# Logs + cache: ./.cache/run-<serialPort>/  (mock.log, server.log, zwave-js/)
set -euo pipefail
cd "$(dirname "$0")"
SERIAL_PORT="${1:?usage: run-mock-stack.sh <serialPort> <wsPort> [controlPort]}"
WS_PORT="${2:?usage: run-mock-stack.sh <serialPort> <wsPort> [controlPort]}"
CONTROL_PORT="${3:-$((SERIAL_PORT + 1))}"
RUN_DIR="$PWD/.cache/run-$SERIAL_PORT"
[ "${KEEP_CACHE:-0}" = 1 ] || rm -rf "$RUN_DIR"
mkdir -p "$RUN_DIR"

MOCK_PID=""; SERVER_PID=""
cleanup() {
	trap - EXIT INT TERM
	[ -n "$SERVER_PID" ] && kill -TERM "$SERVER_PID" 2>/dev/null || true
	[ -n "$MOCK_PID" ] && kill -INT "$MOCK_PID" 2>/dev/null || true
	for _ in 1 2 3 4 5 6 7 8 9 10; do
		kill -0 "$SERVER_PID" 2>/dev/null || kill -0 "$MOCK_PID" 2>/dev/null || break
		sleep 0.3
	done
	[ -n "$SERVER_PID" ] && kill -KILL "$SERVER_PID" 2>/dev/null || true
	[ -n "$MOCK_PID" ] && kill -KILL "$MOCK_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

wait_port() { # host port seconds
	for _ in $(seq 1 $(($3 * 10))); do
		(exec 3<>"/dev/tcp/$1/$2") 2>/dev/null && { exec 3>&- 2>/dev/null || true; return 0; }
		sleep 0.1
	done
	return 1
}

MOCK_CONTROL_PORT="$CONTROL_PORT" node node_modules/zwave-js/bin/mock-server.cjs \
	-i 127.0.0.1 -p "$SERIAL_PORT" -c mock-lock.config.cjs >"$RUN_DIR/mock.log" 2>&1 &
MOCK_PID=$!
# NB: probe the CONTROL port, not the serial port: mock-server accepts exactly one serial client.
wait_port 127.0.0.1 "$CONTROL_PORT" 15 || { echo "mock-server did not start, see $RUN_DIR/mock.log" >&2; exit 1; }

ZWAVEJS_CACHE_DIR="$RUN_DIR/zwave-js" node node_modules/@zwave-js/server/dist-esm/bin/server.js \
	"tcp://127.0.0.1:$SERIAL_PORT" --config zwave-server.config.cjs \
	--port "$WS_PORT" --host 127.0.0.1 --disable-dns-sd >"$RUN_DIR/server.log" 2>&1 &
SERVER_PID=$!
wait_port 127.0.0.1 "$WS_PORT" 60 || { echo "zwave-server did not start, see $RUN_DIR/server.log" >&2; exit 1; }

echo "READY serial=tcp://127.0.0.1:$SERIAL_PORT ws=ws://127.0.0.1:$WS_PORT control=http://127.0.0.1:$CONTROL_PORT logs=$RUN_DIR"
wait -n "$MOCK_PID" "$SERVER_PID" || true
echo "a process exited, stopping the stack" >&2
