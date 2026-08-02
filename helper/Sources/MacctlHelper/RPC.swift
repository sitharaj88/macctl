import Foundation

/// A JSON value that can represent arbitrary request params / response results without
/// committing to a fixed Codable shape — each RPC method has its own params/result schema,
/// and new domains (ax.*, input.*, capture.*, ...) are added over time without touching this type.
enum JSONValue: Codable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }

    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    var doubleValue: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }

    var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    subscript(key: String) -> JSONValue? {
        objectValue?[key]
    }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral,
    ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral
{
    init(stringLiteral value: String) { self = .string(value) }
    init(integerLiteral value: Int) { self = .number(Double(value)) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
    init(dictionaryLiteral elements: (String, JSONValue)...) {
        self = .object(Dictionary(uniqueKeysWithValues: elements))
    }
    init(arrayLiteral elements: JSONValue...) {
        self = .array(elements)
    }
}

/// One line of stdin: `{"id":N,"method":"...","params":{...}}`.
struct RPCRequest: Decodable {
    let id: Int
    let method: String
    let params: JSONValue?
}

/// Structured error body — `code` is machine-matched by src/native/helper.ts (e.g. to detect
/// PERMISSION_MISSING and render remediation text), `message` is human-readable.
struct RPCErrorBody: Encodable {
    let code: String
    let message: String
    let permission: String?
    let app: String?

    init(code: String, message: String, permission: String? = nil, app: String? = nil) {
        self.code = code
        self.message = message
        self.permission = permission
        self.app = app
    }
}

/// Thrown by method handlers; caught in main.swift's dispatch loop and turned into an RPCErrorResponse.
struct RPCError: Error {
    let body: RPCErrorBody

    init(code: String, message: String, permission: String? = nil, app: String? = nil) {
        self.body = RPCErrorBody(code: code, message: message, permission: permission, app: app)
    }
}

struct RPCSuccessResponse: Encodable {
    let id: Int
    let ok: Bool = true
    let result: JSONValue
}

struct RPCErrorResponse: Encodable {
    let id: Int
    let ok: Bool = false
    let error: RPCErrorBody
}

/// Signature every domain's method handlers share, so new domains register into the same table.
typealias RPCHandler = (JSONValue?) throws -> JSONValue
