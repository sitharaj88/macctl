import ApplicationServices
import AppKit
import CoreGraphics
import Foundation

// MARK: - Shared AX utilities (also used by WindowsMgmt.swift, Input.swift's setValue fallback)

func rectJSON(_ r: CGRect) -> JSONValue {
    ["x": .number(r.origin.x), "y": .number(r.origin.y), "width": .number(r.size.width), "height": .number(r.size.height)]
}

func pointJSON(_ p: CGPoint) -> JSONValue {
    ["x": .number(p.x), "y": .number(p.y)]
}

/// Read an arbitrary AX attribute, returning nil on any failure (missing attribute, stale element, etc).
func axAttribute(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    guard err == .success else { return nil }
    return value
}

func axString(_ element: AXUIElement, _ attribute: String) -> String? {
    axAttribute(element, attribute) as? String
}

func axBool(_ element: AXUIElement, _ attribute: String) -> Bool? {
    (axAttribute(element, attribute) as? NSNumber)?.boolValue
}

func axPoint(_ element: AXUIElement, _ attribute: String) -> CGPoint? {
    guard let raw = axAttribute(element, attribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let axValue = raw as! AXValue
    guard AXValueGetType(axValue) == .cgPoint else { return nil }
    var point = CGPoint.zero
    guard AXValueGetValue(axValue, .cgPoint, &point) else { return nil }
    return point
}

func axSize(_ element: AXUIElement, _ attribute: String) -> CGSize? {
    guard let raw = axAttribute(element, attribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let axValue = raw as! AXValue
    guard AXValueGetType(axValue) == .cgSize else { return nil }
    var size = CGSize.zero
    guard AXValueGetValue(axValue, .cgSize, &size) else { return nil }
    return size
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let origin = axPoint(element, kAXPositionAttribute) else { return nil }
    guard let size = axSize(element, kAXSizeAttribute) else { return nil }
    return CGRect(origin: origin, size: size)
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    (axAttribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

@discardableResult
func axSetPoint(_ element: AXUIElement, _ attribute: String, _ point: CGPoint) -> Bool {
    var mutablePoint = point
    guard let axValue = AXValueCreate(.cgPoint, &mutablePoint) else { return false }
    return AXUIElementSetAttributeValue(element, attribute as CFString, axValue) == .success
}

@discardableResult
func axSetSize(_ element: AXUIElement, _ attribute: String, _ size: CGSize) -> Bool {
    var mutableSize = size
    guard let axValue = AXValueCreate(.cgSize, &mutableSize) else { return false }
    return AXUIElementSetAttributeValue(element, attribute as CFString, axValue) == .success
}

@discardableResult
func axSetBool(_ element: AXUIElement, _ attribute: String, _ value: Bool) -> Bool {
    AXUIElementSetAttributeValue(element, attribute as CFString, value as CFBoolean) == .success
}

@discardableResult
func axSetString(_ element: AXUIElement, _ attribute: String, _ value: String) -> Bool {
    AXUIElementSetAttributeValue(element, attribute as CFString, value as CFString) == .success
}

func axIsSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
    var settable: DarwinBoolean = false
    let err = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
    return err == .success && settable.boolValue
}

func axActionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    let err = AXUIElementCopyActionNames(element, &names)
    guard err == .success, let array = names as? [String] else { return [] }
    return array
}

@discardableResult
func axPerformAction(_ element: AXUIElement, _ action: String) -> AXError {
    AXUIElementPerformAction(element, action as CFString)
}

/// Enable the "manual accessibility" opt-in some Electron/Chromium apps require before they
/// expose a real AX tree at all. Best-effort: many apps don't define this attribute, which is fine.
func enableManualAccessibility(forPid pid: pid_t) {
    let appElement = AXUIElementCreateApplication(pid)
    _ = axSetBool(appElement, "AXManualAccessibility", true)
}

func roleOf(_ element: AXUIElement) -> String {
    axString(element, kAXRoleAttribute) ?? ""
}

func titleOf(_ element: AXUIElement) -> String {
    axString(element, kAXTitleAttribute) ?? axString(element, kAXValueAttribute) ?? ""
}

// MARK: - Element reference cache
//
// AXUIElement values cannot cross the RPC boundary, so the helper hands back an opaque string
// token for every element a snapshot/find call visits, and looks the real AXUIElement back up
// from this cache on invoke/setValue. Tokens are fingerprinted with role+title captured at
// registration time; resolution re-checks the live role+title still match so a stale token
// (element destroyed, or a totally different element that happens to reuse the same memory)
// fails honestly with NOT_FOUND instead of silently acting on the wrong thing.
struct AXElementEntry {
    let element: AXUIElement
    let pid: pid_t
    let role: String
    let title: String
}

private var axElementRegistry: [String: AXElementEntry] = [:]
private var axElementCounter: Int = 0

@discardableResult
func registerAxElement(_ element: AXUIElement, pid: pid_t) -> String {
    axElementCounter += 1
    let token = "ax_\(axElementCounter)_\(UUID().uuidString.prefix(8))"
    axElementRegistry[token] = AXElementEntry(element: element, pid: pid, role: roleOf(element), title: titleOf(element))
    return token
}

func resolveAxElement(_ token: String) throws -> AXElementEntry {
    guard let entry = axElementRegistry[token] else {
        throw RPCError(code: "NOT_FOUND", message: "Unknown or expired element reference \"\(token)\".")
    }
    // Re-verify liveness + fingerprint: a stale/destroyed AXUIElement fails attribute reads outright,
    // and a role/title mismatch means the underlying object identity has drifted since registration.
    let currentRole = roleOf(entry.element)
    let currentTitle = titleOf(entry.element)
    guard currentRole == entry.role, currentTitle == entry.title else {
        axElementRegistry.removeValue(forKey: token)
        throw RPCError(
            code: "NOT_FOUND",
            message: "Element reference \"\(token)\" is stale (the underlying UI element changed or no longer exists)."
        )
    }
    return entry
}

// MARK: - Tree walking

private struct AXNodeJSON {
    var value: JSONValue
    var count: Int
}

private func buildNode(_ element: AXUIElement, pid: pid_t, depth: Int, maxDepth: Int, budget: inout Int) -> AXNodeJSON {
    let token = registerAxElement(element, pid: pid)
    let role = axString(element, kAXRoleAttribute) ?? ""
    let subrole = axString(element, kAXSubroleAttribute) ?? ""
    let title = axString(element, kAXTitleAttribute) ?? ""
    let valueStr = describeValue(axAttribute(element, kAXValueAttribute))
    let description = axString(element, kAXDescriptionAttribute) ?? ""
    let identifier = axString(element, "AXIdentifier") ?? ""
    let enabled = axBool(element, kAXEnabledAttribute) ?? true
    let frame = axFrame(element)

    var childrenJSON: [JSONValue] = []
    var nodeCount = 1
    if depth < maxDepth && budget > 0 {
        for child in axChildren(element) {
            if budget <= 0 { break }
            let built = buildNode(child, pid: pid, depth: depth + 1, maxDepth: maxDepth, budget: &budget)
            childrenJSON.append(built.value)
            nodeCount += built.count
        }
    }
    budget -= 1

    var obj: [String: JSONValue] = [
        "ref": .string(token),
        "role": .string(role),
        "subrole": .string(subrole),
        "title": .string(title),
        "value": .string(valueStr),
        "description": .string(description),
        "identifier": .string(identifier),
        "enabled": .bool(enabled),
        "children": .array(childrenJSON),
    ]
    if let frame = frame {
        obj["frame"] = rectJSON(frame)
    }
    return AXNodeJSON(value: .object(obj), count: nodeCount)
}

private func describeValue(_ raw: CFTypeRef?) -> String {
    guard let raw = raw else { return "" }
    if let s = raw as? String { return s }
    if let n = raw as? NSNumber { return n.stringValue }
    return ""
}

/// Resolve the root element for a snapshot/find call: either the AX window matching
/// pid+windowId (via WindowsMgmt.swift's resolver) or the whole application element.
func resolveAxRoot(pid: pid_t, windowId: Int?) throws -> AXUIElement {
    if let windowId = windowId {
        return try resolveWindowElement(pid: pid, windowId: CGWindowID(windowId))
    }
    return AXUIElementCreateApplication(pid)
}

// MARK: - ax.find matching

private func matches(_ element: AXUIElement, role: String?, titleContains: String?, identifier: String?, valueContains: String?) -> Bool {
    if let role = role, roleOf(element).caseInsensitiveCompare(role) != .orderedSame {
        return false
    }
    if let titleContains = titleContains {
        let title = titleOf(element)
        if !title.localizedCaseInsensitiveContains(titleContains) { return false }
    }
    if let identifier = identifier {
        let id = axString(element, "AXIdentifier") ?? ""
        if id != identifier { return false }
    }
    if let valueContains = valueContains {
        let value = describeValue(axAttribute(element, kAXValueAttribute))
        if !value.localizedCaseInsensitiveContains(valueContains) { return false }
    }
    return true
}

private func findMatches(
    root: AXUIElement, pid: pid_t, role: String?, titleContains: String?, identifier: String?, valueContains: String?,
    maxDepth: Int, maxResults: Int
) -> [JSONValue] {
    var results: [JSONValue] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var visited = 0
    let visitCap = 5000

    while !queue.isEmpty, results.count < maxResults, visited < visitCap {
        let (element, depth) = queue.removeFirst()
        visited += 1

        if matches(element, role: role, titleContains: titleContains, identifier: identifier, valueContains: valueContains) {
            let token = registerAxElement(element, pid: pid)
            var obj: [String: JSONValue] = [
                "ref": .string(token),
                "role": .string(roleOf(element)),
                "title": .string(titleOf(element)),
                "identifier": .string(axString(element, "AXIdentifier") ?? ""),
            ]
            if let frame = axFrame(element) {
                obj["frame"] = rectJSON(frame)
            }
            results.append(.object(obj))
        }

        if depth < maxDepth {
            for child in axChildren(element) {
                queue.append((child, depth + 1))
            }
        }
    }
    return results
}

// MARK: - RPC handlers

func registerAXHandlers(_ handlers: inout [String: RPCHandler]) {
    handlers["ax.snapshot"] = { params in
        try requireAccessibility()
        guard let pidNum = params?["pid"]?.doubleValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "ax.snapshot requires an integer 'pid' param.")
        }
        let pid = pid_t(pidNum)
        let windowId = params?["windowId"]?.doubleValue.map { Int($0) }
        let maxDepth = params?["maxDepth"]?.doubleValue.map { Int($0) } ?? 20
        let maxNodes = params?["maxNodes"]?.doubleValue.map { Int($0) } ?? 500

        enableManualAccessibility(forPid: pid)
        let root: AXUIElement
        do {
            root = try resolveAxRoot(pid: pid, windowId: windowId)
        } catch let e as RPCError {
            throw e
        } catch {
            throw RPCError(code: "NOT_FOUND", message: "Could not resolve accessibility root: \(error)")
        }

        var budget = maxNodes
        let built = buildNode(root, pid: pid, depth: 0, maxDepth: maxDepth, budget: &budget)
        return [
            "tree": built.value,
            "nodeCount": .number(Double(built.count)),
            "truncated": .bool(budget <= 0),
        ]
    }

    handlers["ax.find"] = { params in
        try requireAccessibility()
        guard let pidNum = params?["pid"]?.doubleValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "ax.find requires an integer 'pid' param.")
        }
        let pid = pid_t(pidNum)
        let windowId = params?["windowId"]?.doubleValue.map { Int($0) }
        let role = params?["role"]?.stringValue
        let titleContains = params?["titleContains"]?.stringValue
        let identifier = params?["identifier"]?.stringValue
        let valueContains = params?["valueContains"]?.stringValue
        let maxDepth = params?["maxDepth"]?.doubleValue.map { Int($0) } ?? 25
        let maxResults = params?["maxResults"]?.doubleValue.map { Int($0) } ?? 50

        enableManualAccessibility(forPid: pid)
        let root = try resolveAxRoot(pid: pid, windowId: windowId)
        let results = findMatches(
            root: root, pid: pid, role: role, titleContains: titleContains, identifier: identifier, valueContains: valueContains,
            maxDepth: maxDepth, maxResults: maxResults
        )
        return ["elements": .array(results), "count": .number(Double(results.count))]
    }

    handlers["ax.invoke"] = { params in
        try requireAccessibility()
        guard let ref = params?["ref"]?.stringValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "ax.invoke requires a 'ref' string param.")
        }
        let action = params?["action"]?.stringValue ?? kAXPressAction
        let entry = try resolveAxElement(ref)

        let available = axActionNames(entry.element)
        guard available.contains(action) else {
            throw RPCError(
                code: "INVALID_ARGUMENT",
                message: "Action \"\(action)\" is not available on this element. Available actions: \(available.joined(separator: ", "))."
            )
        }
        let err = axPerformAction(entry.element, action)
        guard err == .success else {
            throw RPCError(code: "INTERNAL", message: "AXUIElementPerformAction failed with AXError \(err.rawValue).")
        }
        return ["performed": .bool(true), "action": .string(action)]
    }

    handlers["ax.setValue"] = { params in
        try requireAccessibility()
        guard let ref = params?["ref"]?.stringValue, let value = params?["value"]?.stringValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "ax.setValue requires 'ref' and 'value' string params.")
        }
        let entry = try resolveAxElement(ref)
        let element = entry.element

        if axIsSettable(element, kAXValueAttribute) {
            let ok = axSetString(element, kAXValueAttribute, value)
            let finalValue = describeValue(axAttribute(element, kAXValueAttribute))
            return ["method": .string("direct"), "verified": .bool(ok && finalValue == value), "value": .string(finalValue)]
        }

        // Fallback: focus the element, select-all, type the replacement text, then re-read.
        _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, true as CFBoolean)
        try synthesizeSelectAllAndType(value)
        let finalValue = describeValue(axAttribute(element, kAXValueAttribute))
        return ["method": .string("focus-type-fallback"), "verified": .bool(finalValue == value), "value": .string(finalValue)]
    }
}
