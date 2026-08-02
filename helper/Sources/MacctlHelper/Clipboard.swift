import AppKit
import Foundation

// Clipboard access needs no Accessibility/Screen-Recording permission check — NSPasteboard reads
// and writes are allowed to any app on macOS (subject only to the OS's own per-item privacy
// heuristics on some pasteboard types, which we don't special-case here).

func registerClipboardHandlers(_ handlers: inout [String: RPCHandler]) {
    handlers["clipboard.read"] = { _ in
        let pasteboard = NSPasteboard.general
        let text = pasteboard.string(forType: .string)
        let fileURLs = (pasteboard.readObjects(forClasses: [NSURL.self], options: nil) as? [URL])?.map { $0.path } ?? []
        let hasImage = pasteboard.canReadItem(withDataConformingToTypes: [
            NSPasteboard.PasteboardType.png.rawValue,
            NSPasteboard.PasteboardType.tiff.rawValue,
        ])

        return [
            "text": text.map { JSONValue.string($0) } ?? .null,
            "hasText": .bool(text != nil && !(text!.isEmpty)),
            "hasFiles": .bool(!fileURLs.isEmpty),
            "fileURLs": .array(fileURLs.map { JSONValue.string($0) }),
            "hasImage": .bool(hasImage),
        ]
    }

    handlers["clipboard.write"] = { params in
        let pasteboard = NSPasteboard.general
        let filePaths = params?["filePaths"]?.arrayValue?.compactMap { $0.stringValue } ?? []

        if !filePaths.isEmpty {
            pasteboard.clearContents()
            let urls = filePaths.map { URL(fileURLWithPath: $0) as NSURL }
            guard pasteboard.writeObjects(urls) else {
                throw RPCError(code: "INTERNAL", message: "Failed to write file references to the clipboard.")
            }
            return ["written": .bool(true), "kind": .string("files")]
        }

        guard let text = params?["text"]?.stringValue else {
            throw RPCError(
                code: "INVALID_ARGUMENT",
                message: "clipboard.write requires a 'text' string param or a non-empty 'filePaths' array."
            )
        }
        pasteboard.clearContents()
        guard pasteboard.setString(text, forType: .string) else {
            throw RPCError(code: "INTERNAL", message: "Failed to write text to the clipboard.")
        }
        return ["written": .bool(true), "kind": .string("text")]
    }
}
