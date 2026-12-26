import Foundation

func runOwnedDocumentBootstrapTests() throws -> [String] {
    let fields: [String: Any] = [
        "version": 1, "registration_id": "6e653e8d-fdb1-4205-8ef7-df890c83879b",
        "pid": 42, "start_seconds": 1_700_000_000, "start_micros": 100,
        "executable_path": "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
        "bundle_id": "com.apple.TextEdit", "document_path": "/private/tmp/owned-test/document.txt",
        "document_sha256": String(repeating: "a", count: 64), "document_dev": 1, "document_ino": 2,
        "directory_dev": 1, "directory_ino": 3, "issued_unix_ms": 10_000,
    ]
    func data(_ values: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: values, options: [.sortedKeys])
    }
    func rejected(_ values: [String: Any], now: UInt64 = 10_100) -> Bool {
        do { _ = try OwnedDocumentBootstrap.decode(data(values), nowMS: now); return false }
        catch { return true }
    }
    let bytes = try data(fields)
    let value = try OwnedDocumentBootstrap.decode(bytes, nowMS: 10_100)
    try requireTest(value.pid == 42 && value.document_ino == 2, "private owned bootstrap exact payload")
    var tests = ["private owned bootstrap exact payload"]
    let untitledFields: [String: Any] = [
        "kind": "untitled_textedit_v1", "version": 1,
        "registration_id": "6e653e8d-fdb1-4205-8ef7-df890c83879b", "task_id": "TEXTEDIT-01",
        "pid": 42, "start_seconds": 1_700_000_000, "start_micros": 100,
        "executable_path": "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
        "bundle_id": "com.apple.TextEdit", "output_directory": "/private/tmp/owned-test",
        "document_name": "cu-mvp-textedit-01.txt", "directory_dev": 1, "directory_ino": 3,
        "target_file_absent": true, "issued_unix_ms": 10_000,
    ]
    let untitledBytes = try data(untitledFields)
    if case .untitled(let pending) = try OwnedDocumentBootstrapEnvelope.decode(untitledBytes, nowMS: 10_100) {
        try requireTest(pending.task_id == "TEXTEDIT-01" && pending.document_name == "cu-mvp-textedit-01.txt"
            && pending.target_file_absent, "untitled bootstrap carries exact pending target without file identity")
    } else { throw NativeFailure("untitled bootstrap decoded as file-backed") }
    tests.append("private untitled bootstrap exact path authority without file identity")
    for (key, replacement) in [
        ("task_id", "TEXTEDIT-11" as Any), ("task_id", "TEXTEDIT-00" as Any),
        ("document_name", "cu-mvp-textedit-02.txt" as Any), ("target_file_absent", false as Any),
        ("directory_ino", 0 as Any), ("pid", 0 as Any), ("output_directory", "/private/tmp/../outside" as Any),
    ] {
        var changed = untitledFields; changed[key] = replacement
        try requireTest(rejectedUntitled(changed), "untitled bootstrap rejects invalid \(key)")
    }
    for key in ["document_path", "document_sha256", "document_dev", "document_ino"] {
        var fabricatedIdentity = untitledFields
        if key == "document_sha256" { fabricatedIdentity[key] = String(repeating: "a", count: 64) }
        else { fabricatedIdentity[key] = 5 }
        try requireTest(rejectedUntitled(fabricatedIdentity), "untitled bootstrap rejects fabricated \(key)")
    }
    tests.append("private untitled bootstrap exact task scope and no fabricated inode")
    try requireTest(rejectedUntitled(untitledFields, now: 15_001) && rejectedUntitled(untitledFields, now: 8_999),
                    "untitled bootstrap rejects stale and future issuance")
    tests.append("private untitled bootstrap issuance freshness")
    let frozenNames = (1...20).map { String(format: "cu-mvp-textedit-%02d.txt", $0) }
    for name in ["document.txt"] + frozenNames {
        var candidate = fields
        candidate["document_path"] = "/private/tmp/owned-test/\(name)"
        _ = try OwnedDocumentBootstrap.decode(data(candidate), nowMS: 10_100)
    }
    for name in ["cu-mvp-textedit-00.txt", "cu-mvp-textedit-21.txt", "cu-mvp-textedit-1.txt", "other.txt"] {
        var candidate = fields
        candidate["document_path"] = "/private/tmp/owned-test/\(name)"
        try requireTest(rejected(candidate), "private owned bootstrap rejects unregistered leaf \(name)")
    }
    tests.append("private owned bootstrap accepts only the legacy leaf or exact frozen TextEdit leaves")
    for (key, replacement) in [
        ("version", 2 as Any), ("pid", 0 as Any), ("pid", 2_147_483_648 as Any),
        ("start_micros", 1_000_000 as Any), ("bundle_id", "unregistered.app" as Any),
        ("executable_path", "/tmp/foreign" as Any), ("document_path", "relative/document.txt" as Any),
        ("document_path", "/private/tmp/owned-test/foreign.txt" as Any),
        ("document_sha256", "invalid" as Any), ("document_ino", 0 as Any),
        ("directory_ino", 9_007_199_254_740_992 as Any),
    ] {
        var changed = fields; changed[key] = replacement
        try requireTest(rejected(changed), "private owned bootstrap rejects invalid \(key)")
    }
    var unknown = fields; unknown["privateTemporaryDocument"] = true
    var unknownPolicy = fields; unknownPolicy["owned_document_directory_policy"] = "frozen_catalog_output"
    var missing = fields; missing.removeValue(forKey: "directory_ino")
    try requireTest(rejected(unknown) && rejected(unknownPolicy) && rejected(missing), "private owned bootstrap exact keys")
    tests.append("private owned bootstrap exact keys and bounds")
    try requireTest(rejected(fields, now: 15_001) && rejected(fields, now: 8_999),
                    "private owned bootstrap rejects stale and future issuance")
    tests.append("private owned bootstrap issuance freshness")
    let pipe = Pipe()
    let count = UInt32(bytes.count)
    var frame = Data([UInt8((count >> 24) & 255), UInt8((count >> 16) & 255), UInt8((count >> 8) & 255), UInt8(count & 255)])
    frame.append(bytes); frame.append(Data("REQUEST".utf8))
    try pipe.fileHandleForWriting.write(contentsOf: frame)
    try pipe.fileHandleForWriting.close()
    let parsed = try OwnedDocumentBootstrap.read(from: pipe.fileHandleForReading, nowMS: 10_100)
    let rest = try pipe.fileHandleForReading.readToEnd()
    guard case .fileBacked(let parsedFile, let parsedPolicy) = parsed else { throw NativeFailure("file bootstrap decoded as untitled") }
    try requireTest(parsedFile.registration_id == value.registration_id && rest == Data("REQUEST".utf8),
                    "private owned prefix consumes only its bounded frame")
    try requireTest(parsedPolicy == .privateTemporary, "private owned prefix defaults to private temporary policy")
    try pipe.fileHandleForReading.close()
    tests.append("private owned prefix preserves following request")
    let untitledPipe = Pipe()
    let untitledCount = UInt32(untitledBytes.count)
    var untitledFrame = Data([UInt8((untitledCount >> 24) & 255), UInt8((untitledCount >> 16) & 255),
        UInt8((untitledCount >> 8) & 255), UInt8(untitledCount & 255)])
    untitledFrame.append(untitledBytes); untitledFrame.append(Data("REQUEST".utf8))
    try untitledPipe.fileHandleForWriting.write(contentsOf: untitledFrame)
    try untitledPipe.fileHandleForWriting.close()
    let parsedPending = try OwnedDocumentBootstrap.read(from: untitledPipe.fileHandleForReading, nowMS: 10_100)
    let pendingRest = try untitledPipe.fileHandleForReading.readToEnd()
    guard case .untitled(let pending) = parsedPending else { throw NativeFailure("untitled prefix decoded as file-backed") }
    try requireTest(pending.task_id == "TEXTEDIT-01" && pendingRest == Data("REQUEST".utf8),
                    "private untitled prefix preserves following request and task identity")
    try untitledPipe.fileHandleForReading.close()
    tests.append("private untitled prefix consumes only its bounded frame")
    var catalogFields = fields
    catalogFields["document_path"] = "/Users/test/Output/cu-mvp-textedit-01.txt"
    let catalogEnvelope = try OwnedDocumentBootstrapEnvelope.decode(data(catalogFields), nowMS: 10_100,
        directoryPolicy: .frozenCatalogOutput)
    guard case .fileBacked(_, let catalogPolicy) = catalogEnvelope else {
        throw NativeFailure("catalog bootstrap decoded as untitled")
    }
    try requireTest(catalogPolicy == .frozenCatalogOutput,
        "explicit catalog policy is private runtime state, not a bootstrap JSON field")
    try requireTest(ownedBootstrapDirectoryModeAllowed(0o755, policy: .frozenCatalogOutput)
        && !ownedBootstrapDirectoryModeAllowed(0o775, policy: .frozenCatalogOutput)
        && ownedBootstrapDirectoryModeAllowed(0o700, policy: .privateTemporary)
        && !ownedBootstrapDirectoryModeAllowed(0o755, policy: .privateTemporary),
        "catalog policy accepts owner-controlled non-writable shared directory while private temp stays 0700")
    try requireTest(ownedBootstrapAllowedCatalogDocumentName("cu-mvp-textedit-01.txt")
        && ownedBootstrapAllowedCatalogDocumentName("cu-mvp-textedit-10.txt")
        && !ownedBootstrapAllowedCatalogDocumentName("cu-mvp-textedit-11.txt")
        && !ownedBootstrapAllowedCatalogDocumentName("document.txt")
        && ownedBootstrapFileSizeAllowed(1, policy: .frozenCatalogOutput)
        && ownedBootstrapFileSizeAllowed(2048, policy: .frozenCatalogOutput)
        && !ownedBootstrapFileSizeAllowed(0, policy: .frozenCatalogOutput)
        && !ownedBootstrapFileSizeAllowed(2049, policy: .frozenCatalogOutput),
        "catalog policy accepts only bounded frozen first-save files")
    var nonCatalogName = catalogFields
    nonCatalogName["document_path"] = "/Users/test/Output/cu-mvp-textedit-11.txt"
    var nonCatalogNameRejected = false
    do {
        _ = try OwnedDocumentBootstrapEnvelope.decode(data(nonCatalogName), nowMS: 10_100,
            directoryPolicy: .frozenCatalogOutput)
    } catch { nonCatalogNameRejected = true }
    try requireTest(nonCatalogNameRejected, "explicit catalog policy rejects the later non-first-save leaf at decode")
    var overwriteFields = fields
    overwriteFields["document_path"] = "/Users/test/Output/cu-mvp-textedit-11.txt"
    let overwriteEnvelope = try OwnedDocumentBootstrapEnvelope.decode(data(overwriteFields), nowMS: 10_100,
        directoryPolicy: .frozenExistingTextEditOutput)
    guard case .fileBacked(_, let overwritePolicy) = overwriteEnvelope else {
        throw NativeFailure("existing overwrite bootstrap decoded as untitled")
    }
    try requireTest(overwritePolicy == .frozenExistingTextEditOutput,
        "explicit existing overwrite policy is separate runtime state")
    try requireTest(ownedBootstrapAllowedExistingTextEditDocumentName("cu-mvp-textedit-11.txt")
        && ownedBootstrapAllowedExistingTextEditDocumentName("cu-mvp-textedit-20.txt")
        && !ownedBootstrapAllowedExistingTextEditDocumentName("cu-mvp-textedit-10.txt")
        && !ownedBootstrapAllowedExistingTextEditDocumentName("cu-mvp-textedit-21.txt")
        && ownedBootstrapDirectoryModeAllowed(0o755, policy: .frozenExistingTextEditOutput)
        && !ownedBootstrapDirectoryModeAllowed(0o775, policy: .frozenExistingTextEditOutput)
        && ownedBootstrapFileSizeAllowed(1, policy: .frozenExistingTextEditOutput)
        && ownedBootstrapFileSizeAllowed(2048, policy: .frozenExistingTextEditOutput)
        && !ownedBootstrapFileSizeAllowed(0, policy: .frozenExistingTextEditOutput)
        && !ownedBootstrapFileSizeAllowed(2049, policy: .frozenExistingTextEditOutput),
        "existing overwrite policy admits only bounded exact 11–20 targets")
    var firstSaveUnderOverwritePolicy = overwriteFields
    firstSaveUnderOverwritePolicy["document_path"] = "/Users/test/Output/cu-mvp-textedit-10.txt"
    var firstSaveOverwriteRejected = false
    do {
        _ = try OwnedDocumentBootstrapEnvelope.decode(data(firstSaveUnderOverwritePolicy), nowMS: 10_100,
            directoryPolicy: .frozenExistingTextEditOutput)
    } catch { firstSaveOverwriteRejected = true }
    try requireTest(firstSaveOverwriteRejected,
        "existing overwrite policy rejects the 01–10 first-save range")
    let pathDoesNotInferPolicy = try OwnedDocumentBootstrapEnvelope.decode(data(overwriteFields), nowMS: 10_100)
    guard case .fileBacked(_, let inferredPolicy) = pathDoesNotInferPolicy else {
        throw NativeFailure("existing catalog path decoded as untitled")
    }
    try requireTest(inferredPolicy == .privateTemporary,
        "existing 11–20 filename does not infer the relaxed output policy")
    var overwriteUntitledRejected = false
    do {
        _ = try OwnedDocumentBootstrapEnvelope.decode(untitledBytes, nowMS: 10_100,
            directoryPolicy: .frozenExistingTextEditOutput)
    } catch { overwriteUntitledRejected = true }
    try requireTest(overwriteUntitledRejected, "existing overwrite policy rejects untitled bootstrap")
    tests.append("private existing TextEdit overwrite policy is explicit and exact")
    let genericEnvelope = try OwnedDocumentBootstrapEnvelope.decode(data(catalogFields), nowMS: 10_100)
    guard case .fileBacked(_, let genericPolicy) = genericEnvelope else {
        throw NativeFailure("catalog path decoded as untitled")
    }
    try requireTest(genericPolicy == .privateTemporary, "catalog filenames do not infer the relaxed directory policy")
    var catalogUntitledRejected = false
    do {
        _ = try OwnedDocumentBootstrapEnvelope.decode(untitledBytes, nowMS: 10_100,
            directoryPolicy: .frozenCatalogOutput)
    } catch { catalogUntitledRejected = true }
    try requireTest(catalogUntitledRejected, "catalog policy rejects untitled bootstrap")
    tests.append("private catalog policy is explicit and file-backed only")
    for bad in [Data([0, 0, 0, 0]), Data([0, 1, 0, 0]), Data([0, 0, 0, 2, 123])] {
        let pipe = Pipe()
        try pipe.fileHandleForWriting.write(contentsOf: bad)
        try pipe.fileHandleForWriting.close()
        var failed = false
        do { _ = try OwnedDocumentBootstrap.read(from: pipe.fileHandleForReading, nowMS: 10_100) }
        catch { failed = true }
        try pipe.fileHandleForReading.close()
        try requireTest(failed, "private owned prefix rejects invalid length or truncation")
    }
    tests.append("private owned prefix length and truncation")
    return tests
}

private func rejectedUntitled(_ values: [String: Any], now: UInt64 = 10_100) -> Bool {
    do {
        let data = try JSONSerialization.data(withJSONObject: values, options: [.sortedKeys])
        _ = try OwnedDocumentUntitledBootstrap.decode(data, nowMS: now)
        return false
    } catch { return true }
}
