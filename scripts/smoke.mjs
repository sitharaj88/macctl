#!/usr/bin/env node
// TODO(phase 6 — testing harness): full smoke suite.
//
// Planned behavior (see plan doc "Implementation Phases" #6):
//   - Spawn `node dist/index.js`, speak stdio JSON-RPC: initialize -> tools/list.
//   - Assert the tool count/names match what's expected for the active MACCTL_PROFILE.
//   - Call every observe-tier tool once and assert a non-error result.
//   - `--full`: also call interact/filesystem/manage/shell-tier tools, treating a
//     PERMISSION_MISSING error as a reported (not failing) skip rather than a hard failure,
//     since CI/dev machines won't have TCC grants pre-authorized.
//
// Left as a stub for now — Phases 1-2 only need the manual inline stdio check described in
// the phase verification steps; this file becomes real once there are non-doctor tools to test.

console.error("macctl smoke: not implemented yet (stub — see TODO in scripts/smoke.mjs).");
process.exit(1);
