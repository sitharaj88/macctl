import ApplicationServices
import AppKit
import CoreGraphics
import Foundation

// MARK: - Private AXUIElement <-> CGWindowID bridge
//
// There is no public API to go from an AXUIElement window to its CGWindowID. `_AXUIElementGetWindow`
// is a private symbol that every mainstream macOS window-management tool (Hammerspoon, Rectangle,
// yabai, ...) relies on for exactly this; it has been stable across many macOS releases. We resolve
// it via dlsym so a future removal degrades to the frame/title heuristic below instead of crashing.
private typealias AXUIElementGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

private let axUIElementGetWindowPtr: AXUIElementGetWindowFn? = {
    guard let handle = dlopen(nil, RTLD_NOW) else { return nil }
    guard let sym = dlsym(handle, "_AXUIElementGetWindow") else { return nil }
    return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
}()

private func windowId(of element: AXUIElement) -> CGWindowID? {
    guard let fn = axUIElementGetWindowPtr else { return nil }
    var wid: CGWindowID = 0
    let err = fn(element, &wid)
    return err == .success ? wid : nil
}

// MARK: - Joined window info

struct JoinedWindow {
    let windowId: CGWindowID
    let pid: pid_t
    let appName: String
    let bundleId: String?
    let title: String
    let frame: CGRect
    let layer: Int
    let isOnScreen: Bool
    let axElement: AXUIElement?
    let minimized: Bool
}

/// Join CGWindowListCopyWindowInfo (stable ids + geometry for every on-screen window, no per-app
/// AX round trip needed) with each owning app's AXUIElement windows (titles/refs/minimized state).
/// This is the single source of truth other window.* handlers resolve against.
func listWindowsJoined() throws -> [JoinedWindow] {
    try requireAccessibility()

    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }

    var axWindowsByPid: [pid_t: [AXUIElement]] = [:]

    var results: [JoinedWindow] = []
    for entry in rawList {
        guard
            let windowNumber = entry[kCGWindowNumber as String] as? Int,
            let ownerPid = entry[kCGWindowOwnerPID as String] as? Int,
            let boundsDict = entry[kCGWindowBounds as String] as? [String: CGFloat]
        else { continue }

        let pid = pid_t(ownerPid)
        let cgWindowId = CGWindowID(windowNumber)
        let appName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
        let cgTitle = (entry[kCGWindowName as String] as? String) ?? ""
        let layer = (entry[kCGWindowLayer as String] as? Int) ?? 0
        let isOnScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? true
        let frame = CGRect(
            x: boundsDict["X"] ?? 0, y: boundsDict["Y"] ?? 0,
            width: boundsDict["Width"] ?? 0, height: boundsDict["Height"] ?? 0
        )

        if axWindowsByPid[pid] == nil {
            let appElement = AXUIElementCreateApplication(pid)
            axWindowsByPid[pid] = (axAttribute(appElement, kAXWindowsAttribute) as? [AXUIElement]) ?? []
        }
        let candidates = axWindowsByPid[pid] ?? []

        var matchedElement: AXUIElement?
        // Primary: private API window-id bridge, exact match.
        for candidate in candidates {
            if let wid = windowId(of: candidate), wid == cgWindowId {
                matchedElement = candidate
                break
            }
        }
        // Fallback: frame equality (rounded, since AX/CG geometry can differ by sub-pixel rounding).
        if matchedElement == nil {
            for candidate in candidates {
                if let candidateFrame = axFrame(candidate), framesRoughlyEqual(candidateFrame, frame) {
                    matchedElement = candidate
                    break
                }
            }
        }
        // Last resort: title equality when exactly one candidate has that title.
        if matchedElement == nil, !cgTitle.isEmpty {
            let titleMatches = candidates.filter { titleOf($0) == cgTitle }
            if titleMatches.count == 1 {
                matchedElement = titleMatches.first
            }
        }

        let title = matchedElement.map(titleOf).flatMap { $0.isEmpty ? nil : $0 } ?? cgTitle
        let minimized = matchedElement.flatMap { axBool($0, kAXMinimizedAttribute) } ?? false
        let bundleId = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier

        results.append(JoinedWindow(
            windowId: cgWindowId, pid: pid, appName: appName, bundleId: bundleId, title: title,
            frame: frame, layer: layer, isOnScreen: isOnScreen, axElement: matchedElement, minimized: minimized
        ))
    }
    return results
}

private func framesRoughlyEqual(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.origin.x - b.origin.x) < 2 && abs(a.origin.y - b.origin.y) < 2
        && abs(a.size.width - b.size.width) < 2 && abs(a.size.height - b.size.height) < 2
}

/// Resolve the live AXUIElement for a (pid, windowId) pair. Used by window.* handlers and by
/// ax.snapshot/ax.find when scoped to a specific window rather than a whole app.
func resolveWindowElement(pid: pid_t, windowId targetId: CGWindowID) throws -> AXUIElement {
    let joined = try listWindowsJoined()
    guard let match = joined.first(where: { $0.pid == pid && $0.windowId == targetId }) else {
        throw RPCError(code: "NOT_FOUND", message: "Window \(targetId) for pid \(pid) was not found (it may have closed).")
    }
    guard let element = match.axElement else {
        throw RPCError(
            code: "NOT_FOUND",
            message: "Window \(targetId) for pid \(pid) has no accessible reference (the owning app may not expose AX for this window)."
        )
    }
    return element
}

private func windowJSON(_ w: JoinedWindow) -> JSONValue {
    [
        "windowId": .number(Double(w.windowId)),
        "pid": .number(Double(w.pid)),
        "appName": .string(w.appName),
        "bundleId": w.bundleId.map { JSONValue.string($0) } ?? .null,
        "title": .string(w.title),
        "frame": rectJSON(w.frame),
        "layer": .number(Double(w.layer)),
        "isOnScreen": .bool(w.isOnScreen),
        "minimized": .bool(w.minimized),
        "hasAccessibleRef": .bool(w.axElement != nil),
    ]
}

// MARK: - Desktop info

private func systemAppearanceIsDark() -> Bool {
    UserDefaults.standard.string(forKey: "AppleInterfaceStyle")?.caseInsensitiveCompare("dark") == .orderedSame
}

private func screenJSON(_ screen: NSScreen) -> JSONValue {
    let number = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    return [
        "displayId": .number(Double(number)),
        "frame": rectJSON(screen.frame),
        "visibleFrame": rectJSON(screen.visibleFrame),
        "backingScaleFactor": .number(Double(screen.backingScaleFactor)),
        "name": .string(screen.localizedName),
        "isMain": .bool(screen == NSScreen.main),
    ]
}

/// Find the NSScreen containing (or nearest to) a given global point, for maximize/frame math.
func screenContaining(_ point: CGPoint) -> NSScreen? {
    NSScreen.screens.first { $0.frame.contains(point) } ?? NSScreen.main
}

// MARK: - RPC handlers

func registerWindowHandlers(_ handlers: inout [String: RPCHandler]) {
    handlers["window.list"] = { _ in
        let joined = try listWindowsJoined()
        return ["windows": .array(joined.map(windowJSON))]
    }

    handlers["window.getActive"] = { _ in
        try requireAccessibility()
        guard let app = NSWorkspace.shared.frontmostApplication else {
            throw RPCError(code: "NOT_FOUND", message: "No frontmost application.")
        }
        let pid = app.processIdentifier
        let appElement = AXUIElementCreateApplication(pid)
        guard let focusedRaw = axAttribute(appElement, kAXFocusedWindowAttribute) else {
            return [
                "pid": .number(Double(pid)),
                "appName": .string(app.localizedName ?? ""),
                "bundleId": app.bundleIdentifier.map { JSONValue.string($0) } ?? .null,
                "window": .null,
            ]
        }
        guard CFGetTypeID(focusedRaw) == AXUIElementGetTypeID() else {
            throw RPCError(code: "INTERNAL", message: "Unexpected AX type for focused window.")
        }
        let focusedElement = focusedRaw as! AXUIElement
        let wid = windowId(of: focusedElement)
        var windowObj: JSONValue = .null
        if let wid = wid, let joined = try? listWindowsJoined().first(where: { $0.pid == pid && $0.windowId == wid }) {
            windowObj = windowJSON(joined)
        } else {
            var obj: [String: JSONValue] = [
                "windowId": wid.map { JSONValue.number(Double($0)) } ?? .null,
                "pid": .number(Double(pid)),
                "title": .string(titleOf(focusedElement)),
                "minimized": .bool(axBool(focusedElement, kAXMinimizedAttribute) ?? false),
            ]
            if let frame = axFrame(focusedElement) { obj["frame"] = rectJSON(frame) }
            windowObj = .object(obj)
        }
        return [
            "pid": .number(Double(pid)),
            "appName": .string(app.localizedName ?? ""),
            "bundleId": app.bundleIdentifier.map { JSONValue.string($0) } ?? .null,
            "window": windowObj,
        ]
    }

    handlers["window.getDesktopInfo"] = { _ in
        let cursor = CGEvent(source: nil)?.location ?? .zero
        return [
            "screens": .array(NSScreen.screens.map(screenJSON)),
            "appearance": .string(systemAppearanceIsDark() ? "dark" : "light"),
            "cursor": pointJSON(cursor),
        ]
    }

    handlers["window.focus"] = { params in
        try requireAccessibility()
        let (pid, wid) = try requirePidWindowId(params)
        let element = try resolveWindowElement(pid: pid, windowId: wid)
        let app = NSRunningApplication(processIdentifier: pid)
        _ = app?.activate()
        axPerformAction(element, kAXRaiseAction)
        return ["focused": .bool(true)]
    }

    handlers["window.setState"] = { params in
        try requireAccessibility()
        let (pid, wid) = try requirePidWindowId(params)
        guard let state = params?["state"]?.stringValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "window.setState requires a 'state' string param.")
        }
        let element = try resolveWindowElement(pid: pid, windowId: wid)
        let app = NSRunningApplication(processIdentifier: pid)

        switch state {
        case "minimize":
            _ = axSetBool(element, kAXMinimizedAttribute, true)
        case "restore":
            _ = axSetBool(element, kAXMinimizedAttribute, false)
        case "maximize":
            if let zoomButtonRaw = axAttribute(element, kAXZoomButtonAttribute), CFGetTypeID(zoomButtonRaw) == AXUIElementGetTypeID() {
                axPerformAction(zoomButtonRaw as! AXUIElement, kAXPressAction)
            } else {
                let target = screenContaining(axFrame(element)?.origin ?? .zero)?.visibleFrame ?? .zero
                _ = axSetPoint(element, kAXPositionAttribute, target.origin)
                _ = axSetSize(element, kAXSizeAttribute, target.size)
            }
        case "fullscreen":
            guard axIsSettable(element, "AXFullScreen") else {
                throw RPCError(code: "INTERNAL", message: "This window does not support programmatic fullscreen (AXFullScreen is not settable).")
            }
            _ = axSetBool(element, "AXFullScreen", true)
        case "hide":
            _ = app?.hide()
        case "show":
            _ = app?.unhide()
            _ = app?.activate()
        default:
            throw RPCError(
                code: "INVALID_ARGUMENT",
                message: "Unknown state \"\(state)\". Expected one of: minimize, restore, maximize, fullscreen, hide, show."
            )
        }

        Thread.sleep(forTimeInterval: 0.05)
        return [
            "state": .string(state),
            "minimized": .bool(axBool(element, kAXMinimizedAttribute) ?? false),
            "frame": axFrame(element).map(rectJSON) ?? .null,
        ]
    }

    handlers["window.move"] = { params in
        try requireAccessibility()
        let (pid, wid) = try requirePidWindowId(params)
        let element = try resolveWindowElement(pid: pid, windowId: wid)

        let x = params?["x"]?.doubleValue
        let y = params?["y"]?.doubleValue
        let width = params?["width"]?.doubleValue
        let height = params?["height"]?.doubleValue

        if let x = x, let y = y {
            _ = axSetPoint(element, kAXPositionAttribute, CGPoint(x: x, y: y))
        }
        if let width = width, let height = height {
            _ = axSetSize(element, kAXSizeAttribute, CGSize(width: width, height: height))
        }

        let finalFrame = axFrame(element)
        return [
            "requested": [
                "x": x.map { JSONValue.number($0) } ?? .null,
                "y": y.map { JSONValue.number($0) } ?? .null,
                "width": width.map { JSONValue.number($0) } ?? .null,
                "height": height.map { JSONValue.number($0) } ?? .null,
            ],
            "frame": finalFrame.map(rectJSON) ?? .null,
        ]
    }

    handlers["window.close"] = { params in
        try requireAccessibility()
        let (pid, wid) = try requirePidWindowId(params)
        let element = try resolveWindowElement(pid: pid, windowId: wid)

        guard let closeButtonRaw = axAttribute(element, kAXCloseButtonAttribute),
              CFGetTypeID(closeButtonRaw) == AXUIElementGetTypeID()
        else {
            throw RPCError(code: "NOT_FOUND", message: "This window has no AXCloseButton (it may not be closable).")
        }
        let closeButton = closeButtonRaw as! AXUIElement
        let err = axPerformAction(closeButton, kAXPressAction)
        guard err == .success else {
            throw RPCError(code: "INTERNAL", message: "AXUIElementPerformAction(AXPress) on the close button failed with AXError \(err.rawValue).")
        }

        Thread.sleep(forTimeInterval: 0.15)
        let stillPresent = (try? listWindowsJoined().contains { $0.pid == pid && $0.windowId == wid }) ?? true
        return ["closed": .bool(true), "verifiedClosed": .bool(!stillPresent)]
    }
}

private func requirePidWindowId(_ params: JSONValue?) throws -> (pid_t, CGWindowID) {
    guard let pidNum = params?["pid"]?.doubleValue, let widNum = params?["windowId"]?.doubleValue else {
        throw RPCError(code: "INVALID_ARGUMENT", message: "This method requires integer 'pid' and 'windowId' params.")
    }
    return (pid_t(pidNum), CGWindowID(widNum))
}
