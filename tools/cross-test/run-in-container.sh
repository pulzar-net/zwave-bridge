#!/usr/bin/env bash
# Runs the lock cross-test (run.sh) in a container that has Rust, Node and mosquitto, so the
# host needs only podman or docker.
#
#   ./run-in-container.sh
#
# The clone is mounted at /work; build output stays under its target/container directory.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ENGINE="${CONTAINER_ENGINE:-$(command -v podman || command -v docker)}"
IMAGE="${IMAGE:-zwave-bridge-cross-test}"
"$ENGINE" build -t "$IMAGE" -f "$ROOT/tools/cross-test/Containerfile" "$ROOT/tools/cross-test"
# label=disable: the mounts are read as they are, without relabelling the host's files.
ARGS=(--rm --network host --security-opt label=disable -v "$ROOT:/work" -e CARGO_TARGET_DIR=/work/target/container
	-e PORT_BASE="${PORT_BASE:-47030}" -e SKIP_CARGO_TESTS="${SKIP_CARGO_TESTS:-0}")
exec "$ENGINE" run "${ARGS[@]}" "$IMAGE" tools/cross-test/run.sh
