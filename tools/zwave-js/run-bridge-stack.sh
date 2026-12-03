#!/usr/bin/env bash
# Starts a device side, an MQTT broker (mosquitto) and zwave-bridge (the Rust
# stack) driving the device over TCP. Foreground; SIGTERM stops all three.
#
#   ./run-bridge-stack.sh sim  <serialPort> <mqttPort>                 device: the Rust simulator
#   ./run-bridge-stack.sh mock <serialPort> <mqttPort> <controlPort>   device: zwave-js mock-server with the mock lock
#
# Env: MOSQUITTO (default: mosquitto on PATH), ZWAVE_BRIDGE, ZWAVE_SIM (default: ../../target/release/...).
# Run dir: .cache/bridge-<serialPort>/ (in = the simulator's stdin FIFO, sim.log, mock.log, bridge.log, state/).
set -euo pipefail
cd "$(dirname "$0")"
SIDE="${1:?usage: run-bridge-stack.sh sim|mock <serialPort> <mqttPort> [controlPort]}"
SERIAL_PORT="${2:?serialPort}"; MQTT_PORT="${3:?mqttPort}"; CONTROL_PORT="${4:-$((SERIAL_PORT + 1))}"
BRIDGE="${ZWAVE_BRIDGE:-../../target/release/zwave-bridge}"
SIM="${ZWAVE_SIM:-../../target/release/zwave-sim}"
MOSQ="${MOSQUITTO:-mosquitto}"
RUN_DIR="$PWD/.cache/bridge-$SERIAL_PORT"
rm -rf "$RUN_DIR"; mkdir -p "$RUN_DIR/state"

PIDS=()
cleanup() {
	trap - EXIT INT TERM
	for p in "${PIDS[@]}"; do kill -TERM "$p" 2>/dev/null || true; done
	sleep 0.5
	for p in "${PIDS[@]}"; do kill -KILL "$p" 2>/dev/null || true; done
}
trap cleanup EXIT INT TERM
wait_port() { for _ in $(seq 1 $(($2 * 10))); do (exec 4<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0; sleep 0.1; done; return 1; }

printf 'listener %s 127.0.0.1\nallow_anonymous true\npersistence false\n' "$MQTT_PORT" >"$RUN_DIR/mosquitto.conf"
"$MOSQ" -c "$RUN_DIR/mosquitto.conf" >"$RUN_DIR/mosquitto.log" 2>&1 &
PIDS+=($!)
wait_port "$MQTT_PORT" 10 || { echo "mosquitto did not start, see $RUN_DIR/mosquitto.log" >&2; exit 1; }

if [ "$SIDE" = sim ]; then
	mkfifo "$RUN_DIR/in"; exec 3<>"$RUN_DIR/in"
	"$SIM" "127.0.0.1:$SERIAL_PORT" <&3 >"$RUN_DIR/sim.log" 2>&1 &
	PIDS+=($!)
	for _ in $(seq 1 50); do grep -q "listening on" "$RUN_DIR/sim.log" 2>/dev/null && break; sleep 0.1; done
else
	MOCK_S2=1 MOCK_CONTROL_PORT="$CONTROL_PORT" node node_modules/zwave-js/bin/mock-server.cjs \
		-i 127.0.0.1 -p "$SERIAL_PORT" -c mock-lock.config.cjs >"$RUN_DIR/mock.log" 2>&1 &
	PIDS+=($!)
	wait_port "$CONTROL_PORT" 15 || { echo "mock-server did not start, see $RUN_DIR/mock.log" >&2; exit 1; }
fi

cat >"$RUN_DIR/bridge.toml" <<TOML
[serial]
port = "tcp://127.0.0.1:$SERIAL_PORT"
[store]
dir = "$RUN_DIR/state"
[mqtt]
host = "127.0.0.1"
port = $MQTT_PORT
TOML
RUST_LOG="${RUST_LOG:-debug}" "$BRIDGE" --config "$RUN_DIR/bridge.toml" >"$RUN_DIR/bridge.log" 2>&1 &
PIDS+=($!)
echo "READY side=$SIDE serial=tcp://127.0.0.1:$SERIAL_PORT mqtt=127.0.0.1:$MQTT_PORT logs=$RUN_DIR"
wait -n "${PIDS[@]}" || true
echo "a process exited, stopping the stack" >&2
