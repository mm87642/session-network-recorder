// Called once after a recording stops.
//
// PUBLIC BUILD: this does nothing. The extension has no code that sends anything anywhere.
// The internal build replaces this file with internal/src/report-hook.js (see scripts/build.py).

export const REPORTING_AVAILABLE = false;

export async function afterRecording(_session) {}
