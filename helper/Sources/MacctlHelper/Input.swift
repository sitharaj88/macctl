import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - US ANSI virtual keycode table
//
// CGEvent key codes are physical-position keycodes, not characters — there is no public API to
// go from an arbitrary Unicode string to a keycode (that's what CGEventKeyboardSetUnicodeString
// sidesteps for `input.type`). For `input.press_keys` / `input.key_hold` chords we need actual
// keycodes for named keys, so this table hardcodes the well-known US layout virtual keycodes
// (identical to Carbon's kVK_* constants) rather than depending on the Carbon framework.
let keyCodeTable: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "equal": 24, "9": 25, "7": 26,
    "minus": 27, "8": 28, "0": 29, "rightbracket": 30, "o": 31, "u": 32, "leftbracket": 33,
    "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "quote": 39, "k": 40,
    "semicolon": 41, "backslash": 42, "comma": 43, "slash": 44, "n": 45, "m": 46, "period": 47,
    "tab": 48, "space": 49, "grave": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "command": 55, "cmd": 55, "rightcommand": 54, "shift": 56, "capslock": 57, "option": 58, "alt": 58,
    "control": 59, "ctrl": 59, "rightshift": 60, "rightoption": 61, "rightalt": 61, "rightcontrol": 62,
    "rightctrl": 62, "function": 63, "fn": 63,
    "f17": 64, "volumeup": 72, "volumedown": 73, "mute": 74, "f18": 79, "f19": 80, "f20": 90,
    "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f13": 105,
    "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113, "help": 114, "home": 115,
    "pageup": 116, "forwarddelete": 117, "f4": 118, "end": 119, "f2": 120, "pagedown": 121,
    "f1": 122, "left": 123, "leftarrow": 123, "right": 124, "rightarrow": 124,
    "down": 125, "downarrow": 125, "up": 126, "uparrow": 126,
]

private let modifierNames: Set<String> = ["cmd", "command", "shift", "alt", "option", "ctrl", "control", "fn", "function"]

private func flagFor(_ name: String) -> CGEventFlags {
    switch name {
    case "cmd", "command": return .maskCommand
    case "shift": return .maskShift
    case "alt", "option": return .maskAlternate
    case "ctrl", "control": return .maskControl
    case "fn", "function": return .maskSecondaryFn
    default: return []
    }
}

/// Parse a chord string like "cmd+shift+4" into (modifier keycodes in order, main keycode, combined flags).
func parseChord(_ chord: String) throws -> (modifiers: [CGKeyCode], main: CGKeyCode, flags: CGEventFlags) {
    let parts = chord.lowercased().split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) }
    guard !parts.isEmpty else {
        throw RPCError(code: "INVALID_ARGUMENT", message: "Empty key chord.")
    }
    var modifierKeys: [CGKeyCode] = []
    var flags: CGEventFlags = []
    var mainPart: String?

    for part in parts {
        if modifierNames.contains(part) {
            flags.insert(flagFor(part))
            if let code = keyCodeTable[part] {
                modifierKeys.append(code)
            }
        } else {
            mainPart = part
        }
    }
    guard let mainPart = mainPart, let mainCode = keyCodeTable[mainPart] else {
        throw RPCError(
            code: "INVALID_ARGUMENT",
            message: "Unknown key \"\(mainPart ?? chord)\" in chord \"\(chord)\". Use names like a-z, 0-9, return, tab, space, escape, left/right/up/down, f1-f20."
        )
    }
    return (modifierKeys, mainCode, flags)
}

func postKeyChord(_ chord: String) throws {
    let (modifiers, main, flags) = try parseChord(chord)
    guard let source = CGEventSource(stateID: .hidSystemState) else {
        throw RPCError(code: "INTERNAL", message: "Could not create CGEventSource.")
    }
    for mod in modifiers {
        CGEvent(keyboardEventSource: source, virtualKey: mod, keyDown: true)?.post(tap: .cghidEventTap)
    }
    let down = CGEvent(keyboardEventSource: source, virtualKey: main, keyDown: true)
    down?.flags = flags
    down?.post(tap: .cghidEventTap)
    let up = CGEvent(keyboardEventSource: source, virtualKey: main, keyDown: false)
    up?.flags = flags
    up?.post(tap: .cghidEventTap)
    for mod in modifiers.reversed() {
        CGEvent(keyboardEventSource: source, virtualKey: mod, keyDown: false)?.post(tap: .cghidEventTap)
    }
}

/// Type text by posting one keyDown+keyUp pair per Unicode scalar chunk via
/// CGEventKeyboardSetUnicodeString — layout-independent, unlike keycode-based typing.
func typeUnicodeString(_ text: String) throws {
    guard let source = CGEventSource(stateID: .hidSystemState) else {
        throw RPCError(code: "INTERNAL", message: "Could not create CGEventSource.")
    }
    for scalarView in text.unicodeScalars {
        let utf16 = Array(String(scalarView).utf16)
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true) else { continue }
        down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
        down.post(tap: .cghidEventTap)
        guard let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { continue }
        up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
        up.post(tap: .cghidEventTap)
    }
}

/// Long text (> pasteThreshold) is typed via paste instead of per-character synthesis, which is
/// slow and can drop characters in some apps under load. Every existing pasteboard item is saved
/// and restored afterward so this tool call has no lasting side effect on the user's clipboard.
private let pasteThreshold = 200

func typeViaPaste(_ text: String) throws {
    let pasteboard = NSPasteboard.general
    let savedItems: [[String: Data]] = pasteboard.pasteboardItems?.map { item in
        var byType: [String: Data] = [:]
        for type in item.types {
            if let data = item.data(forType: type) {
                byType[type.rawValue] = data
            }
        }
        return byType
    } ?? []

    pasteboard.clearContents()
    pasteboard.setString(text, forType: .string)

    try postKeyChord("cmd+v")
    // Give the target app a moment to read the pasteboard before we restore it.
    Thread.sleep(forTimeInterval: 0.2)

    pasteboard.clearContents()
    if !savedItems.isEmpty {
        let restoredItems = savedItems.map { byType -> NSPasteboardItem in
            let item = NSPasteboardItem()
            for (typeRaw, data) in byType {
                item.setData(data, forType: NSPasteboard.PasteboardType(typeRaw))
            }
            return item
        }
        pasteboard.writeObjects(restoredItems)
    }
}

func typeText(_ text: String) throws {
    if text.count > pasteThreshold {
        try typeViaPaste(text)
    } else {
        try typeUnicodeString(text)
    }
}

/// Used by AX.swift's ax.setValue fallback: focus is assumed already set on the target element,
/// this just selects all existing content and types the replacement.
func synthesizeSelectAllAndType(_ text: String) throws {
    try postKeyChord("cmd+a")
    Thread.sleep(forTimeInterval: 0.03)
    try typeText(text)
}

// MARK: - Held-key safety net
//
// main.swift's dispatch loop blocks synchronously on `readLine`, so it never spins the main
// RunLoop — a `Timer` scheduled there would simply never fire. GCD's global queue timer
// (`asyncAfter`) has no such dependency, so that's what backs the safety auto-release here.

private var heldKeys: [CGKeyCode: DispatchWorkItem] = [:]
private let heldKeysLock = NSLock()
private let keyHoldSafetyTimeout: TimeInterval = 30

func releaseAllHeldKeys() {
    heldKeysLock.lock()
    let codes = Array(heldKeys.keys)
    for item in heldKeys.values { item.cancel() }
    heldKeys.removeAll()
    heldKeysLock.unlock()
    guard let source = CGEventSource(stateID: .hidSystemState) else { return }
    for code in codes {
        CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap)
    }
}

// MARK: - RPC handlers

func registerInputHandlers(_ handlers: inout [String: RPCHandler]) {
    handlers["input.moveMouse"] = { params in
        try requireAccessibility()
        guard let x = params?["x"]?.doubleValue, let y = params?["y"]?.doubleValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "input.moveMouse requires numeric 'x' and 'y' params.")
        }
        let target = CGPoint(x: x, y: y)
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: target, mouseButton: .left)?.post(tap: .cghidEventTap)
        let finalLoc = CGEvent(source: nil)?.location ?? target
        return ["moved": .bool(true), "location": pointJSON(finalLoc)]
    }

    handlers["input.click"] = { params in
        try requireAccessibility()
        guard let x = params?["x"]?.doubleValue, let y = params?["y"]?.doubleValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "input.click requires numeric 'x' and 'y' params.")
        }
        let point = CGPoint(x: x, y: y)
        let buttonName = params?["button"]?.stringValue ?? "left"
        let clickCount = params?["clickCount"]?.doubleValue.map { Int($0) } ?? 1

        let (downType, upType, button) = try mouseEventTypes(for: buttonName)
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw RPCError(code: "INTERNAL", message: "Could not create CGEventSource.")
        }
        let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: point, mouseButton: button)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
        down?.post(tap: .cghidEventTap)
        let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: point, mouseButton: button)
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
        up?.post(tap: .cghidEventTap)

        return ["clicked": .bool(true), "button": .string(buttonName), "clickCount": .number(Double(clickCount)), "location": pointJSON(point)]
    }

    handlers["input.drag"] = { params in
        try requireAccessibility()
        guard
            let fromX = params?["fromX"]?.doubleValue, let fromY = params?["fromY"]?.doubleValue,
            let toX = params?["toX"]?.doubleValue, let toY = params?["toY"]?.doubleValue
        else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "input.drag requires numeric 'fromX','fromY','toX','toY' params.")
        }
        let steps = max(1, params?["steps"]?.doubleValue.map { Int($0) } ?? 20)
        let durationMs = params?["durationMs"]?.doubleValue ?? 200
        let buttonName = params?["button"]?.stringValue ?? "left"
        let from = CGPoint(x: fromX, y: fromY)
        let to = CGPoint(x: toX, y: toY)

        let (downType, upType, button) = try mouseEventTypes(for: buttonName)
        let dragType: CGEventType = button == .left ? .leftMouseDragged : (button == .right ? .rightMouseDragged : .otherMouseDragged)
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw RPCError(code: "INTERNAL", message: "Could not create CGEventSource.")
        }

        CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: from, mouseButton: button)?.post(tap: .cghidEventTap)
        let stepDelay = (durationMs / 1000.0) / Double(steps)
        for i in 1...steps {
            let t = Double(i) / Double(steps)
            let point = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            CGEvent(mouseEventSource: source, mouseType: dragType, mouseCursorPosition: point, mouseButton: button)?.post(tap: .cghidEventTap)
            if stepDelay > 0 { Thread.sleep(forTimeInterval: stepDelay) }
        }
        CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: to, mouseButton: button)?.post(tap: .cghidEventTap)

        return ["dragged": .bool(true), "from": pointJSON(from), "to": pointJSON(to)]
    }

    handlers["input.scroll"] = { params in
        try requireAccessibility()
        let deltaX = Int32(params?["deltaX"]?.doubleValue ?? 0)
        let deltaY = Int32(params?["deltaY"]?.doubleValue ?? 0)
        let unitName = params?["unit"]?.stringValue ?? "line"
        let unit: CGScrollEventUnit = unitName == "pixel" ? .pixel : .line

        if let x = params?["x"]?.doubleValue, let y = params?["y"]?.doubleValue {
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)?
                .post(tap: .cghidEventTap)
        }
        let event = CGEvent(scrollWheelEvent2Source: nil, units: unit, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0)
        event?.post(tap: .cghidEventTap)
        return ["scrolled": .bool(true), "deltaX": .number(Double(deltaX)), "deltaY": .number(Double(deltaY)), "unit": .string(unitName)]
    }

    handlers["input.type"] = { params in
        try requireAccessibility()
        guard let text = params?["text"]?.stringValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "input.type requires a 'text' string param.")
        }
        try typeText(text)
        return ["typed": .bool(true), "length": .number(Double(text.count)), "method": .string(text.count > pasteThreshold ? "paste" : "unicode-string")]
    }

    handlers["input.pressKeys"] = { params in
        try requireAccessibility()
        guard let keys = params?["keys"]?.stringValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "input.pressKeys requires a 'keys' string param, e.g. \"cmd+shift+4\".")
        }
        try postKeyChord(keys)
        return ["pressed": .bool(true), "keys": .string(keys)]
    }

    handlers["input.keyHold"] = { params in
        try requireAccessibility()
        guard let key = params?["key"]?.stringValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "input.keyHold requires a 'key' string param.")
        }
        guard let action = params?["action"]?.stringValue, action == "down" || action == "up" else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "input.keyHold requires an 'action' param of \"down\" or \"up\".")
        }
        guard let code = keyCodeTable[key.lowercased()] else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "Unknown key \"\(key)\".")
        }
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw RPCError(code: "INTERNAL", message: "Could not create CGEventSource.")
        }

        heldKeysLock.lock()
        if action == "down" {
            heldKeys[code]?.cancel()
            CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)?.post(tap: .cghidEventTap)
            let workItem = DispatchWorkItem {
                heldKeysLock.lock()
                heldKeys.removeValue(forKey: code)
                heldKeysLock.unlock()
                if let src = CGEventSource(stateID: .hidSystemState) {
                    CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap)
                }
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + keyHoldSafetyTimeout, execute: workItem)
            heldKeys[code] = workItem
        } else {
            heldKeys[code]?.cancel()
            heldKeys.removeValue(forKey: code)
            CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap)
        }
        heldKeysLock.unlock()

        return ["key": .string(key), "action": .string(action)]
    }
}

private func mouseEventTypes(for button: String) throws -> (down: CGEventType, up: CGEventType, button: CGMouseButton) {
    switch button {
    case "left": return (.leftMouseDown, .leftMouseUp, .left)
    case "right": return (.rightMouseDown, .rightMouseUp, .right)
    case "middle": return (.otherMouseDown, .otherMouseUp, .center)
    default:
        throw RPCError(code: "INVALID_ARGUMENT", message: "Unknown button \"\(button)\". Expected left, right, or middle.")
    }
}
