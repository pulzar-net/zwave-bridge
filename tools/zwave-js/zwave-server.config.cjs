// Driver options for `zwave-server --config zwave-server.config.cjs <serial>`.
// zwave-server does `require(configPath)`: .js/.cjs/.json all work. The object is passed to
// `new Driver(serialPort, options, ...presets)` (a top-level `presets: ["NO_WATCHDOG", ...]` is split off).
// With --config, zwave-server REFUSES to start unless securityKeys.S0_Legacy (or networkKey) is set.
"use strict";
const path = require("node:path");

// TEST KEYS ONLY. 32 hex chars each (zwave-server converts them to Buffers).
module.exports = {
	securityKeys: {
		S0_Legacy: "11111111111111111111111111111111",
		S2_AccessControl: "22222222222222222222222222222222",
		S2_Authenticated: "33333333333333333333333333333333",
		S2_Unauthenticated: "44444444444444444444444444444444",
	},
	storage: {
		// default is path.join(process.cwd(), "cache")
		cacheDir: process.env.ZWAVEJS_CACHE_DIR || path.join(__dirname, ".cache", "zwave-js"),
		throttle: "fast",
	},
	logConfig: {
		enabled: true,
		level: process.env.ZWAVEJS_LOGLEVEL || "debug",
		logToFile: false, // console only; with true, `filename` decides where (default: cwd/zwavejs_%DATE%.log)
		forceConsole: true,
		showLogo: false,
	},
	features: {
		softReset: false, // ignored for SDK > 7.0 controllers: those are always soft reset
		watchdog: false,
		unresponsiveControllerRecovery: false,
	},
	interview: {
		queryAllUserCodes: false,
	},
	emitValueUpdateAfterSetValue: true,
};
