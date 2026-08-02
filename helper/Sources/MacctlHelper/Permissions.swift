import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

enum PermissionState: String {
    case granted
    case denied
    case indeterminate
}

private func jsonValue(for state: PermissionState) -> JSONValue {
    .string(state.rawValue)
}

// MARK: - Responsible-app detection

/// Walk the parent-process chain until an ancestor whose executable path lives inside a
/// `.app` bundle is found — that is the app TCC permission grants attach to (Terminal,
/// iTerm2, Claude Desktop, ...), not this helper binary. Falls back to the immediate
/// parent's process name (typically the terminal / MCP client host) if no `.app` is found.
func findResponsibleApp() -> String {
    var pid = getpid()
    var visited = Set<pid_t>()

    while pid > 1, !visited.contains(pid) {
        visited.insert(pid)
        if let path = executablePath(forPid: pid), let appName = appName(fromExecutablePath: path) {
            return appName
        }
        guard let parent = parentPid(of: pid), parent != pid, parent > 0 else { break }
        pid = parent
    }

    if let path = executablePath(forPid: getppid()) {
        return (path as NSString).lastPathComponent
    }
    return "the calling application"
}

private func appName(fromExecutablePath path: String) -> String? {
    guard let appRange = path.range(of: ".app/") else { return nil }
    let appPath = String(path[..<appRange.upperBound])
    let bundleFileName = (appPath as NSString).lastPathComponent // "Terminal.app"
    guard bundleFileName.hasSuffix(".app") else { return bundleFileName }
    return String(bundleFileName.dropLast(4))
}

private func parentPid(of pid: pid_t) -> pid_t? {
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    let result = sysctl(&mib, u_int(mib.count), &info, &size, nil, 0)
    guard result == 0 else { return nil }
    return info.kp_eproc.e_ppid
}

/// 4 * MAXPATHLEN (MAXPATHLEN == 1024), matching <sys/proc_info.h>'s PROC_PIDPATHINFO_MAXSIZE —
/// that macro itself isn't importable into Swift, so the value is inlined here.
private let procPidPathInfoMaxSize = 4 * 1024

private func executablePath(forPid pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: procPidPathInfoMaxSize)
    let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
    guard length > 0 else { return nil }
    return String(cString: buffer)
}

// MARK: - Accessibility

/// Silent check by default; pass `prompt: true` to trigger the system Accessibility grant dialog
/// (only shows once per app until the grant is revoked — repeated calls after that are silent).
func checkAccessibility(prompt: Bool) -> PermissionState {
    let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue()
    let options = [promptKey: prompt] as CFDictionary
    let trusted = AXIsProcessTrustedWithOptions(options)
    return trusted ? .granted : .denied
}

// MARK: - Screen Recording

func checkScreenRecording(prompt: Bool) -> PermissionState {
    if prompt {
        // Triggers the system prompt on first call when the permission is undetermined;
        // otherwise just returns the current state, same as the preflight call.
        return CGRequestScreenCaptureAccess() ? .granted : .denied
    }
    return CGPreflightScreenCaptureAccess() ? .granted : .denied
}

// MARK: - Full Disk Access (heuristic)

/// There is no public API to query Full Disk Access directly. We probe a couple of
/// TCC-protected directories: a successful directory listing means FDA is granted,
/// a permission-denied error means it's not, and "doesn't exist" is inconclusive
/// (try the next probe; report indeterminate if every probe is inconclusive).
func checkFullDiskAccess() -> PermissionState {
    let home = FileManager.default.homeDirectoryForCurrentUser
    let probePaths = [
        home.appendingPathComponent("Library/Safari"),
        home.appendingPathComponent("Library/Mail"),
    ]

    for path in probePaths {
        guard FileManager.default.fileExists(atPath: path.path) else { continue }
        do {
            _ = try FileManager.default.contentsOfDirectory(atPath: path.path)
            return .granted
        } catch {
            if isPermissionDenied(error) {
                return .denied
            }
            continue
        }
    }
    return .indeterminate
}

private func isPermissionDenied(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain, nsError.code == NSFileReadNoPermissionError {
        return true
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError, underlying.code == Int(EPERM) {
        return true
    }
    return nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(EPERM)
}

// MARK: - RPC handlers

private func statusPayload() -> JSONValue {
    [
        "responsibleApp": .string(findResponsibleApp()),
        "accessibility": jsonValue(for: checkAccessibility(prompt: false)),
        "screenRecording": jsonValue(for: checkScreenRecording(prompt: false)),
        "fullDiskAccess": jsonValue(for: checkFullDiskAccess()),
    ]
}

/// Throw a structured PERMISSION_MISSING error (matching src/native/helper.ts's mapHelperError)
/// unless Accessibility is currently trusted. Call this at the top of every AX/input/window method
/// before touching AXUIElement or CGEvent APIs.
func requireAccessibility() throws {
    guard checkAccessibility(prompt: false) == .granted else {
        throw RPCError(
            code: "PERMISSION_MISSING",
            message: "Accessibility permission is required for this operation.",
            permission: "accessibility",
            app: findResponsibleApp()
        )
    }
}

/// Throw a structured PERMISSION_MISSING error unless Screen Recording is currently granted.
/// Call this before any ScreenCaptureKit / CGWindowListCopyWindowInfo-title access.
func requireScreenRecording() throws {
    guard checkScreenRecording(prompt: false) == .granted else {
        throw RPCError(
            code: "PERMISSION_MISSING",
            message: "Screen Recording permission is required for this operation.",
            permission: "screen_recording",
            app: findResponsibleApp()
        )
    }
}

func registerPermissionsHandlers(_ handlers: inout [String: RPCHandler]) {
    handlers["permissions.status"] = { _ in
        statusPayload()
    }

    handlers["permissions.request"] = { params in
        guard let which = params?["which"]?.stringValue else {
            throw RPCError(
                code: "INVALID_ARGUMENT",
                message: "permissions.request requires a 'which' string param: 'accessibility' or 'screen_recording'."
            )
        }
        switch which {
        case "accessibility":
            _ = checkAccessibility(prompt: true)
        case "screen_recording":
            _ = checkScreenRecording(prompt: true)
        default:
            throw RPCError(
                code: "INVALID_ARGUMENT",
                message: "Unknown permission '\(which)'. Expected 'accessibility' or 'screen_recording' " +
                    "(Full Disk Access has no programmatic prompt; grant it manually in System Settings)."
            )
        }
        return statusPayload()
    }
}
