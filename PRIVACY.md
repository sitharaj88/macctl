# Privacy Policy

**macctl** — last updated 2 August 2026

## Summary

macctl runs entirely on your own Mac. It has no backend, no telemetry, no
analytics, and no network calls of its own. The author receives nothing about
you or your computer.

## What the connector accesses

To do its job, macctl reads and acts on local system state at the request of
the connected MCP client (e.g. Claude Desktop or Claude Code):

- **Screen contents** — screenshots of displays, regions, or individual windows,
  via ScreenCaptureKit (or the `screencapture` CLI as a fallback).
- **Window and application state** — window titles, positions, owning
  process ids, and the accessibility (`AXUIElement`) tree of applications you
  target — role, title, value, description, identifier, enabled state, and
  frame per element.
- **System information** — macOS version, hardware model, CPU and memory
  usage, disks, network interfaces, battery, running processes, launchd
  services, and installed applications.
- **Files** — the contents and metadata of files you or the MCP client ask
  macctl to read, within the folders `MACCTL_ALLOWED_PATHS` permits.
- **Clipboard** — the current clipboard text, file references, or image
  presence, when a clipboard tool is called.
- **Input devices** — macctl generates synthetic mouse and keyboard events
  (via `CGEvent`) at the request of the MCP client. It does **not** record or
  monitor your real keyboard or mouse activity, and contains no keylogging
  capability.

macctl accesses these things only when the MCP client calls a tool. There is
no background collection, and nothing watches the screen, accessibility tree,
clipboard, or input while idle.

## Where the data goes

Data flows in one direction only: from your Mac to the MCP client you have
connected, over that client's own transport (stdio, in the default
configuration).

**Anything macctl returns becomes part of your conversation with that MCP
client, and is therefore subject to that client's own privacy policy — not
this one.** A screenshot is the clearest example: if a password manager,
private message, or confidential document is visible on screen when a
screenshot is taken, its contents are sent onward to whatever model or
service that client uses. Consider what is on screen before granting Screen
Recording access, and what an accessibility snapshot of a given app might
expose (form field values, for instance) before calling `ax_snapshot` or
`ax_find` against it.

macctl itself transmits nothing anywhere else. It makes no outbound network
requests except those a tool call explicitly performs on your behalf (e.g.
`shell_run` invoking a command that happens to use the network, or
`process_start` launching an app).

## Data stored on your machine

The only thing macctl writes for its own purposes is a local **audit log**:

- **Location:** `~/Library/Logs/macctl/audit.jsonl`, configurable via
  `MACCTL_AUDIT_LOG`.
- **Contents:** one JSON line per tool call — timestamp, tool name, outcome,
  duration, error code (if any), and the arguments passed.
- **Redaction:** argument values are inspected structurally before being
  written, independent of their key name — any string that looks like
  base64-encoded binary (screenshot/clipboard image payloads, long
  base64-encoded file content, etc.) or that exceeds 500 characters is
  replaced with a `[redacted N chars]` placeholder, and arrays longer than 50
  entries are collapsed to `[redacted array of N]`. This is a best-effort
  safety net, not a guarantee that no sensitive value is ever short enough to
  slip through — treat the audit log itself as sensitive.
- **Retention:** the file is append-only and never rotated or uploaded by
  macctl. Delete it at any time; macctl recreates it as needed.
- **Disabling:** set `MACCTL_AUDIT_DISABLED=1` (or `true`).

Screenshots and clipboard image data are held in memory only long enough to
encode and return them to the MCP client. They are never written to disk by
macctl.

## TCC permissions

macctl's native capabilities (accessibility tree, input synthesis, screen
capture, some file locations) are gated by macOS's own privacy framework
(TCC — Transparency, Consent, and Control), not by macctl. Concretely:

- **Accessibility** — required for window management, input synthesis, and
  the `ax_*` tools.
- **Screen Recording** — required for `capture`, `capture_region`,
  `capture_window`, and `list_capturable_windows`.
- **Full Disk Access** — may be required for file operations outside your
  home directory's user-visible folders.

These grants are made by **you**, in System Settings → Privacy & Security,
attached to the application that launches macctl (Claude Desktop, Terminal,
iTerm2, VS Code, etc.) — never to macctl or Node directly, and never silently.
You can review, and revoke, every grant at any time in System Settings. Run
`npx @sitharaj88/macctl doctor` to see the current status of each permission
and which app it is attached to.

## Your controls

- **Permission tiers.** Capabilities are grouped into tiers (`observe`,
  `interact`, `filesystem`, `manage`, `shell`). Tools in a disabled tier are
  never registered with the MCP client, so it cannot see or call them. The
  default (`standard`) profile leaves `manage` and `shell` off.
- **Folder restrictions.** `MACCTL_ALLOWED_PATHS` confines all file access to
  folders you nominate. TCC-sensitive locations (`~/Library/Keychains`,
  `~/.ssh`, `~/Library/Application Support/com.apple.TCC`, and others) are
  refused by default regardless of configuration.
- **Confirmation prompts.** Destructive actions (`window_close`, `file_write`,
  `file_manage`, `control_service`, `process_kill`) require an explicit
  `confirm: true` argument unless you set `MACCTL_CONFIRM_DESTRUCTIVE=0`.
- **No silent privilege escalation.** macctl never invokes `sudo` on your
  behalf. Actions that would require elevated privileges (e.g. controlling a
  system-domain `LaunchDaemon`) are refused with a `PRIVILEGE_REQUIRED` error
  instead.
- **Uninstalling.** Removing macctl (and revoking its TCC grants in System
  Settings) removes all of its access. Delete
  `~/Library/Logs/macctl/audit.jsonl` to remove its only locally stored data.

## Children

This software is not directed at children and collects no personal
information.

## Changes

Material changes to this policy will be published in this file, with the date
at the top updated, in the project repository.

## Contact

Sitharaj Seenivasan — sitharaj.info@gmail.com
Issues: https://github.com/sitharaj88/macctl/issues
