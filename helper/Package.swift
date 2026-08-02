// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "macctl-helper",
    platforms: [
        .macOS(.v14)
    ],
    targets: [
        .executableTarget(
            name: "macctl-helper",
            path: "Sources/MacctlHelper"
            // swift-tools-version 5.10 defaults to Swift language mode 5 (not the strict-concurrency
            // v6 default), which avoids actor-isolation friction around the AppKit/ApplicationServices
            // APIs this helper wraps — no explicit swiftLanguageMode setting needed (that API requires
            // tools-version 6.0+).
        )
    ]
)
