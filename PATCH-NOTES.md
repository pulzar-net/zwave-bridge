# Door locks: patch notes

On top of 0.2.2 (`4027450`). This file is the summary for whoever reviews the change; it can be
dropped or folded into the changelog before a merge.

Nothing here has run on a radio or against a real lock. Everything is tested against the
simulator and against zwave-js (15.32.4), which is the reference.

## What it adds

**zwave-cc**
- Door Lock, version 4 (`defs/cc/door_lock.toml`): operation set/get/report, configuration
  set/get/report, capabilities get/report.
- User Code, version 2 (`defs/cc/user_code.toml`): set/get/report, users number, capabilities,
  keypad mode, extended set/get/report, admin code, checksum. `user_codes` encodes and decodes the
  extended entry lists.
- `Secret`: bytes that are a credential. Its `Debug` prints `<redacted>`. The generator has a
  field type `secret` for them; every user code field uses it.

**zwave-host**
- `Controller::set_door_lock`, `door_lock_state`, `set_user_code`, `clear_user_code` (slot 0 =
  all), `user_code_status`, `user_code_slots`, `battery_level`.
- `Controller::supervise`: Supervision with status updates. `Working` is followed until the final
  report; `Fail` is `Error::Failed`, `No Support` is `Error::NoSupport`. New `Error::Invalid` for
  bad arguments (its text never holds a code).
- Values: `door_lock/locked` (writable), `mode`, `door`, `bolt`, `latch`. Access Control
  notifications carry `user_id`, the slot, read from one byte, two bytes or an embedded User Code
  Report. The code in such a report is dropped.
- Interview: Door Lock capabilities and state, User Code slot count. Codes are never read.
- A version 2 lock gets Extended User Code Set, a version 1 lock User Code Set: the same choice
  and the same bytes as zwave-js.

**zwave-security / zwave-host: S2 when frames cross**
A lock answers a supervised command with a Supervision Report and then sends its own reports
(notification, Door Lock report) at once. With the host sending its next command at the same
moment, each side failed to decrypt the other's frame, each sent a Nonce Report, and each then
used the other's nonce: they never met and the command timed out. Three changes:
- `nonce_report` gives the same receiver nonce again while it is unused, so a repeated request
  does not invalidate the one before it.
- When a Nonce Report with SOS arrives while the host is itself waiting for the node's SPAN, the
  host keeps its own nonce (the controller wins the tie) and re-sends its lost frame afterwards.
- `s2_encrypt` tries up to six times with a short growing pause.
The simulator's node now re-sends its last frame once after a resync, as devices do.

**zwave-bridge**
- Requests `lock`, `set_user_code`, `clear_user_code`, `user_code`, `refresh`, each answered when
  the lock has done it. Failed responses of these carry `error_kind` (`invalid`, `unknown_node`,
  `unsupported`, `unreachable`, `timeout`, `rejected`, `failed`).
- `nodes/<id>/door_lock/locked/set` takes `LOCK`/`UNLOCK`/`ON`/`OFF`/`true`/`false`.
- `user_id` on value messages; `user_codes` and `door_components` in a node's capabilities.
- Home Assistant discovery: a `lock` entity.
- Credentials: the request log leaves out the arguments of `set_user_code`; a User Code command
  from a node is published on `nodes/<id>/command` without its frame; a dropped event is no
  longer printed whole. The MQTT test searches every published payload and the store for the
  test codes.
- The MQTT reference (`docs/public/asyncapi.json`) is regenerated; `mqtt.md` has a locks section.

**zwave-sim**
- `NodeSpec::lock` (FLiRS deadbolt, S2 Access Control, Supervision, Door Lock 4, User Code 2,
  Battery, Notification 8) and `NodeSpec::lock_v1` (no Supervision, Door Lock 2, User Code 1).
  Keypad, thumbturn, auto-lock, jam, duplicate codes, keypad lockout after three wrong codes,
  tamper, battery, batteries out and back in.
- Nodes segment and reassemble Transport Service; Supervision can answer Fail.
- Serial API: the Setup sub-command list, soft reset with Serial API Started, SUC return routes.
  With these zwave-js starts on the simulator, includes its nodes and drives them.
- The `zwave-sim` binary has the two locks and stdin commands for them.

## How it is tested

- `crates/zwave-cc/tests/zwave_js_vectors.rs`: 245 frames built or parsed by zwave-js's CC
  library (`tools/zwave-js/gen-vectors.mjs`, versions pinned in `package.json` and recorded in the
  fixture). Every frame zwave-js accepts decodes to the same values here, and every frame zwave-js
  built is re-encoded to the same bytes. Four malformed frames are read differently and ten are
  rejected by zwave-js on value checks this crate leaves to its caller; both lists are in the test
  with the reason.
- `crates/zwave-host/tests/zwave_js_notifications.rs`: the slot of every Access Control vector is
  the one zwave-js's `parseEventParameters` gives.
- `crates/zwave-host/tests/lock.rs`, `crates/zwave-bridge/tests/mqtt.rs` (`lock_over_mqtt`, needs
  mosquitto): S2 inclusion with grant and PIN, then every lock scenario.
- `tools/cross-test/run.sh` (or `run-in-container.sh`): the scenarios in four pairings.

  | Controller side | Device side | S2 inclusion | Scenarios |
  |---|---|---|---|
  | zwave-js driver (zwave-server) | zwave-js mock lock | DSK given up front | pass |
  | zwave-js driver (zwave-server) | zwave-sim lock | interactive grant + PIN | pass |
  | zwave-bridge | zwave-sim lock | interactive grant + PIN | pass |
  | zwave-bridge | zwave-js mock lock | interactive grant + PIN | pass |

  Scenarios: unlock, lock, set code, duplicate code, keypad unlock with slot, manual lock, clear
  code, clear all, jam, battery report, node dead, node alive.

Run it all: `tools/cross-test/run-in-container.sh` (podman or docker; brings Rust, Node and
mosquitto), or `tools/cross-test/run.sh` on a machine that has them. The last full run is in
`tools/cross-test/sample-results.tsv`: 57 checks, all passed.

## Limits found while reading the code (not fixed here)

- Hardware: untested, as the README says. Locks are FLiRS; the host hands the wake-up beam to
  the controller firmware and waits 65 s for the callback. Never seen on a radio.
- A NoAck marks a listening or FLiRS node dead at once; the host does not retry a transmission
  (zwave-js tries three times). The next request tries again.
- The host sends at most 46 bytes per frame and segments above that. A supervised 10-digit user
  code is 48 bytes after S2, so it needs Transport Service on the lock. zwave-js asks the
  controller for the size (Serial API Setup 0x10); the host does not.
- S2: multicast (MPAN) is decoded, never sent.
- Supervision session ids come from one counter for the whole host (64 values); a report is
  matched by session id, node and endpoint.
- Version is asked of the root device only; Multi Channel Association is not used for the
  lifeline; no Time, Clock, Schedule Entry Lock, Door Lock Logging, Entry Control, Indicator.
- Version 1 alarms from old locks (alarm type and level without a notification type) are
  published as `notification/alarm_<type>` and are not turned into lock events. zwave-js maps the
  common ones per device.
- Door Lock configuration, keypad mode, admin code and the checksum are encoded and decoded but
  have no host method or MQTT request. Bulk code transfer (several entries per extended frame)
  is not used.
- `nodes/<id>/<value>/set` still has no response topic; the `lock` request is the way to get an
  outcome.
- Notification values are retained like every value: a client must compare `time` (or ignore
  retained messages) to tell an event from history.
- zwave-js's mock-server treats one TCP chunk as one frame and dies on a coalesced ACK + frame;
  `tools/zwave-js/mock-lock.config.cjs` works around it. Not this project's bug, noted because
  the cross-test depends on it.

## Footprint (x86_64, one simulated lock included, idle 30 s)

| | zwave-server (zwave-js 15.32.4) | zwave-bridge |
|---|---|---|
| Install | Node 22 (83 MB) + 99 MB `node_modules` | 2.8 MB binary; 2.4 MB aarch64 static musl |
| Idle RSS | 144 MB | 5.2 MB (+ 6.8 MB mosquitto) |
