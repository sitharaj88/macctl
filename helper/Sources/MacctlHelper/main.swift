import Foundation

// macctl-helper: a long-lived child process spoken to over newline-delimited JSON on stdio.
// One line in -> one line out, matching src/native/helper.ts's request/response correlation by id.
//
// Dispatch table is intentionally a flat [method name -> handler] map so later phases add
// domains (ax.*, input.*, capture.*, window.*, clipboard.*, apps.*) by calling their own
// `register*Handlers` into the same table, without restructuring the loop below.

var handlers: [String: RPCHandler] = [:]
registerCoreHandlers(&handlers)
registerPermissionsHandlers(&handlers)
registerCaptureHandlers(&handlers)
registerWindowHandlers(&handlers)
registerInputHandlers(&handlers)
registerAXHandlers(&handlers)
registerClipboardHandlers(&handlers)

let decoder = JSONDecoder()
let encoder = JSONEncoder()

/// Every response is one line on stdout, flushed immediately — the parent correlates by `id`
/// and (if this write is delayed) will hit its own per-request timeout, so we never buffer.
func writeLine(_ data: Data) {
    var payload = data
    payload.append(0x0A)
    FileHandle.standardOutput.write(payload)
}

func respondSuccess(id: Int, result: JSONValue) {
    guard let data = try? encoder.encode(RPCSuccessResponse(id: id, result: result)) else { return }
    writeLine(data)
}

func respondError(id: Int, error: RPCErrorBody) {
    guard let data = try? encoder.encode(RPCErrorResponse(id: id, error: error)) else { return }
    writeLine(data)
}

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }

    guard let lineData = trimmed.data(using: .utf8) else { continue }

    let request: RPCRequest
    do {
        request = try decoder.decode(RPCRequest.self, from: lineData)
    } catch {
        // No usable id to respond against — drop the malformed line rather than crash.
        continue
    }

    guard let handler = handlers[request.method] else {
        respondError(
            id: request.id,
            error: RPCErrorBody(code: "METHOD_NOT_FOUND", message: "Unknown method: \(request.method)")
        )
        continue
    }

    do {
        let result = try handler(request.params)
        respondSuccess(id: request.id, result: result)
    } catch let rpcError as RPCError {
        respondError(id: request.id, error: rpcError.body)
    } catch {
        respondError(id: request.id, error: RPCErrorBody(code: "INTERNAL", message: "\(error)"))
    }
}

// stdin closed (EOF) — parent has gone away or is shutting us down deliberately.
// Release any keys still held down by input.keyHold before exiting, so a crashed/killed
// parent never leaves a modifier key stuck down system-wide.
releaseAllHeldKeys()
exit(0)
