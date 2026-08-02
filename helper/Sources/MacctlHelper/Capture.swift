import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - Sync/async bridge
//
// main.swift's dispatch loop is a plain synchronous function (blocking `readLine`), not an async
// context, but ScreenCaptureKit's capture APIs are async-only. This bridges a single async call
// back onto the calling thread with a semaphore — safe here because each RPC request is handled
// to completion before the next line is read, so there's never more than one in flight.
func awaitSync<T>(_ operation: @escaping () async throws -> T) throws -> T {
    let semaphore = DispatchSemaphore(value: 0)
    var result: Result<T, Error> = .failure(RPCError(code: "INTERNAL", message: "awaitSync produced no result."))
    Task {
        do {
            result = .success(try await operation())
        } catch {
            result = .failure(error)
        }
        semaphore.signal()
    }
    semaphore.wait()
    return try result.get()
}

// MARK: - Image encoding

func downscaleIfNeeded(_ image: CGImage, maxWidth: Int) -> CGImage {
    guard maxWidth > 0, image.width > maxWidth else { return image }
    let scale = Double(maxWidth) / Double(image.width)
    let newWidth = maxWidth
    let newHeight = max(1, Int(Double(image.height) * scale))
    let colorSpace = image.colorSpace ?? CGColorSpaceCreateDeviceRGB()
    guard let context = CGContext(
        data: nil, width: newWidth, height: newHeight, bitsPerComponent: 8, bytesPerRow: 0,
        space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return image }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: newWidth, height: newHeight))
    return context.makeImage() ?? image
}

func pngBase64(_ image: CGImage) -> String? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return (data as Data).base64EncodedString()
}

private func imageResultJSON(_ image: CGImage, maxWidth: Int, scale: Double) -> JSONValue {
    let final = downscaleIfNeeded(image, maxWidth: maxWidth)
    let base64 = pngBase64(final) ?? ""
    return [
        "imageBase64": .string(base64),
        "format": .string("png"),
        "width": .number(Double(final.width)),
        "height": .number(Double(final.height)),
        "originalWidth": .number(Double(image.width)),
        "originalHeight": .number(Double(image.height)),
        "scale": .number(scale),
    ]
}

// MARK: - Display lookup

private func scDisplay(matching displayId: CGDirectDisplayID?, content: SCShareableContent) throws -> SCDisplay {
    if let displayId = displayId {
        guard let display = content.displays.first(where: { $0.displayID == displayId }) else {
            throw RPCError(code: "NOT_FOUND", message: "No display with id \(displayId).")
        }
        return display
    }
    guard let main = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
        throw RPCError(code: "NOT_FOUND", message: "No capturable displays found.")
    }
    return main
}

private func backingScale(forDisplayId displayId: CGDirectDisplayID) -> Double {
    for screen in NSScreen.screens {
        let number = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
        if number == displayId {
            return Double(screen.backingScaleFactor)
        }
    }
    return 2.0
}

private func captureDisplayImage(_ display: SCDisplay, maxWidth: Int? = nil) async throws -> CGImage {
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    let scale = backingScale(forDisplayId: display.displayID)
    config.width = Int(Double(display.width) * scale)
    config.height = Int(Double(display.height) * scale)
    config.showsCursor = false
    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}

// MARK: - RPC handlers

func registerCaptureHandlers(_ handlers: inout [String: RPCHandler]) {
    handlers["capture.listMonitors"] = { _ in
        let monitors: [JSONValue] = NSScreen.screens.map { screen in
            let number = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
            return [
                "id": .number(Double(number)),
                "name": .string(screen.localizedName),
                "frame": rectJSON(screen.frame),
                "visibleFrame": rectJSON(screen.visibleFrame),
                "backingScaleFactor": .number(Double(screen.backingScaleFactor)),
                "isMain": .bool(screen == NSScreen.main),
            ]
        }
        return ["monitors": .array(monitors)]
    }

    handlers["capture.listWindows"] = { _ in
        try requireScreenRecording()
        let content = try awaitSync {
            try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        }
        let windows: [JSONValue] = content.windows.compactMap { window in
            guard window.isOnScreen else { return nil }
            let obj: [String: JSONValue] = [
                "windowId": .number(Double(window.windowID)),
                "title": .string(window.title ?? ""),
                "frame": rectJSON(window.frame),
                "layer": .number(Double(window.windowLayer)),
                "pid": .number(Double(window.owningApplication?.processID ?? 0)),
                "appName": .string(window.owningApplication?.applicationName ?? ""),
                "bundleId": .string(window.owningApplication?.bundleIdentifier ?? ""),
            ]
            return .object(obj)
        }
        return ["windows": .array(windows)]
    }

    handlers["capture.screenshot"] = { params in
        try requireScreenRecording()
        let displayId = params?["displayId"]?.doubleValue.map { CGDirectDisplayID($0) }
        let maxWidth = params?["maxWidth"]?.doubleValue.map { Int($0) } ?? 0

        let (image, scale) = try awaitSync { () async throws -> (CGImage, Double) in
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            let display = try scDisplay(matching: displayId, content: content)
            let image = try await captureDisplayImage(display)
            return (image, backingScale(forDisplayId: display.displayID))
        }
        return imageResultJSON(image, maxWidth: maxWidth, scale: scale)
    }

    handlers["capture.region"] = { params in
        try requireScreenRecording()
        guard
            let x = params?["x"]?.doubleValue, let y = params?["y"]?.doubleValue,
            let width = params?["width"]?.doubleValue, let height = params?["height"]?.doubleValue
        else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "capture.region requires numeric 'x','y','width','height' params.")
        }
        let maxWidth = params?["maxWidth"]?.doubleValue.map { Int($0) } ?? 0
        let region = CGRect(x: x, y: y, width: width, height: height)

        let (cropped, scale) = try awaitSync { () async throws -> (CGImage, Double) in
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            guard let display = content.displays.first(where: { CGDisplayBounds($0.displayID).contains(region.origin) })
                ?? content.displays.first(where: { $0.displayID == CGMainDisplayID() })
            else {
                throw RPCError(code: "NOT_FOUND", message: "No display contains the requested region.")
            }
            let fullImage = try await captureDisplayImage(display)
            let displayBounds = CGDisplayBounds(display.displayID)
            let scale = backingScale(forDisplayId: display.displayID)
            let localRect = CGRect(
                x: (region.origin.x - displayBounds.origin.x) * scale,
                y: (region.origin.y - displayBounds.origin.y) * scale,
                width: region.width * scale,
                height: region.height * scale
            ).integral
            let clamped = localRect.intersection(CGRect(x: 0, y: 0, width: fullImage.width, height: fullImage.height))
            guard !clamped.isEmpty, let cropped = fullImage.cropping(to: clamped) else {
                throw RPCError(code: "INVALID_ARGUMENT", message: "The requested region does not intersect the display's captured area.")
            }
            return (cropped, scale)
        }
        return imageResultJSON(cropped, maxWidth: maxWidth, scale: scale)
    }

    handlers["capture.window"] = { params in
        try requireScreenRecording()
        guard let windowIdNum = params?["windowId"]?.doubleValue else {
            throw RPCError(code: "INVALID_ARGUMENT", message: "capture.window requires an integer 'windowId' param.")
        }
        let windowId = CGWindowID(windowIdNum)
        let maxWidth = params?["maxWidth"]?.doubleValue.map { Int($0) } ?? 0

        let image = try awaitSync { () async throws -> CGImage in
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let scWindow = content.windows.first(where: { $0.windowID == windowId }) else {
                throw RPCError(code: "NOT_FOUND", message: "No capturable window with id \(windowId) (it may be minimized, offscreen, or closed).")
            }
            let filter = SCContentFilter(desktopIndependentWindow: scWindow)
            let config = SCStreamConfiguration()
            let scale = backingScale(forDisplayId: CGMainDisplayID())
            config.width = max(1, Int(scWindow.frame.width * scale))
            config.height = max(1, Int(scWindow.frame.height * scale))
            config.showsCursor = false
            return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        }
        return imageResultJSON(image, maxWidth: maxWidth, scale: backingScale(forDisplayId: CGMainDisplayID()))
    }
}
