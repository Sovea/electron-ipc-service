// Allow importing @sovea/electron-ipc-service/preload in Node.js unit tests
// even when Electron's postinstall binary download was skipped (--ignore-scripts).
process.env.ELECTRON_OVERRIDE_DIST_PATH ??= '.';
