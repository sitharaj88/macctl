import Darwin
import Foundation

/// Keep in sync with package.json's version — not read at build time since the Swift
/// package doesn't depend on the npm package, only bumped together at release time.
let helperVersion = "0.1.0"

private func currentArch() -> String {
    var systemInfo = utsname()
    uname(&systemInfo)
    return withUnsafePointer(to: &systemInfo.machine) {
        $0.withMemoryRebound(to: CChar.self, capacity: 1) {
            String(cString: $0)
        }
    }
}

func registerCoreHandlers(_ handlers: inout [String: RPCHandler]) {
    handlers["ping"] = { _ in
        [
            "version": .string(helperVersion),
            "arch": .string(currentArch()),
            "pid": .number(Double(ProcessInfo.processInfo.processIdentifier)),
        ]
    }
}
