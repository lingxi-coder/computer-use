import AppKit
import CryptoKit
import CoreFoundation
import Darwin
import Foundation

private let textEditBundleID = "com.apple.TextEdit"
private let textEditApplicationPath = "/System/Applications/TextEdit.app"
private let textEditExecutablePath = "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit"
private let maximumDocumentBytes = 4096

private struct ProcessIdentity: Codable, Equatable {
    let pid: Int32
    let parentPID: Int32
    let startSeconds: Int64
    let startMicroseconds: Int64
    let executablePath: String
    let parentExecutablePath: String?

    enum CodingKeys: String, CodingKey {
        case pid
        case parentPID = "parent_pid"
        case startSeconds = "start_seconds"
        case startMicroseconds = "start_microseconds"
        case executablePath = "executable_path"
        case parentExecutablePath = "parent_executable_path"
    }
}

private struct PrivateDocumentFacts: Equatable {
    let documentDev: UInt64
    let documentIno: UInt64
    let directoryDev: UInt64
    let directoryIno: UInt64
    let size: Int
    let modifiedSeconds: Int64
    let modifiedNanoseconds: Int64
    let changedSeconds: Int64
    let changedNanoseconds: Int64
}

private enum PrivateDocumentFactsFailure: Int, Error {
    case nonStandardDocumentPath = 1
    case disallowedDocumentName
    case nonCanonicalDocumentPath
    case nonCanonicalDirectoryPath
    case outsideCanonicalTemporaryRoot
    case disallowedRunDirectoryName
    case directoryContentsMismatch
    case directoryStatUnavailable
    case documentStatUnavailable
    case directoryIsNotDirectory
    case documentIsNotRegularFile
    case directoryOwnerMismatch
    case documentOwnerMismatch
    case directoryPermissionsMismatch
    case documentPermissionsMismatch
    case linkedDocument
    case negativeDocumentSize
    case documentTooLarge
    case unsafeIdentityNumber
    case temporaryRootUnavailable
}

private enum PrivateDocumentFactsInspection {
    case accepted(PrivateDocumentFacts)
    case rejected(PrivateDocumentFactsFailure)
}

private struct ExistingApplication: Codable {
    let pid: Int32
    let bundleIdentifier: String
    let bundlePath: String?
    let kernelIdentity: ProcessIdentity

    enum CodingKeys: String, CodingKey {
        case pid
        case bundleIdentifier = "bundle_identifier"
        case bundlePath = "bundle_path"
        case kernelIdentity = "kernel_identity"
    }
}

private struct LaunchReceipt: Codable {
    let version: Int
    let runID: String
    let launcherID: String
    let launcherIdentity: ProcessIdentity
    let targetIdentity: ProcessIdentity
    let bundleIdentifier: String
    let applicationPath: String
    let executablePath: String
    let documentPath: String
    let documentSHA256: String
    let documentDev: UInt64
    let documentIno: UInt64
    let directoryDev: UInt64
    let directoryIno: UInt64
    let preexistingTextEditPIDs: [Int32]
    let preexistingTextEditApplications: [ExistingApplication]
    let launchStartUnixMilliseconds: Int64
    let launchFinishUnixMilliseconds: Int64
    let newPIDExcludedFromPreexistingSet: Bool
    let targetStartedWithinLaunchInterval: Bool
    let createsNewApplicationInstance: Bool
    let addsToRecentItems: Bool
    let activatesNewInstance: Bool
    let arguments: [String]
    let targetParentIsLaunchd: Bool
    let noInputAuthority: Bool

    enum CodingKeys: String, CodingKey {
        case version
        case runID = "run_id"
        case launcherID = "launcher_id"
        case launcherIdentity = "launcher_identity"
        case targetIdentity = "target_identity"
        case bundleIdentifier = "bundle_identifier"
        case applicationPath = "application_path"
        case executablePath = "executable_path"
        case documentPath = "document_path"
        case documentSHA256 = "document_sha256"
        case documentDev = "document_dev"
        case documentIno = "document_ino"
        case directoryDev = "directory_dev"
        case directoryIno = "directory_ino"
        case preexistingTextEditPIDs = "preexisting_textedit_pids"
        case preexistingTextEditApplications = "preexisting_text_edit_applications"
        case launchStartUnixMilliseconds = "launch_start_unix_milliseconds"
        case launchFinishUnixMilliseconds = "launch_finish_unix_milliseconds"
        case newPIDExcludedFromPreexistingSet = "new_pid_excluded_from_preexisting_set"
        case targetStartedWithinLaunchInterval = "target_started_within_launch_interval"
        case createsNewApplicationInstance = "creates_new_application_instance"
        case addsToRecentItems = "adds_to_recent_items"
        case activatesNewInstance = "activates_new_instance"
        case arguments
        case targetParentIsLaunchd = "target_parent_is_launchd"
        case noInputAuthority = "no_input_authority"
    }
}

private struct UntitledLaunchReceipt: Codable {
    let version: Int
    let runID: String
    let launcherID: String
    let launcherIdentity: ProcessIdentity
    let targetIdentity: ProcessIdentity
    let bundleIdentifier: String
    let applicationPath: String
    let executablePath: String
    let taskID: String
    let outputDirectory: String
    let documentName: String
    let documentPath: String
    let directoryDev: UInt64
    let directoryIno: UInt64
    let preexistingTextEditPIDs: [Int32]
    let preexistingTextEditApplications: [ExistingApplication]
    let launchStartUnixMilliseconds: Int64
    let launchFinishUnixMilliseconds: Int64
    let newPIDExcludedFromPreexistingSet: Bool
    let targetStartedWithinLaunchInterval: Bool
    let createsNewApplicationInstance: Bool
    let addsToRecentItems: Bool
    let activatesNewInstance: Bool
    let arguments: [String]
    let targetParentIsLaunchd: Bool
    let noDocumentURLSupplied: Bool
    let targetFileAbsent: Bool
    let noInputAuthority: Bool

    enum CodingKeys: String, CodingKey {
        case version
        case runID = "run_id"
        case launcherID = "launcher_id"
        case launcherIdentity = "launcher_identity"
        case targetIdentity = "target_identity"
        case bundleIdentifier = "bundle_identifier"
        case applicationPath = "application_path"
        case executablePath = "executable_path"
        case taskID = "task_id"
        case outputDirectory = "output_directory"
        case documentName = "document_name"
        case documentPath = "document_path"
        case directoryDev = "directory_dev"
        case directoryIno = "directory_ino"
        case preexistingTextEditPIDs = "preexisting_textedit_pids"
        case preexistingTextEditApplications = "preexisting_text_edit_applications"
        case launchStartUnixMilliseconds = "launch_start_unix_milliseconds"
        case launchFinishUnixMilliseconds = "launch_finish_unix_milliseconds"
        case newPIDExcludedFromPreexistingSet = "new_pid_excluded_from_preexisting_set"
        case targetStartedWithinLaunchInterval = "target_started_within_launch_interval"
        case createsNewApplicationInstance = "creates_new_application_instance"
        case addsToRecentItems = "adds_to_recent_items"
        case activatesNewInstance = "activates_new_instance"
        case arguments
        case targetParentIsLaunchd = "target_parent_is_launchd"
        case noDocumentURLSupplied = "no_document_url_supplied"
        case targetFileAbsent = "target_file_absent"
        case noInputAuthority = "no_input_authority"
    }
}

private struct LaunchCommand {
    let runID: String
    let documentPath: String
    let documentSHA256: String
    let catalogFileIdentity: CatalogLaunchFileIdentity?
}

private struct CatalogLaunchFileIdentity {
    let documentDev: UInt64
    let documentIno: UInt64
    let directoryDev: UInt64
    let directoryIno: UInt64
}

private struct ExistingCatalogLaunchCommand {
    let runID: String
    let taskID: String
    let outputDirectory: String
    let documentName: String
    let documentPath: String
    let documentSHA256: String
    let fileIdentity: CatalogLaunchFileIdentity
}

private struct CatalogLaunchScope {
    let taskID: String
    let outputDirectory: String
    let documentName: String
    let documentPath: String
    let directoryDev: UInt64
    let directoryIno: UInt64
    let targetFileAbsent: Bool
    let noDocumentURLSupplied: Bool
    let noInputAuthority: Bool

    init(taskID: String, outputDirectory: String, documentName: String, documentPath: String,
         directoryDev: UInt64, directoryIno: UInt64, targetFileAbsent: Bool,
         noDocumentURLSupplied: Bool, noInputAuthority: Bool) {
        self.taskID = taskID
        self.outputDirectory = outputDirectory
        self.documentName = documentName
        self.documentPath = documentPath
        self.directoryDev = directoryDev
        self.directoryIno = directoryIno
        self.targetFileAbsent = targetFileAbsent
        self.noDocumentURLSupplied = noDocumentURLSupplied
        self.noInputAuthority = noInputAuthority
    }

    init(_ receipt: UntitledLaunchReceipt) {
        taskID = receipt.taskID
        outputDirectory = receipt.outputDirectory
        documentName = receipt.documentName
        documentPath = receipt.documentPath
        directoryDev = receipt.directoryDev
        directoryIno = receipt.directoryIno
        targetFileAbsent = receipt.targetFileAbsent
        noDocumentURLSupplied = receipt.noDocumentURLSupplied
        noInputAuthority = receipt.noInputAuthority
    }
}

/// Exact Main-pinned scope for an already-existing frozen TextEdit output.
/// This remains disjoint from the 01–10 first-save scope above.
private struct ExistingCatalogLaunchScope {
    let runID: String
    let taskID: String
    let outputDirectory: String
    let documentName: String
    let documentPath: String
    let documentSHA256: String
    let fileIdentity: CatalogLaunchFileIdentity

    init(_ command: ExistingCatalogLaunchCommand) {
        runID = command.runID
        taskID = command.taskID
        outputDirectory = command.outputDirectory
        documentName = command.documentName
        documentPath = command.documentPath
        documentSHA256 = command.documentSHA256
        fileIdentity = command.fileIdentity
    }
}

private struct LaunchUntitledCommand {
    let runID: String
    let taskID: String
    let outputDirectory: String
}

private func isAllowedExistingOverwriteTaskID(_ taskID: String) -> Bool {
    taskID.range(of: "^TEXTEDIT-(1[1-9]|20)$", options: .regularExpression) != nil
}

private func existingOverwriteDocumentName(_ taskID: String) -> String? {
    guard isAllowedExistingOverwriteTaskID(taskID) else { return nil }
    return "cu-mvp-textedit-\(taskID.suffix(2)).txt"
}

private struct UntitledDirectoryFacts: Equatable {
    let directoryDev: UInt64
    let directoryIno: UInt64
}

private func normalizedPath(_ path: String) -> String {
    // Match Node fs.realpathSync. Foundation preserves macOS /var aliases,
    // while POSIX realpath resolves them to /private/var.
    if let canonical = posixRealpath(path) {
        return canonical
    }
    return URL(fileURLWithPath: path).standardizedFileURL.path
}

private func posixRealpath(_ path: String) -> String? {
    if let canonical = path.withCString({ realpath($0, nil) }) {
        defer { free(canonical) }
        return String(cString: canonical)
    }
    return nil
}

private func posixPathBytesEqual(_ left: String, _ right: String) -> Bool {
    Array(left.utf8).elementsEqual(Array(right.utf8))
}

private func posixPathHasBytePrefix(_ path: String, _ prefix: String) -> Bool {
    let pathBytes = Array(path.utf8)
    let prefixBytes = Array(prefix.utf8)
    return pathBytes.count >= prefixBytes.count && pathBytes[..<prefixBytes.count].elementsEqual(prefixBytes)
}

private func trimPOSIXTrailingSlashes(_ path: String) -> String {
    var result = path
    while result.count > 1 && result.hasSuffix("/") { result.removeLast() }
    return result
}

private func appendPOSIXPath(_ directory: String, _ leaf: String) -> String {
    let base = trimPOSIXTrailingSlashes(directory)
    return base == "/" ? "/" + leaf : base + "/" + leaf
}

private func deletingPOSIXLastPathComponent(_ path: String) -> String {
    let path = trimPOSIXTrailingSlashes(path)
    guard let slash = path.lastIndex(of: "/") else { return "." }
    return slash == path.startIndex ? "/" : String(path[..<slash])
}

private func lastPOSIXPathComponent(_ path: String) -> String {
    let path = trimPOSIXTrailingSlashes(path)
    guard let slash = path.lastIndex(of: "/") else { return path }
    return String(path[path.index(after: slash)...])
}

private func isAllowedOwnedDocumentName(_ name: String) -> Bool {
    if name == "document.txt" { return true }
    guard name.hasPrefix("cu-mvp-textedit-"), name.hasSuffix(".txt") else { return false }
    let digits = name.dropFirst("cu-mvp-textedit-".count).dropLast(".txt".count)
    guard digits.count == 2, let index = Int(digits), (1...20).contains(index) else { return false }
    return String(format: "cu-mvp-textedit-%02d.txt", index) == name
}

private func isAllowedFirstSaveTaskID(_ taskID: String) -> Bool {
    taskID.range(of: "^TEXTEDIT-(0[1-9]|10)$", options: .regularExpression) != nil
}

private func firstSaveDocumentName(_ taskID: String) -> String? {
    guard isAllowedFirstSaveTaskID(taskID) else { return nil }
    return "cu-mvp-\(taskID.lowercased()).txt"
}

private func inspectUntitledOutputDirectory(_ path: String, taskID: String) -> UntitledDirectoryFacts? {
    guard isAllowedFirstSaveTaskID(taskID), path.hasPrefix("/"), path.count > 1, !path.hasSuffix("/"),
          !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
          !path.split(separator: "/").contains(".."),
          let canonical = posixRealpath(path), canonicalTaskOutputDirectoryMatches(path, canonical: canonical) else { return nil }
    var directory = stat()
    guard lstat(path, &directory) == 0, (directory.st_mode & S_IFMT) == S_IFDIR,
          directory.st_uid == getuid(), (directory.st_mode & 0o022) == 0,
          directory.st_dev >= 0, directory.st_ino > 0 else { return nil }
    let facts = UntitledDirectoryFacts(directoryDev: UInt64(directory.st_dev), directoryIno: UInt64(directory.st_ino))
    guard facts.directoryDev <= 9_007_199_254_740_991, facts.directoryIno <= 9_007_199_254_740_991 else { return nil }
    return facts
}

private func canonicalTaskOutputDirectoryMatches(_ path: String, canonical: String) -> Bool {
    if posixPathBytesEqual(path, canonical) { return true }
    let knownMacAlias = path == "/tmp" || path.hasPrefix("/tmp/") || path.hasPrefix("/var/")
    return knownMacAlias && posixPathBytesEqual(canonical, "/private" + path)
}

private func untitledTargetIsAbsent(outputDirectory: String, taskID: String, directoryFacts expected: UntitledDirectoryFacts) -> Bool {
    guard let name = firstSaveDocumentName(taskID), inspectUntitledOutputDirectory(outputDirectory, taskID: taskID) == expected else {
        return false
    }
    let target = appendPOSIXPath(outputDirectory, name)
    var targetStat = stat()
    if lstat(target, &targetStat) == 0 { return false }
    return errno == ENOENT
}

private func isOwnedRunDirectoryName(_ name: String) -> Bool {
    let prefix = "cu-owned-document-"
    guard name.hasPrefix(prefix) else { return false }
    let suffix = name.dropFirst(prefix.count).utf8
    return suffix.count == 6 && suffix.allSatisfy {
        ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122)
    }
}

private func inspectPrivateDocumentFacts(_ path: String) -> PrivateDocumentFactsInspection {
    guard path.hasPrefix("/"), path.count > 1, !path.hasSuffix("/") else {
        return .rejected(.nonStandardDocumentPath)
    }
    let directoryPath = deletingPOSIXLastPathComponent(path)
    let name = lastPOSIXPathComponent(path)
    guard isAllowedOwnedDocumentName(name) else { return .rejected(.disallowedDocumentName) }
    guard let documentRealPath = posixRealpath(path), posixPathBytesEqual(documentRealPath, path) else {
        return .rejected(.nonCanonicalDocumentPath)
    }
    guard let directoryRealPath = posixRealpath(directoryPath), posixPathBytesEqual(directoryRealPath, directoryPath) else {
        return .rejected(.nonCanonicalDirectoryPath)
    }
    guard let temporaryRoot = posixRealpath(NSTemporaryDirectory()) else {
        return .rejected(.temporaryRootUnavailable)
    }
    guard posixPathHasBytePrefix(directoryPath, temporaryRoot + "/") else {
        return .rejected(.outsideCanonicalTemporaryRoot)
    }
    guard isOwnedRunDirectoryName(lastPOSIXPathComponent(directoryPath)) else {
        return .rejected(.disallowedRunDirectoryName)
    }
    guard (try? FileManager.default.contentsOfDirectory(atPath: directoryPath)) == [name] else {
        return .rejected(.directoryContentsMismatch)
    }
    var directory = stat()
    var document = stat()
    guard lstat(directoryPath, &directory) == 0 else { return .rejected(.directoryStatUnavailable) }
    guard lstat(path, &document) == 0 else { return .rejected(.documentStatUnavailable) }
    guard (directory.st_mode & S_IFMT) == S_IFDIR else { return .rejected(.directoryIsNotDirectory) }
    guard (document.st_mode & S_IFMT) == S_IFREG else { return .rejected(.documentIsNotRegularFile) }
    guard directory.st_uid == getuid() else { return .rejected(.directoryOwnerMismatch) }
    guard document.st_uid == getuid() else { return .rejected(.documentOwnerMismatch) }
    guard (directory.st_mode & 0o777) == 0o700 else { return .rejected(.directoryPermissionsMismatch) }
    guard (document.st_mode & 0o777) == 0o600 else { return .rejected(.documentPermissionsMismatch) }
    guard document.st_nlink == 1 else { return .rejected(.linkedDocument) }
    guard document.st_size >= 0 else { return .rejected(.negativeDocumentSize) }
    guard document.st_size <= off_t(maximumDocumentBytes) else { return .rejected(.documentTooLarge) }
    let facts = PrivateDocumentFacts(documentDev: UInt64(document.st_dev), documentIno: UInt64(document.st_ino),
        directoryDev: UInt64(directory.st_dev), directoryIno: UInt64(directory.st_ino), size: Int(document.st_size),
        modifiedSeconds: Int64(document.st_mtimespec.tv_sec), modifiedNanoseconds: Int64(document.st_mtimespec.tv_nsec),
        changedSeconds: Int64(document.st_ctimespec.tv_sec), changedNanoseconds: Int64(document.st_ctimespec.tv_nsec))
    guard [facts.documentDev, facts.documentIno, facts.directoryDev, facts.directoryIno]
        .allSatisfy({ $0 <= 9_007_199_254_740_991 }) else { return .rejected(.unsafeIdentityNumber) }
    return .accepted(facts)
}

private func privateDocumentFacts(_ path: String) -> PrivateDocumentFacts? {
    guard case .accepted(let facts) = inspectPrivateDocumentFacts(path) else { return nil }
    return facts
}

private func catalogDocumentFacts(_ path: String, authorizedBy launch: CatalogLaunchScope,
                                  expected: CatalogLaunchFileIdentity) -> PrivateDocumentFacts? {
    guard isAllowedFirstSaveTaskID(launch.taskID),
          let expectedName = firstSaveDocumentName(launch.taskID),
          launch.documentName == expectedName,
          launch.documentPath == appendPOSIXPath(launch.outputDirectory, expectedName),
          path == launch.documentPath,
          launch.targetFileAbsent, launch.noDocumentURLSupplied, launch.noInputAuthority,
          expected.directoryDev == launch.directoryDev, expected.directoryIno == launch.directoryIno,
          expected.documentDev <= 9_007_199_254_740_991,
          expected.documentIno > 0, expected.documentIno <= 9_007_199_254_740_991,
          expected.directoryDev <= 9_007_199_254_740_991,
          expected.directoryIno > 0, expected.directoryIno <= 9_007_199_254_740_991,
          let realDocument = posixRealpath(path), posixPathBytesEqual(realDocument, path),
          let realDirectory = posixRealpath(launch.outputDirectory),
          posixPathBytesEqual(realDirectory, launch.outputDirectory),
          path == appendPOSIXPath(realDirectory, expectedName) else { return nil }

    var directory = stat()
    var document = stat()
    guard lstat(launch.outputDirectory, &directory) == 0,
          lstat(path, &document) == 0,
          (directory.st_mode & S_IFMT) == S_IFDIR,
          (document.st_mode & S_IFMT) == S_IFREG,
          directory.st_uid == getuid(), document.st_uid == getuid(),
          (directory.st_mode & 0o022) == 0,
          (document.st_mode & 0o777) == 0o600,
          document.st_nlink == 1, document.st_size >= 1, document.st_size <= 2048,
          directory.st_dev >= 0, document.st_dev == directory.st_dev,
          UInt64(directory.st_dev) == expected.directoryDev,
          UInt64(directory.st_ino) == expected.directoryIno,
          UInt64(document.st_dev) == expected.documentDev,
          UInt64(document.st_ino) == expected.documentIno else { return nil }
    return PrivateDocumentFacts(documentDev: UInt64(document.st_dev), documentIno: UInt64(document.st_ino),
        directoryDev: UInt64(directory.st_dev), directoryIno: UInt64(directory.st_ino), size: Int(document.st_size),
        modifiedSeconds: Int64(document.st_mtimespec.tv_sec), modifiedNanoseconds: Int64(document.st_mtimespec.tv_nsec),
        changedSeconds: Int64(document.st_ctimespec.tv_sec), changedNanoseconds: Int64(document.st_ctimespec.tv_nsec))
}

private func readPrivateOwnedDocument(_ path: String) -> (bytes: Data, facts: PrivateDocumentFacts)? {
    guard let before = privateDocumentFacts(path) else { return nil }
    let descriptor = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { return nil }
    defer { _ = close(descriptor) }
    var opened = stat()
    guard fstat(descriptor, &opened) == 0,
          UInt64(opened.st_dev) == before.documentDev, UInt64(opened.st_ino) == before.documentIno,
          opened.st_uid == getuid(), opened.st_nlink == 1,
          (opened.st_mode & S_IFMT) == S_IFREG, (opened.st_mode & 0o777) == 0o600,
          opened.st_size == off_t(before.size) else { return nil }
    var storage = [UInt8](repeating: 0, count: maximumDocumentBytes + 1)
    let count = storage.withUnsafeMutableBytes { buffer -> Int in
        guard let base = buffer.baseAddress else { return -1 }
        var total = 0
        while total < buffer.count {
            let received = Darwin.read(descriptor, base.advanced(by: total), buffer.count - total)
            if received == 0 { break }
            if received < 0 {
                if errno == EINTR { continue }
                return -1
            }
            total += received
        }
        return total
    }
    guard count == before.size, count <= maximumDocumentBytes else { return nil }
    var after = stat()
    guard fstat(descriptor, &after) == 0,
          after.st_dev == opened.st_dev, after.st_ino == opened.st_ino,
          after.st_size == opened.st_size,
          privateDocumentFacts(path) == before else { return nil }
    return (Data(storage.prefix(count)), before)
}

private func readCatalogOwnedDocument(_ path: String, authorizedBy launch: CatalogLaunchScope,
                                      expected: CatalogLaunchFileIdentity,
                                      sha256 expectedSHA256: String) -> (bytes: Data, facts: PrivateDocumentFacts)? {
    guard expectedSHA256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
          let before = catalogDocumentFacts(path, authorizedBy: launch, expected: expected) else { return nil }
    let descriptor = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { return nil }
    defer { _ = close(descriptor) }
    var opened = stat()
    guard fstat(descriptor, &opened) == 0,
          UInt64(opened.st_dev) == before.documentDev, UInt64(opened.st_ino) == before.documentIno,
          opened.st_uid == getuid(), opened.st_nlink == 1,
          (opened.st_mode & S_IFMT) == S_IFREG, (opened.st_mode & 0o777) == 0o600,
          opened.st_size == off_t(before.size),
          Int64(opened.st_mtimespec.tv_sec) == before.modifiedSeconds,
          Int64(opened.st_mtimespec.tv_nsec) == before.modifiedNanoseconds,
          Int64(opened.st_ctimespec.tv_sec) == before.changedSeconds,
          Int64(opened.st_ctimespec.tv_nsec) == before.changedNanoseconds else { return nil }
    var storage = [UInt8](repeating: 0, count: 2049)
    let count = storage.withUnsafeMutableBytes { buffer -> Int in
        guard let base = buffer.baseAddress else { return -1 }
        var total = 0
        while total < buffer.count {
            let received = Darwin.read(descriptor, base.advanced(by: total), buffer.count - total)
            if received == 0 { break }
            if received < 0 {
                if errno == EINTR { continue }
                return -1
            }
            total += received
        }
        return total
    }
    guard count == before.size, count <= 2048 else { return nil }
    let bytes = Data(storage.prefix(count))
    let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    var after = stat()
    guard digest == expectedSHA256,
          fstat(descriptor, &after) == 0,
          after.st_dev == opened.st_dev, after.st_ino == opened.st_ino, after.st_size == opened.st_size,
          after.st_mtimespec.tv_sec == opened.st_mtimespec.tv_sec,
          after.st_mtimespec.tv_nsec == opened.st_mtimespec.tv_nsec,
          after.st_ctimespec.tv_sec == opened.st_ctimespec.tv_sec,
          after.st_ctimespec.tv_nsec == opened.st_ctimespec.tv_nsec,
          catalogDocumentFacts(path, authorizedBy: launch, expected: expected) == before else { return nil }
    return (bytes, before)
}

private func existingCatalogDocumentFacts(_ path: String,
                                          authorizedBy launch: ExistingCatalogLaunchScope) -> PrivateDocumentFacts? {
    guard UUID(uuidString: launch.runID)?.uuidString.lowercased() == launch.runID,
          isAllowedExistingOverwriteTaskID(launch.taskID),
          let expectedName = existingOverwriteDocumentName(launch.taskID),
          launch.documentName == expectedName,
          launch.documentPath == appendPOSIXPath(launch.outputDirectory, expectedName),
          path == launch.documentPath,
          launch.outputDirectory.hasPrefix("/"), launch.outputDirectory.count > 1,
          !launch.outputDirectory.hasSuffix("/"),
          !launch.outputDirectory.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
          !launch.outputDirectory.split(separator: "/").contains(".."),
          posixRealpath(launch.outputDirectory).map({ posixPathBytesEqual($0, launch.outputDirectory) }) == true,
          posixRealpath(path).map({ posixPathBytesEqual($0, path) }) == true,
          launch.fileIdentity.documentIno > 0,
          launch.fileIdentity.directoryIno > 0,
          [launch.fileIdentity.documentDev, launch.fileIdentity.documentIno,
           launch.fileIdentity.directoryDev, launch.fileIdentity.directoryIno]
            .allSatisfy({ $0 <= 9_007_199_254_740_991 }) else { return nil }

    var directory = stat()
    var document = stat()
    guard lstat(launch.outputDirectory, &directory) == 0,
          lstat(path, &document) == 0,
          (directory.st_mode & S_IFMT) == S_IFDIR,
          (document.st_mode & S_IFMT) == S_IFREG,
          directory.st_uid == getuid(), document.st_uid == getuid(),
          (directory.st_mode & 0o022) == 0,
          (document.st_mode & 0o777) == 0o600,
          document.st_nlink == 1, document.st_size >= 1, document.st_size <= 2048,
          directory.st_dev >= 0, document.st_dev == directory.st_dev,
          UInt64(directory.st_dev) == launch.fileIdentity.directoryDev,
          UInt64(directory.st_ino) == launch.fileIdentity.directoryIno,
          UInt64(document.st_dev) == launch.fileIdentity.documentDev,
          UInt64(document.st_ino) == launch.fileIdentity.documentIno else { return nil }
    return PrivateDocumentFacts(documentDev: UInt64(document.st_dev), documentIno: UInt64(document.st_ino),
        directoryDev: UInt64(directory.st_dev), directoryIno: UInt64(directory.st_ino), size: Int(document.st_size),
        modifiedSeconds: Int64(document.st_mtimespec.tv_sec), modifiedNanoseconds: Int64(document.st_mtimespec.tv_nsec),
        changedSeconds: Int64(document.st_ctimespec.tv_sec), changedNanoseconds: Int64(document.st_ctimespec.tv_nsec))
}

private func readExistingOverwriteOwnedDocument(
    _ path: String,
    authorizedBy launch: ExistingCatalogLaunchScope
) -> (bytes: Data, facts: PrivateDocumentFacts)? {
    guard launch.documentSHA256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
          let before = existingCatalogDocumentFacts(path, authorizedBy: launch) else { return nil }
    let descriptor = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { return nil }
    defer { _ = close(descriptor) }
    var opened = stat()
    guard fstat(descriptor, &opened) == 0,
          UInt64(opened.st_dev) == before.documentDev, UInt64(opened.st_ino) == before.documentIno,
          opened.st_uid == getuid(), opened.st_nlink == 1,
          (opened.st_mode & S_IFMT) == S_IFREG, (opened.st_mode & 0o777) == 0o600,
          opened.st_size == off_t(before.size),
          Int64(opened.st_mtimespec.tv_sec) == before.modifiedSeconds,
          Int64(opened.st_mtimespec.tv_nsec) == before.modifiedNanoseconds,
          Int64(opened.st_ctimespec.tv_sec) == before.changedSeconds,
          Int64(opened.st_ctimespec.tv_nsec) == before.changedNanoseconds else { return nil }
    var storage = [UInt8](repeating: 0, count: 2049)
    let count = storage.withUnsafeMutableBytes { buffer -> Int in
        guard let base = buffer.baseAddress else { return -1 }
        var total = 0
        while total < buffer.count {
            let received = Darwin.read(descriptor, base.advanced(by: total), buffer.count - total)
            if received == 0 { break }
            if received < 0 {
                if errno == EINTR { continue }
                return -1
            }
            total += received
        }
        return total
    }
    guard count == before.size, count <= 2048 else { return nil }
    let bytes = Data(storage.prefix(count))
    let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    var after = stat()
    guard digest == launch.documentSHA256,
          fstat(descriptor, &after) == 0,
          after.st_dev == opened.st_dev, after.st_ino == opened.st_ino, after.st_size == opened.st_size,
          after.st_mtimespec.tv_sec == opened.st_mtimespec.tv_sec,
          after.st_mtimespec.tv_nsec == opened.st_mtimespec.tv_nsec,
          after.st_ctimespec.tv_sec == opened.st_ctimespec.tv_sec,
          after.st_ctimespec.tv_nsec == opened.st_ctimespec.tv_nsec,
          existingCatalogDocumentFacts(path, authorizedBy: launch) == before else { return nil }
    return (bytes, before)
}

private struct SelfTestPathIdentity: Equatable {
    let device: UInt64
    let inode: UInt64
    let fileType: mode_t
}

private func selfTestPathIdentity(_ path: String) -> SelfTestPathIdentity? {
    var status = stat()
    guard lstat(path, &status) == 0, status.st_uid == getuid() else { return nil }
    return SelfTestPathIdentity(device: UInt64(status.st_dev), inode: UInt64(status.st_ino),
        fileType: status.st_mode & S_IFMT)
}

private func removeSelfTestEntry(_ path: String, identity: SelfTestPathIdentity) -> Bool {
    var status = stat()
    guard lstat(path, &status) == 0, status.st_uid == getuid(),
          UInt64(status.st_dev) == identity.device, UInt64(status.st_ino) == identity.inode,
          status.st_mode & S_IFMT == identity.fileType else { return false }
    if identity.fileType == S_IFDIR {
        guard (status.st_mode & 0o777) == 0o700,
              (try? FileManager.default.contentsOfDirectory(atPath: path))?.isEmpty == true else { return false }
        return rmdir(path) == 0
    }
    return unlink(path) == 0
}

private func writeSelfTestBytes(_ path: String, _ bytes: Data, exclusive: Bool) -> Bool {
    let flags = O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC | (exclusive ? O_EXCL : O_TRUNC)
    let descriptor = open(path, flags, 0o600)
    guard descriptor >= 0 else { return false }
    defer { _ = close(descriptor) }
    guard fchmod(descriptor, 0o600) == 0 else { return false }
    let written = bytes.withUnsafeBytes { buffer -> Bool in
        guard let base = buffer.baseAddress else { return buffer.isEmpty }
        var offset = 0
        while offset < buffer.count {
            let count = Darwin.write(descriptor, base.advanced(by: offset), buffer.count - offset)
            if count < 0 {
                if errno == EINTR { continue }
                return false
            }
            if count == 0 { return false }
            offset += count
        }
        return true
    }
    return written && fsync(descriptor) == 0
}

private func makeSelfTestOwnedDirectory() -> String? {
    let templatePath = appendPOSIXPath(NSTemporaryDirectory(), "cu-owned-document-XXXXXX")
    var template = templatePath.utf8CString
    guard let rawPath = template.withUnsafeMutableBufferPointer({ buffer -> String? in
        guard let base = buffer.baseAddress, mkdtemp(base) != nil else { return nil }
        return String(cString: base)
    }) else { return nil }
    guard let path = posixRealpath(rawPath) else {
        _ = rmdir(rawPath)
        return nil
    }
    guard isOwnedRunDirectoryName(lastPOSIXPathComponent(path)) else {
        _ = rmdir(rawPath)
        return nil
    }
    var status = stat()
    guard lstat(path, &status) == 0, (status.st_mode & S_IFMT) == S_IFDIR,
          status.st_uid == getuid(), (status.st_mode & 0o777) == 0o700 else {
        _ = rmdir(path)
        return nil
    }
    return path
}

/// Exercises the same canonical path, mode, link-count and byte checks as a
/// production launch, using only a fresh private temp directory and no app IO.
private func ownedDocumentFilesystemSelfTest() -> Int {
    guard let directory = makeSelfTestOwnedDirectory() else { return 1 }
    guard let directoryIdentity = selfTestPathIdentity(directory) else { return 2 }
    var created: [(String, SelfTestPathIdentity)] = []
    defer {
        var status = stat()
        if lstat(directory, &status) == 0, status.st_uid == getuid(),
           UInt64(status.st_dev) == directoryIdentity.device, UInt64(status.st_ino) == directoryIdentity.inode,
           status.st_mode & S_IFMT == directoryIdentity.fileType {
            _ = chmod(directory, 0o700)
        }
        for (path, identity) in created.reversed() { _ = removeSelfTestEntry(path, identity: identity) }
        _ = removeSelfTestEntry(directory, identity: directoryIdentity)
    }
    func create(_ name: String, _ bytes: Data) -> (String, SelfTestPathIdentity)? {
        let path = appendPOSIXPath(directory, name)
        guard writeSelfTestBytes(path, bytes, exclusive: true), let identity = selfTestPathIdentity(path) else { return nil }
        created.append((path, identity))
        return (path, identity)
    }
    func removeCreated(_ path: String, _ identity: SelfTestPathIdentity) -> Bool {
        guard let index = created.lastIndex(where: { $0.0 == path && $0.1 == identity }),
              removeSelfTestEntry(path, identity: identity) else { return false }
        created.remove(at: index)
        return true
    }

    for (index, name) in (["document.txt"] + (1...20).map({ String(format: "cu-mvp-textedit-%02d.txt", $0) })).enumerated() {
        let bytes = Data("initial bytes for \(name)\n".utf8)
        let code = 100 + index * 10
        guard let (path, identity) = create(name, bytes), isAllowedOwnedDocumentName(name) else { return code }
        let facts: PrivateDocumentFacts
        switch inspectPrivateDocumentFacts(path) {
        case .accepted(let acceptedFacts): facts = acceptedFacts
        case .rejected(let failure): return 1_000 + index * 100 + failure.rawValue
        }
        guard let read = readPrivateOwnedDocument(path) else { return 2_000 + index * 10 }
        guard facts == read.facts, facts.documentDev == identity.device, facts.documentIno == identity.inode else {
            return 3_000 + index * 10
        }
        guard read.bytes == bytes else { return 4_000 + index * 10 }
        guard SHA256.hash(data: read.bytes).map({ String(format: "%02x", $0) }).joined()
                == SHA256.hash(data: bytes).map({ String(format: "%02x", $0) }).joined() else { return 5_000 + index * 10 }
        guard removeCreated(path, identity) else { return 6_000 + index }
    }

    guard let untitledFacts = inspectUntitledOutputDirectory(directory, taskID: "TEXTEDIT-01"),
          untitledTargetIsAbsent(outputDirectory: directory, taskID: "TEXTEDIT-01", directoryFacts: untitledFacts),
          inspectUntitledOutputDirectory(directory, taskID: "TEXTEDIT-11") == nil,
          inspectUntitledOutputDirectory(directory, taskID: "TEXTEDIT-00") == nil else { return 56 }
    guard let (firstSavePath, firstSaveIdentity) = create("cu-mvp-textedit-01.txt", Data("saved\n".utf8)),
          !untitledTargetIsAbsent(outputDirectory: directory, taskID: "TEXTEDIT-01", directoryFacts: untitledFacts),
          removeCreated(firstSavePath, firstSaveIdentity),
          untitledTargetIsAbsent(outputDirectory: directory, taskID: "TEXTEDIT-01", directoryFacts: untitledFacts) else { return 57 }

    let rawTempRoot = NSTemporaryDirectory()
    let rawTempRootPath = trimPOSIXTrailingSlashes(rawTempRoot)
    guard let canonicalTempRoot = posixRealpath(rawTempRootPath) else { return 50 }
    let directoryPath = appendPOSIXPath(directory, "document.txt")
    guard posixPathBytesEqual(posixRealpath(directory) ?? "", directory),
          posixPathHasBytePrefix(directory, canonicalTempRoot + "/"),
          privateDocumentFacts(directoryPath) == nil else { return 50 }
    guard let (bytesPath, bytesIdentity) = create("document.txt", Data("initial\n".utf8)) else { return 51 }
    guard let initialRead = readPrivateOwnedDocument(bytesPath), initialRead.bytes == Data("initial\n".utf8) else { return 52 }
    guard writeSelfTestBytes(bytesPath, Data("changed\n".utf8), exclusive: false),
          let changedRead = readPrivateOwnedDocument(bytesPath), changedRead.bytes == Data("changed\n".utf8),
          SHA256.hash(data: changedRead.bytes) != SHA256.hash(data: Data("initial\n".utf8)) else { return 53 }
    let tempAliasDirectory = appendPOSIXPath(rawTempRootPath, lastPOSIXPathComponent(directory))
    if !posixPathBytesEqual(tempAliasDirectory, directory),
       let resolvedAlias = posixRealpath(tempAliasDirectory), posixPathBytesEqual(resolvedAlias, directory) {
        let aliasDocumentPath = appendPOSIXPath(tempAliasDirectory, "document.txt")
        guard privateDocumentFacts(aliasDocumentPath) == nil,
              readPrivateOwnedDocument(aliasDocumentPath) == nil else { return 54 }
    }

    guard chmod(directory, 0o755) == 0 else { return 60 }
    guard privateDocumentFacts(bytesPath) == nil, readPrivateOwnedDocument(bytesPath) == nil else { return 61 }
    guard chmod(directory, 0o700) == 0 else { return 62 }
    guard chmod(bytesPath, 0o644) == 0 else { return 63 }
    guard privateDocumentFacts(bytesPath) == nil, readPrivateOwnedDocument(bytesPath) == nil else { return 64 }
    guard chmod(bytesPath, 0o600) == 0 else { return 65 }
    guard removeCreated(bytesPath, bytesIdentity) else { return 66 }

    let oversizedBytes = Data(repeating: 0x78, count: maximumDocumentBytes + 1)
    guard let (oversizedPath, oversizedIdentity) = create("document.txt", oversizedBytes) else { return 67 }
    guard privateDocumentFacts(oversizedPath) == nil, readPrivateOwnedDocument(oversizedPath) == nil else { return 68 }
    guard removeCreated(oversizedPath, oversizedIdentity) else { return 69 }

    let symlinkTarget = appendPOSIXPath(canonicalTempRoot, "cu-owned-document-selftest-\(UUID().uuidString).txt")
    guard let (targetPath, targetIdentity) = createExternalTarget(symlinkTarget, Data("target\n".utf8)) else { return 70 }
    defer { _ = removeSelfTestEntry(targetPath, identity: targetIdentity) }
    let symlinkPath = appendPOSIXPath(directory, "document.txt")
    guard symlink(targetPath, symlinkPath) == 0, let symlinkIdentity = selfTestPathIdentity(symlinkPath) else { return 71 }
    created.append((symlinkPath, symlinkIdentity))
    guard privateDocumentFacts(symlinkPath) == nil, readPrivateOwnedDocument(symlinkPath) == nil,
          removeCreated(symlinkPath, symlinkIdentity) else { return 72 }

    let externalHardlink = appendPOSIXPath(canonicalTempRoot,
        "cu-owned-document-selftest-hardlink-\(UUID().uuidString).txt")
    guard let (originalPath, originalIdentity) = create("cu-mvp-textedit-01.txt", Data("linked\n".utf8)),
          link(originalPath, externalHardlink) == 0 else { return 73 }
    guard let externalIdentity = selfTestPathIdentity(externalHardlink) else {
        _ = removeSelfTestEntry(externalHardlink, identity: originalIdentity)
        return 74
    }
    defer { _ = removeSelfTestEntry(externalHardlink, identity: externalIdentity) }
    guard privateDocumentFacts(originalPath) == nil, readPrivateOwnedDocument(originalPath) == nil,
          removeSelfTestEntry(externalHardlink, identity: externalIdentity),
          removeCreated(originalPath, originalIdentity) else { return 75 }

    let catalogBytes = Data("promoted catalog bytes\n".utf8)
    guard let (catalogPath, catalogIdentity) = create("cu-mvp-textedit-01.txt", catalogBytes),
          chmod(directory, 0o755) == 0 else { return 76 }
    var catalogDirectory = stat()
    guard lstat(directory, &catalogDirectory) == 0 else { return 77 }
    let catalogScope = CatalogLaunchScope(taskID: "TEXTEDIT-01", outputDirectory: directory,
        documentName: "cu-mvp-textedit-01.txt", documentPath: catalogPath,
        directoryDev: UInt64(catalogDirectory.st_dev), directoryIno: UInt64(catalogDirectory.st_ino),
        targetFileAbsent: true, noDocumentURLSupplied: true, noInputAuthority: true)
    let catalogFileIdentity = CatalogLaunchFileIdentity(documentDev: catalogIdentity.device, documentIno: catalogIdentity.inode,
        directoryDev: catalogScope.directoryDev, directoryIno: catalogScope.directoryIno)
    let catalogDigest = SHA256.hash(data: catalogBytes).map { String(format: "%02x", $0) }.joined()
    guard let catalogRead = readCatalogOwnedDocument(catalogPath, authorizedBy: catalogScope,
          expected: catalogFileIdentity, sha256: catalogDigest), catalogRead.bytes == catalogBytes,
          catalogRead.facts.documentIno == catalogIdentity.inode else { return 78 }
    guard readCatalogOwnedDocument(catalogPath, authorizedBy: catalogScope, expected: catalogFileIdentity,
          sha256: String(repeating: "0", count: 64)) == nil else { return 79 }
    guard chmod(directory, 0o775) == 0,
          readCatalogOwnedDocument(catalogPath, authorizedBy: catalogScope, expected: catalogFileIdentity,
              sha256: catalogDigest) == nil,
          chmod(directory, 0o755) == 0 else { return 80 }
    guard chmod(catalogPath, 0o644) == 0,
          readCatalogOwnedDocument(catalogPath, authorizedBy: catalogScope, expected: catalogFileIdentity,
              sha256: catalogDigest) == nil,
          chmod(catalogPath, 0o600) == 0 else { return 81 }
    let wrongDirectory = CatalogLaunchScope(taskID: catalogScope.taskID, outputDirectory: catalogScope.outputDirectory,
        documentName: catalogScope.documentName, documentPath: catalogScope.documentPath,
        directoryDev: catalogScope.directoryDev, directoryIno: catalogScope.directoryIno + 1,
        targetFileAbsent: true, noDocumentURLSupplied: true, noInputAuthority: true)
    guard readCatalogOwnedDocument(catalogPath, authorizedBy: wrongDirectory, expected: catalogFileIdentity,
          sha256: catalogDigest) == nil else { return 82 }
    let wrongTask = CatalogLaunchScope(taskID: "TEXTEDIT-02", outputDirectory: catalogScope.outputDirectory,
        documentName: catalogScope.documentName, documentPath: catalogScope.documentPath,
        directoryDev: catalogScope.directoryDev, directoryIno: catalogScope.directoryIno,
        targetFileAbsent: true, noDocumentURLSupplied: true, noInputAuthority: true)
    guard readCatalogOwnedDocument(catalogPath, authorizedBy: wrongTask, expected: catalogFileIdentity,
          sha256: catalogDigest) == nil else { return 83 }
    let wrongAbsence = CatalogLaunchScope(taskID: catalogScope.taskID, outputDirectory: catalogScope.outputDirectory,
        documentName: catalogScope.documentName, documentPath: catalogScope.documentPath,
        directoryDev: catalogScope.directoryDev, directoryIno: catalogScope.directoryIno,
        targetFileAbsent: false, noDocumentURLSupplied: true, noInputAuthority: true)
    let wrongName = CatalogLaunchScope(taskID: catalogScope.taskID, outputDirectory: catalogScope.outputDirectory,
        documentName: "cu-mvp-textedit-02.txt", documentPath: catalogScope.documentPath,
        directoryDev: catalogScope.directoryDev, directoryIno: catalogScope.directoryIno,
        targetFileAbsent: true, noDocumentURLSupplied: true, noInputAuthority: true)
    guard readCatalogOwnedDocument(catalogPath, authorizedBy: wrongAbsence, expected: catalogFileIdentity,
          sha256: catalogDigest) == nil,
          readCatalogOwnedDocument(catalogPath, authorizedBy: wrongName, expected: catalogFileIdentity,
              sha256: catalogDigest) == nil else { return 84 }
    guard removeCreated(catalogPath, catalogIdentity),
          writeSelfTestBytes(catalogPath, catalogBytes, exclusive: true),
          let replacementIdentity = selfTestPathIdentity(catalogPath) else { return 85 }
    created.append((catalogPath, replacementIdentity))
    guard readCatalogOwnedDocument(catalogPath, authorizedBy: catalogScope, expected: catalogFileIdentity,
          sha256: catalogDigest) == nil else { return 86 }

    let existingBytes = Data("frozen disposable seed\n".utf8)
    guard let (existingPath, existingIdentity) = create("cu-mvp-textedit-11.txt", existingBytes) else { return 88 }
    var existingDirectory = stat()
    guard lstat(directory, &existingDirectory) == 0 else { return 89 }
    let existingFileIdentity = CatalogLaunchFileIdentity(
        documentDev: existingIdentity.device, documentIno: existingIdentity.inode,
        directoryDev: UInt64(existingDirectory.st_dev), directoryIno: UInt64(existingDirectory.st_ino))
    let existingDigest = SHA256.hash(data: existingBytes).map { String(format: "%02x", $0) }.joined()
    let existingScope = ExistingCatalogLaunchScope(ExistingCatalogLaunchCommand(
        runID: "6e653e8d-fdb1-4205-8ef7-df890c83879b", taskID: "TEXTEDIT-11",
        outputDirectory: directory, documentName: "cu-mvp-textedit-11.txt", documentPath: existingPath,
        documentSHA256: existingDigest, fileIdentity: existingFileIdentity))
    guard let existingRead = readExistingOverwriteOwnedDocument(existingPath, authorizedBy: existingScope),
          existingRead.bytes == existingBytes, existingRead.facts.documentIno == existingIdentity.inode else { return 90 }
    let wrongExistingHash = ExistingCatalogLaunchScope(ExistingCatalogLaunchCommand(
        runID: existingScope.runID, taskID: existingScope.taskID,
        outputDirectory: existingScope.outputDirectory, documentName: existingScope.documentName,
        documentPath: existingScope.documentPath, documentSHA256: String(repeating: "0", count: 64),
        fileIdentity: existingScope.fileIdentity))
    let wrongExistingTask = ExistingCatalogLaunchScope(ExistingCatalogLaunchCommand(
        runID: existingScope.runID, taskID: "TEXTEDIT-12",
        outputDirectory: existingScope.outputDirectory, documentName: existingScope.documentName,
        documentPath: existingScope.documentPath, documentSHA256: existingScope.documentSHA256,
        fileIdentity: existingScope.fileIdentity))
    let wrongExistingIdentity = ExistingCatalogLaunchScope(ExistingCatalogLaunchCommand(
        runID: existingScope.runID, taskID: existingScope.taskID,
        outputDirectory: existingScope.outputDirectory, documentName: existingScope.documentName,
        documentPath: existingScope.documentPath, documentSHA256: existingScope.documentSHA256,
        fileIdentity: CatalogLaunchFileIdentity(documentDev: existingFileIdentity.documentDev,
            documentIno: existingFileIdentity.documentIno + 1,
            directoryDev: existingFileIdentity.directoryDev, directoryIno: existingFileIdentity.directoryIno)))
    guard readExistingOverwriteOwnedDocument(existingPath, authorizedBy: wrongExistingHash) == nil,
          readExistingOverwriteOwnedDocument(existingPath, authorizedBy: wrongExistingTask) == nil,
          readExistingOverwriteOwnedDocument(existingPath, authorizedBy: wrongExistingIdentity) == nil else { return 91 }
    guard chmod(directory, 0o700) == 0 else { return 87 }
    return 0
}

private func createExternalTarget(_ path: String, _ bytes: Data) -> (String, SelfTestPathIdentity)? {
    guard writeSelfTestBytes(path, bytes, exclusive: true), let identity = selfTestPathIdentity(path) else { return nil }
    return (path, identity)
}

private func pathForPID(_ pid: Int32) -> String? {
    guard pid > 0 else { return nil }
    var buffer = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
    return normalizedPath(String(decoding: buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
}

private func processIdentity(_ pid: Int32) -> ProcessIdentity? {
    guard pid > 0 else { return nil }
    var stamp = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &stamp, size) == size,
          let executablePath = pathForPID(pid) else { return nil }
    let parentPID = Int32(stamp.pbi_ppid)
    return ProcessIdentity(
        pid: pid,
        parentPID: parentPID,
        startSeconds: Int64(stamp.pbi_start_tvsec),
        startMicroseconds: Int64(stamp.pbi_start_tvusec),
        executablePath: executablePath,
        parentExecutablePath: pathForPID(parentPID)
    )
}

private func allProcessPIDs() -> [Int32]? {
    let initialBytes = proc_listpids(UInt32(PROC_ALL_PIDS), 0, nil, 0)
    guard initialBytes > 0 else { return nil }
    var capacity = max(4096, Int(initialBytes) / MemoryLayout<pid_t>.stride + 128)
    for _ in 0..<4 {
        var pids = [pid_t](repeating: 0, count: capacity)
        let copied = pids.withUnsafeMutableBufferPointer { buffer in
            proc_listpids(UInt32(PROC_ALL_PIDS), 0, buffer.baseAddress, Int32(buffer.count * MemoryLayout<pid_t>.stride))
        }
        guard copied > 0 else { return nil }
        if Int(copied) < capacity * MemoryLayout<pid_t>.stride {
            return Array(pids[0..<(Int(copied) / MemoryLayout<pid_t>.stride)].filter { $0 > 0 })
        }
        capacity *= 2
    }
    return nil
}

private func unixMilliseconds() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

@MainActor
private final class OwnedInstance {
    let application: NSRunningApplication
    let identity: ProcessIdentity
    let runID: String

    init(application: NSRunningApplication, identity: ProcessIdentity, runID: String) {
        self.application = application
        self.identity = identity
        self.runID = runID
    }
}

@MainActor
private enum OwnedDocumentLauncherCore {
    fileprivate static func launch(
        launcherID: String,
        launcherIdentity: ProcessIdentity,
        runID: String,
        documentPath: String,
        documentSHA256: String,
        catalogLaunch: (authority: CatalogLaunchScope, fileIdentity: CatalogLaunchFileIdentity)? = nil,
        existingCatalogLaunch: ExistingCatalogLaunchScope? = nil
    ) async throws -> (instance: OwnedInstance, receipt: LaunchReceipt) {
        guard UUID(uuidString: runID)?.uuidString.lowercased() == runID,
              documentSHA256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
              !(catalogLaunch != nil && existingCatalogLaunch != nil) else {
            throw LauncherError.invalidCommand
        }
        let applicationURL = URL(fileURLWithPath: textEditApplicationPath)
        let executablePath = normalizedPath(textEditExecutablePath)
        let documentURL = URL(fileURLWithPath: documentPath).standardizedFileURL
        let resolvedDocumentPath = normalizedPath(documentURL.path)
        let document: (bytes: Data, facts: PrivateDocumentFacts)?
        if let catalogLaunch {
            document = readCatalogOwnedDocument(documentPath, authorizedBy: catalogLaunch.authority,
                expected: catalogLaunch.fileIdentity, sha256: documentSHA256)
        } else if let existingCatalogLaunch {
            guard existingCatalogLaunch.runID == runID,
                  existingCatalogLaunch.documentPath == documentPath,
                  existingCatalogLaunch.documentSHA256 == documentSHA256 else {
                throw LauncherError.invalidDocument
            }
            document = readExistingOverwriteOwnedDocument(documentPath, authorizedBy: existingCatalogLaunch)
        } else {
            document = readPrivateOwnedDocument(documentPath)
        }
        guard let document,
              resolvedDocumentPath == documentPath,
              SHA256.hash(data: document.bytes).map({ String(format: "%02x", $0) }).joined() == documentSHA256,
              FileManager.default.fileExists(atPath: executablePath) else {
            throw LauncherError.invalidDocument
        }

        let beforeApplications = NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == textEditBundleID }
        guard let kernelPIDs = allProcessPIDs() else { throw LauncherError.processListUnavailable }
        var preexistingByPID: [Int32: ExistingApplication] = [:]
        for application in beforeApplications {
            let pid = Int32(application.processIdentifier)
            guard pid > 0 else { throw LauncherError.existingProcessIdentityUnavailable }
            guard let identity = processIdentity(pid) else {
                // NSWorkspace may briefly retain an entry after a confirmed
                // exit. Only the kernel's definite absence removes that entry
                // from the preexisting set; permission errors remain unknown.
                let probe = kill(pid, 0)
                let probeError = errno
                if workspaceProcessIsDefinitelyGone(identityAbsent: true, probe: probe,
                    probeError: probeError, secondIdentityAbsent: processIdentity(pid) == nil) { continue }
                throw LauncherError.existingProcessIdentityUnavailable
            }
            preexistingByPID[pid] = ExistingApplication(
                pid: pid,
                bundleIdentifier: application.bundleIdentifier ?? "",
                bundlePath: application.bundleURL.map { normalizedPath($0.path) },
                kernelIdentity: identity
            )
        }
        for pid in kernelPIDs where pathForPID(pid) == executablePath && preexistingByPID[pid] == nil {
            guard let identity = processIdentity(pid) else { throw LauncherError.existingProcessIdentityUnavailable }
            preexistingByPID[pid] = ExistingApplication(
                pid: pid,
                bundleIdentifier: textEditBundleID,
                bundlePath: textEditApplicationPath,
                kernelIdentity: identity
            )
        }

        let preexisting = preexistingByPID.values.sorted { $0.pid < $1.pid }
        let start = unixMilliseconds()
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        configuration.addsToRecentItems = false
        configuration.activates = false
        configuration.arguments = ["-ApplePersistenceIgnoreState", "YES"]
        let application: NSRunningApplication
        do {
            application = try await NSWorkspace.shared.open([documentURL], withApplicationAt: applicationURL, configuration: configuration)
        } catch {
            throw LauncherError.launchUnavailable
        }
        let openCompleted = unixMilliseconds()
        let pid = Int32(application.processIdentifier)
        guard pid > 0,
              application.bundleIdentifier == textEditBundleID,
              application.executableURL.map({ normalizedPath($0.path) }) == executablePath,
              !preexistingByPID.keys.contains(pid),
              let identity = waitForIdentity(pid, executablePath: executablePath, after: start, until: openCompleted + 10_000) else {
            throw LauncherError.identityUnavailableAfterLaunch
        }
        let finish = unixMilliseconds()
        let began = identity.startSeconds * 1000 + identity.startMicroseconds / 1000
        let inInterval = began >= start - 1000 && began <= finish
        guard inInterval else {
            let instance = OwnedInstance(application: application, identity: identity, runID: runID)
            _ = stopOwned(instance: instance, receiptRunID: runID, runID: runID)
            throw LauncherError.launchIntervalMismatch
        }
        if let existingCatalogLaunch,
           readExistingOverwriteOwnedDocument(documentPath, authorizedBy: existingCatalogLaunch) == nil {
            let instance = OwnedInstance(application: application, identity: identity, runID: runID)
            let stopped = stopOwned(instance: instance, receiptRunID: runID, runID: runID)
            if stopped.status == "terminated" || stopped.status == "owned_identity_gone" {
                throw LauncherError.existingCatalogTargetChangedAfterLaunch
            }
            throw LauncherError.existingCatalogTargetStopUnconfirmed
        }
        let receipt = LaunchReceipt(
            version: 1,
            runID: runID,
            launcherID: launcherID,
            launcherIdentity: launcherIdentity,
            targetIdentity: identity,
            bundleIdentifier: textEditBundleID,
            applicationPath: normalizedPath(applicationURL.path),
            executablePath: executablePath,
            documentPath: resolvedDocumentPath,
            documentSHA256: documentSHA256,
            documentDev: document.facts.documentDev,
            documentIno: document.facts.documentIno,
            directoryDev: document.facts.directoryDev,
            directoryIno: document.facts.directoryIno,
            preexistingTextEditPIDs: preexisting.map(\.pid),
            preexistingTextEditApplications: preexisting,
            launchStartUnixMilliseconds: start,
            launchFinishUnixMilliseconds: finish,
            newPIDExcludedFromPreexistingSet: !preexistingByPID.keys.contains(pid),
            targetStartedWithinLaunchInterval: inInterval,
            createsNewApplicationInstance: configuration.createsNewApplicationInstance,
            addsToRecentItems: configuration.addsToRecentItems,
            activatesNewInstance: configuration.activates,
            arguments: configuration.arguments,
            targetParentIsLaunchd: identity.parentPID == 1,
            noInputAuthority: true
        )
        return (OwnedInstance(application: application, identity: identity, runID: runID), receipt)
    }

    fileprivate static func launchUntitled(
        launcherID: String,
        launcherIdentity: ProcessIdentity,
        request: LaunchUntitledCommand
    ) async throws -> (instance: OwnedInstance, receipt: UntitledLaunchReceipt) {
        guard UUID(uuidString: request.runID)?.uuidString.lowercased() == request.runID,
              isAllowedFirstSaveTaskID(request.taskID),
              let documentName = firstSaveDocumentName(request.taskID),
              let directory = inspectUntitledOutputDirectory(request.outputDirectory, taskID: request.taskID),
              untitledTargetIsAbsent(outputDirectory: request.outputDirectory, taskID: request.taskID, directoryFacts: directory),
              FileManager.default.fileExists(atPath: normalizedPath(textEditExecutablePath)) else {
            throw LauncherError.invalidUntitledTarget
        }
        let applicationURL = URL(fileURLWithPath: textEditApplicationPath)
        let executablePath = normalizedPath(textEditExecutablePath)
        let targetPath = appendPOSIXPath(request.outputDirectory, documentName)
        let beforeApplications = NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == textEditBundleID }
        guard let kernelPIDs = allProcessPIDs() else { throw LauncherError.processListUnavailable }
        var preexistingByPID: [Int32: ExistingApplication] = [:]
        for application in beforeApplications {
            let pid = Int32(application.processIdentifier)
            guard pid > 0 else { throw LauncherError.existingProcessIdentityUnavailable }
            guard let identity = processIdentity(pid) else {
                let probe = kill(pid, 0)
                let probeError = errno
                if workspaceProcessIsDefinitelyGone(identityAbsent: true, probe: probe,
                    probeError: probeError, secondIdentityAbsent: processIdentity(pid) == nil) { continue }
                throw LauncherError.existingProcessIdentityUnavailable
            }
            preexistingByPID[pid] = ExistingApplication(
                pid: pid, bundleIdentifier: application.bundleIdentifier ?? "",
                bundlePath: application.bundleURL.map { normalizedPath($0.path) }, kernelIdentity: identity
            )
        }
        for pid in kernelPIDs where pathForPID(pid) == executablePath && preexistingByPID[pid] == nil {
            guard let identity = processIdentity(pid) else { throw LauncherError.existingProcessIdentityUnavailable }
            preexistingByPID[pid] = ExistingApplication(
                pid: pid, bundleIdentifier: textEditBundleID, bundlePath: textEditApplicationPath, kernelIdentity: identity
            )
        }

        let preexisting = preexistingByPID.values.sorted { $0.pid < $1.pid }
        let start = unixMilliseconds()
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        configuration.addsToRecentItems = false
        configuration.activates = false
        configuration.arguments = ["-ApplePersistenceIgnoreState", "YES"]
        let application: NSRunningApplication
        do {
            // The empty URL list is deliberate: do not precreate or open the frozen destination.
            application = try await NSWorkspace.shared.openApplication(at: applicationURL, configuration: configuration)
        } catch {
            throw LauncherError.launchUnavailable
        }
        let openCompleted = unixMilliseconds()
        let pid = Int32(application.processIdentifier)
        guard pid > 0,
              application.bundleIdentifier == textEditBundleID,
              application.executableURL.map({ normalizedPath($0.path) }) == executablePath,
              !preexistingByPID.keys.contains(pid),
              let identity = waitForIdentity(pid, executablePath: executablePath, after: start, until: openCompleted + 10_000) else {
            throw LauncherError.identityUnavailableAfterLaunch
        }
        let finish = unixMilliseconds()
        let began = identity.startSeconds * 1000 + identity.startMicroseconds / 1000
        let inInterval = began >= start - 1000 && began <= finish
        let instance = OwnedInstance(application: application, identity: identity, runID: request.runID)
        guard inInterval else {
            _ = stopOwned(instance: instance, receiptRunID: request.runID, runID: request.runID)
            throw LauncherError.launchIntervalMismatch
        }
        guard untitledTargetIsAbsent(outputDirectory: request.outputDirectory, taskID: request.taskID, directoryFacts: directory) else {
            let stopped = stopOwned(instance: instance, receiptRunID: request.runID, runID: request.runID)
            guard stopped.status == "terminated" || stopped.status == "owned_identity_gone" else {
                throw LauncherError.untitledTargetStopUnconfirmed
            }
            throw LauncherError.untitledTargetChangedAfterLaunch
        }
        let receipt = UntitledLaunchReceipt(
            version: 1, runID: request.runID, launcherID: launcherID, launcherIdentity: launcherIdentity,
            targetIdentity: identity, bundleIdentifier: textEditBundleID,
            applicationPath: normalizedPath(applicationURL.path), executablePath: executablePath,
            taskID: request.taskID, outputDirectory: request.outputDirectory, documentName: documentName,
            documentPath: targetPath, directoryDev: directory.directoryDev, directoryIno: directory.directoryIno,
            preexistingTextEditPIDs: preexisting.map(\.pid), preexistingTextEditApplications: preexisting,
            launchStartUnixMilliseconds: start, launchFinishUnixMilliseconds: finish,
            newPIDExcludedFromPreexistingSet: !preexistingByPID.keys.contains(pid),
            targetStartedWithinLaunchInterval: inInterval,
            createsNewApplicationInstance: configuration.createsNewApplicationInstance,
            addsToRecentItems: configuration.addsToRecentItems, activatesNewInstance: configuration.activates,
            arguments: configuration.arguments, targetParentIsLaunchd: identity.parentPID == 1,
            noDocumentURLSupplied: true, targetFileAbsent: true, noInputAuthority: true
        )
        return (instance, receipt)
    }

    fileprivate static func stopOwned(instance: OwnedInstance?, receiptRunID: String?, runID: String) -> (status: String, pid: Int32?) {
        guard let instance, let receiptRunID, instance.runID == runID, receiptRunID == runID else {
            return ("no_owned_instance", nil)
        }
        let identity = instance.identity
        guard instance.application.processIdentifier == identity.pid,
              instance.application.bundleIdentifier == textEditBundleID,
              instance.application.executableURL.map({ normalizedPath($0.path) }) == identity.executablePath,
              identity.executablePath == normalizedPath(textEditExecutablePath) else {
            return ("unknown", identity.pid)
        }
        if let current = processIdentity(identity.pid), current != identity {
            return ("owned_identity_gone", identity.pid)
        }
        if processIdentity(identity.pid) == nil {
            if kill(identity.pid, 0) == -1 && errno == ESRCH { return ("terminated", identity.pid) }
            return ("unknown", identity.pid)
        }
        guard processIdentity(identity.pid) == identity else { return ("unknown", identity.pid) }
        _ = instance.application.terminate()
        let deadline = DispatchTime.now().uptimeNanoseconds + 5_000_000_000
        while DispatchTime.now().uptimeNanoseconds < deadline {
            if let current = processIdentity(identity.pid) {
                if current != identity { return ("owned_identity_gone", identity.pid) }
            } else if kill(identity.pid, 0) == -1 && errno == ESRCH {
                return ("terminated", identity.pid)
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
        return ("still_running", identity.pid)
    }

    private static func waitForIdentity(_ pid: Int32, executablePath: String, after: Int64, until: Int64) -> ProcessIdentity? {
        let deadline = DispatchTime.now().uptimeNanoseconds + 10_000_000_000
        while DispatchTime.now().uptimeNanoseconds < deadline {
            if let identity = processIdentity(pid), identity.executablePath == executablePath {
                let began = identity.startSeconds * 1000 + identity.startMicroseconds / 1000
                if began >= after - 1000 && began <= until { return identity }
                return nil
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
        return nil
    }
}

private func workspaceProcessIsDefinitelyGone(identityAbsent: Bool, probe: Int32,
    probeError: Int32, secondIdentityAbsent: Bool) -> Bool {
    identityAbsent && probe == -1 && probeError == ESRCH && secondIdentityAbsent
}

private enum Command {
    case launch(LaunchCommand)
    case launchExistingCatalog(ExistingCatalogLaunchCommand)
    case launchUntitled(LaunchUntitledCommand)
    case stop(runID: String)
    case activate(runID: String)
    case quit
}

private func parseCommand(_ line: String) -> Command? {
    guard line.utf8.count <= 8192,
          let data = line.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let op = object["op"] as? String else { return nil }
    switch op {
    case "launch":
        let baseKeys: Set<String> = ["op", "run_id", "document_path", "document_sha256"]
        let catalogKeys = baseKeys.union(["owned_document_directory_policy", "document_dev", "document_ino",
            "directory_dev", "directory_ino"])
        guard let runID = object["run_id"] as? String,
              let documentPath = object["document_path"] as? String,
              let documentSHA256 = object["document_sha256"] as? String else { return nil }
        if Set(object.keys) == baseKeys {
            return .launch(LaunchCommand(runID: runID, documentPath: documentPath,
                documentSHA256: documentSHA256, catalogFileIdentity: nil))
        }
        guard Set(object.keys) == catalogKeys,
              object["owned_document_directory_policy"] as? String == "frozen_catalog_output",
              let documentDev = safeJSONUInt64(object["document_dev"]),
              let documentIno = safeJSONUInt64(object["document_ino"]),
              let directoryDev = safeJSONUInt64(object["directory_dev"]),
              let directoryIno = safeJSONUInt64(object["directory_ino"]),
              documentIno > 0, directoryIno > 0 else { return nil }
        return .launch(LaunchCommand(runID: runID, documentPath: documentPath,
            documentSHA256: documentSHA256, catalogFileIdentity: CatalogLaunchFileIdentity(
                documentDev: documentDev, documentIno: documentIno,
                directoryDev: directoryDev, directoryIno: directoryIno)))
    case "launch_existing_catalog":
        guard Set(object.keys) == Set([
                "op", "run_id", "task_id", "output_directory", "document_name", "document_path",
                "document_sha256", "owned_document_directory_policy", "document_dev", "document_ino",
                "directory_dev", "directory_ino"
              ]),
              object["owned_document_directory_policy"] as? String == "frozen_existing_textedit_output",
              let runID = object["run_id"] as? String,
              UUID(uuidString: runID)?.uuidString.lowercased() == runID,
              let taskID = object["task_id"] as? String,
              let expectedName = existingOverwriteDocumentName(taskID),
              let outputDirectory = object["output_directory"] as? String,
              outputDirectory.hasPrefix("/"), outputDirectory.utf8.count <= 4096,
              outputDirectory.count > 1, !outputDirectory.hasSuffix("/"),
              !outputDirectory.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              !outputDirectory.split(separator: "/").contains(".."),
              let documentName = object["document_name"] as? String,
              documentName == expectedName,
              let documentPath = object["document_path"] as? String,
              documentPath == appendPOSIXPath(outputDirectory, expectedName),
              documentPath.utf8.count <= 4096,
              let documentSHA256 = object["document_sha256"] as? String,
              documentSHA256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
              let documentDev = safeJSONUInt64(object["document_dev"]),
              let documentIno = safeJSONUInt64(object["document_ino"]),
              let directoryDev = safeJSONUInt64(object["directory_dev"]),
              let directoryIno = safeJSONUInt64(object["directory_ino"]),
              documentIno > 0, directoryIno > 0 else { return nil }
        return .launchExistingCatalog(ExistingCatalogLaunchCommand(
            runID: runID, taskID: taskID, outputDirectory: outputDirectory,
            documentName: documentName, documentPath: documentPath,
            documentSHA256: documentSHA256,
            fileIdentity: CatalogLaunchFileIdentity(documentDev: documentDev, documentIno: documentIno,
                directoryDev: directoryDev, directoryIno: directoryIno)))
    case "launch_untitled":
        guard Set(object.keys) == Set(["op", "run_id", "task_id", "output_directory"]),
              let runID = object["run_id"] as? String,
              let taskID = object["task_id"] as? String,
              let outputDirectory = object["output_directory"] as? String else { return nil }
        return .launchUntitled(LaunchUntitledCommand(runID: runID, taskID: taskID, outputDirectory: outputDirectory))
    case "stop":
        guard Set(object.keys) == Set(["op", "run_id"]), let runID = object["run_id"] as? String else { return nil }
        return .stop(runID: runID)
    case "activate":
        guard Set(object.keys) == Set(["op", "run_id"]), let runID = object["run_id"] as? String else { return nil }
        return .activate(runID: runID)
    case "quit":
        guard Set(object.keys) == Set(["op"]) else { return nil }
        return .quit
    default:
        return nil
    }
}

private func safeJSONUInt64(_ value: Any?) -> UInt64? {
    guard let number = value as? NSNumber,
          CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let raw = number.doubleValue
    guard raw.isFinite, raw >= 0, raw.rounded(.towardZero) == raw, raw <= 9_007_199_254_740_991 else { return nil }
    return number.uint64Value
}

private func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
}

private func object<T: Encodable>(_ value: T) -> [String: Any] {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(value),
          let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
    return result
}

private enum LauncherError: Error, CustomStringConvertible {
    case invalidCommand
    case invalidDocument
    case invalidUntitledTarget
    case processListUnavailable
    case existingProcessIdentityUnavailable
    case launchUnavailable
    case identityUnavailableAfterLaunch
    case launchIntervalMismatch
    case existingCatalogTargetChangedAfterLaunch
    case existingCatalogTargetStopUnconfirmed
    case untitledTargetChangedAfterLaunch
    case untitledTargetStopUnconfirmed

    var mayHaveLaunched: Bool {
        switch self {
        case .launchUnavailable, .identityUnavailableAfterLaunch, .launchIntervalMismatch,
             .existingCatalogTargetStopUnconfirmed, .untitledTargetStopUnconfirmed: true
        default: false
        }
    }

    var description: String {
        switch self {
        case .invalidCommand: "invalid launch command"
        case .invalidDocument: "private document validation failed"
        case .invalidUntitledTarget: "frozen untitled TextEdit target validation failed"
        case .processListUnavailable: "process identity snapshot unavailable"
        case .existingProcessIdentityUnavailable: "preexisting TextEdit identity unavailable"
        case .launchUnavailable: "TextEdit launch request failed"
        case .identityUnavailableAfterLaunch: "new TextEdit identity unavailable after launch"
        case .launchIntervalMismatch: "TextEdit start time fell outside the launch interval"
        case .existingCatalogTargetChangedAfterLaunch: "frozen existing TextEdit target changed during launch"
        case .existingCatalogTargetStopUnconfirmed: "TextEdit may have launched but the changed existing target instance could not be stopped"
        case .untitledTargetChangedAfterLaunch: "frozen first-save target changed during launch"
        case .untitledTargetStopUnconfirmed: "TextEdit may have launched but its changed-target instance could not be stopped"
        }
    }
}

@main
struct OwnedDocumentLauncherEntry {
    @MainActor static func main() async {
        if CommandLine.arguments.dropFirst() == ["--self-test"] {
            let allowedNames = ["document.txt"] + (1...20).map { String(format: "cu-mvp-textedit-%02d.txt", $0) }
            let rejectedNames = ["cu-mvp-textedit-00.txt", "cu-mvp-textedit-21.txt", "cu-mvp-textedit-1.txt",
                "other.txt", "cu-mvp-textedit-01.txt/../document.txt", "cu-mvp-textedit-01.txt\n"]
            let filesystemFailure = ownedDocumentFilesystemSelfTest()
            guard filesystemFailure == 0 else {
                emit(["kind": "owned_launcher_self_test_failure", "stage": "private_document_filesystem", "code": filesystemFailure])
                exit(2)
            }
            func rejectsUntitledCommand(_ line: String) -> Bool {
                if case nil = parseCommand(line) { return true }
                return false
            }
            let cases: [(String, Bool)] = [
                ("parse_private_launch_without_catalog_policy", {
                    guard case .launch(let command)? = parseCommand(
                        "{\"op\":\"launch\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"document_path\":\"/private/tmp/cu-owned-document-A1b2C3/document.txt\",\"document_sha256\":\"\(String(repeating: "a", count: 64))\"}") else { return false }
                    if case .some = command.catalogFileIdentity { return false }
                    return true
                }()),
                ("parse_exact_catalog_launch_policy", {
                    guard case .launch(let command)? = parseCommand(
                        "{\"op\":\"launch\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"document_path\":\"/Users/test/Output/cu-mvp-textedit-01.txt\",\"document_sha256\":\"\(String(repeating: "a", count: 64))\",\"owned_document_directory_policy\":\"frozen_catalog_output\",\"document_dev\":1,\"document_ino\":2,\"directory_dev\":1,\"directory_ino\":3}" ) else { return false }
                    return command.catalogFileIdentity?.documentDev == 1
                        && command.catalogFileIdentity?.documentIno == 2
                        && command.catalogFileIdentity?.directoryDev == 1
                        && command.catalogFileIdentity?.directoryIno == 3
                }()),
                ("parse_exact_existing_catalog_launch_policy", {
                    guard case .launchExistingCatalog(let command)? = parseCommand(
                        "{\"op\":\"launch_existing_catalog\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"task_id\":\"TEXTEDIT-11\",\"output_directory\":\"/Users/test/Output\",\"document_name\":\"cu-mvp-textedit-11.txt\",\"document_path\":\"/Users/test/Output/cu-mvp-textedit-11.txt\",\"document_sha256\":\"\(String(repeating: "a", count: 64))\",\"owned_document_directory_policy\":\"frozen_existing_textedit_output\",\"document_dev\":1,\"document_ino\":2,\"directory_dev\":3,\"directory_ino\":4}" ) else { return false }
                    return command.taskID == "TEXTEDIT-11"
                        && command.documentName == "cu-mvp-textedit-11.txt"
                        && command.fileIdentity.documentDev == 1
                        && command.fileIdentity.documentIno == 2
                        && command.fileIdentity.directoryDev == 3
                        && command.fileIdentity.directoryIno == 4
                }()),
                ("reject_existing_catalog_scope_outside_exact_11_through_20", {
                    let valid = "{\"op\":\"launch_existing_catalog\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"task_id\":\"TEXTEDIT-11\",\"output_directory\":\"/Users/test/Output\",\"document_name\":\"cu-mvp-textedit-11.txt\",\"document_path\":\"/Users/test/Output/cu-mvp-textedit-11.txt\",\"document_sha256\":\"\(String(repeating: "a", count: 64))\",\"owned_document_directory_policy\":\"frozen_existing_textedit_output\",\"document_dev\":1,\"document_ino\":2,\"directory_dev\":3,\"directory_ino\":4}"
                    let firstSave = valid.replacingOccurrences(of: "TEXTEDIT-11", with: "TEXTEDIT-10")
                        .replacingOccurrences(of: "textedit-11.txt", with: "textedit-10.txt")
                        .replacingOccurrences(of: "cu-mvp-textedit-11.txt", with: "cu-mvp-textedit-10.txt")
                    let wrongPolicy = valid.replacingOccurrences(of: "frozen_existing_textedit_output", with: "frozen_catalog_output")
                    let extraKey = valid.replacingOccurrences(of: "\"directory_ino\":4}", with: "\"directory_ino\":4,\"requested_contents\":\"caller data\"}")
                    if case nil = parseCommand(firstSave), case nil = parseCommand(wrongPolicy),
                       case nil = parseCommand(extraKey) { return true }
                    return false
                }()),
                ("reject_catalog_launch_without_exact_policy", {
                    let missingIdentity = "{\"op\":\"launch\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"document_path\":\"/Users/test/Output/cu-mvp-textedit-01.txt\",\"document_sha256\":\"\(String(repeating: "a", count: 64))\",\"owned_document_directory_policy\":\"frozen_catalog_output\"}"
                    let wrongPolicy = missingIdentity.replacingOccurrences(of: "frozen_catalog_output", with: "private_temporary")
                    let booleanID = missingIdentity.replacingOccurrences(of: "\"document_dev\":1", with: "\"document_dev\":true")
                    if case nil = parseCommand(missingIdentity), case nil = parseCommand(wrongPolicy),
                       case nil = parseCommand(booleanID) { return true }
                    return false
                }()),
                ("parse_exact_untitled_command", {
                    guard let parsed = parseCommand("{\"op\":\"launch_untitled\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"task_id\":\"TEXTEDIT-01\",\"output_directory\":\"/private/tmp/cu-test\"}") else { return false }
                    if case .launchUntitled(let command) = parsed {
                        return command.runID == "6e653e8d-fdb1-4205-8ef7-df890c83879b"
                            && command.taskID == "TEXTEDIT-01" && command.outputDirectory == "/private/tmp/cu-test"
                    }
                    return false
                }()),
                ("reject_untitled_command_with_caller_leaf", rejectsUntitledCommand("{\"op\":\"launch_untitled\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"task_id\":\"TEXTEDIT-01\",\"output_directory\":\"/private/tmp/cu-test\",\"document_name\":\"arbitrary.txt\"}")),
                ("reject_untitled_command_with_file_path", rejectsUntitledCommand("{\"op\":\"launch_untitled\",\"run_id\":\"6e653e8d-fdb1-4205-8ef7-df890c83879b\",\"task_id\":\"TEXTEDIT-01\",\"output_directory\":\"/private/tmp/cu-test\",\"document_path\":\"/private/tmp/cu-test/document.txt\"}")),
                ("allowed_document_names", allowedNames.allSatisfy(isAllowedOwnedDocumentName)),
                ("rejected_document_names", rejectedNames.allSatisfy { !isAllowedOwnedDocumentName($0) }),
                ("first_save_task_names_are_exact", (1...10).allSatisfy { index in
                    let taskID = String(format: "TEXTEDIT-%02d", index)
                    return firstSaveDocumentName(taskID) == "cu-mvp-textedit-\(String(format: "%02d", index)).txt"
                }),
                ("first_save_rejects_existing_file_tasks", (11...20).allSatisfy { firstSaveDocumentName(String(format: "TEXTEDIT-%02d", $0)) == nil }),
                ("first_save_rejects_malformed_task_id", ["TEXTEDIT-00", "TEXTEDIT-1", "TEXTEDIT-21", "textedit-01"].allSatisfy { firstSaveDocumentName($0) == nil }),
                ("valid_run_directory_name", isOwnedRunDirectoryName("cu-owned-document-A1b2C3")),
                ("reject_run_directory_traversal", !isOwnedRunDirectoryName("cu-owned-document-../tmp")),
                ("reject_run_directory_short_suffix", !isOwnedRunDirectoryName("cu-owned-document-short")),
                ("process_gone_esrch", workspaceProcessIsDefinitelyGone(identityAbsent: true, probe: -1, probeError: ESRCH, secondIdentityAbsent: true)),
                ("process_gone_reject_probe_zero", !workspaceProcessIsDefinitelyGone(identityAbsent: true, probe: 0, probeError: ESRCH, secondIdentityAbsent: true)),
                ("process_gone_reject_eperm", !workspaceProcessIsDefinitelyGone(identityAbsent: true, probe: -1, probeError: EPERM, secondIdentityAbsent: true)),
                ("process_gone_reject_einval", !workspaceProcessIsDefinitelyGone(identityAbsent: true, probe: -1, probeError: EINVAL, secondIdentityAbsent: true)),
                ("process_gone_reject_identity_present", !workspaceProcessIsDefinitelyGone(identityAbsent: false, probe: -1, probeError: ESRCH, secondIdentityAbsent: true)),
                ("process_gone_reject_second_identity_present", !workspaceProcessIsDefinitelyGone(identityAbsent: true, probe: -1, probeError: ESRCH, secondIdentityAbsent: false)),
            ]
            if let failed = cases.first(where: { !$0.1 }) {
                emit(["kind": "owned_launcher_self_test_failure", "stage": "pure_case", "case": failed.0])
                exit(2)
            }
            emit(["kind": "owned_launcher_self_test", "passed": cases.count + 1]); return
        }
        let launcherID = UUID().uuidString.lowercased()
        guard let identity = processIdentity(getpid()),
              identity.parentPID == getppid(),
              identity.executablePath.hasSuffix("/cu-macos-owned-document-launcher") else {
            emit(["kind": "launcher_error", "launcher_id": launcherID, "error": "launcher identity unavailable"])
            return
        }
        emit(["kind": "ready", "launcher_id": launcherID, "launcher_identity": object(identity)])
        var ownedInstance: OwnedInstance?
        var receiptRunID: String?
        var pinnedUntitledLaunch: UntitledLaunchReceipt?
        var pinnedExistingCatalogLaunch: ExistingCatalogLaunchScope?
        while let line = readLine() {
            guard let command = parseCommand(line) else {
                emit(["kind": "protocol_error", "launcher_id": launcherID, "error": "invalid command"])
                continue
            }
            switch command {
            case .launch(let request):
                guard ownedInstance == nil, receiptRunID == nil, pinnedExistingCatalogLaunch == nil else {
                    emit(["kind": "launch_error", "launcher_id": launcherID, "status": "not_launched", "error": "launch already registered"])
                    continue
                }
                do {
                    let catalogLaunch: (authority: CatalogLaunchScope, fileIdentity: CatalogLaunchFileIdentity)?
                    if let fileIdentity = request.catalogFileIdentity {
                        guard let pinnedUntitledLaunch else {
                            throw LauncherError.invalidDocument
                        }
                        catalogLaunch = (CatalogLaunchScope(pinnedUntitledLaunch), fileIdentity)
                    } else {
                        catalogLaunch = nil
                    }
                    let result = try await OwnedDocumentLauncherCore.launch(
                        launcherID: launcherID, launcherIdentity: identity, runID: request.runID,
                        documentPath: request.documentPath, documentSHA256: request.documentSHA256,
                        catalogLaunch: catalogLaunch
                    )
                    ownedInstance = result.instance
                    receiptRunID = result.receipt.runID
                    emit(["kind": "launch_receipt", "launcher_id": launcherID, "receipt": object(result.receipt)])
                } catch let error as LauncherError {
                    emit(["kind": "launch_error", "launcher_id": launcherID,
                          "status": error.mayHaveLaunched ? "unknown" : "not_launched", "error": error.description])
                } catch {
                    emit(["kind": "launch_error", "launcher_id": launcherID, "status": "unknown", "error": "launch outcome unknown"])
                }
            case .launchExistingCatalog(let request):
                guard ownedInstance == nil, receiptRunID == nil,
                      pinnedUntitledLaunch == nil, pinnedExistingCatalogLaunch == nil else {
                    emit(["kind": "launch_error", "launcher_id": launcherID, "status": "not_launched", "error": "launch already registered"])
                    continue
                }
                do {
                    let scope = ExistingCatalogLaunchScope(request)
                    let result = try await OwnedDocumentLauncherCore.launch(
                        launcherID: launcherID, launcherIdentity: identity, runID: scope.runID,
                        documentPath: scope.documentPath, documentSHA256: scope.documentSHA256,
                        existingCatalogLaunch: scope
                    )
                    ownedInstance = result.instance
                    receiptRunID = result.receipt.runID
                    pinnedExistingCatalogLaunch = scope
                    emit(["kind": "launch_receipt", "launcher_id": launcherID, "receipt": object(result.receipt)])
                } catch let error as LauncherError {
                    emit(["kind": "launch_error", "launcher_id": launcherID,
                          "status": error.mayHaveLaunched ? "unknown" : "not_launched", "error": error.description])
                } catch {
                    emit(["kind": "launch_error", "launcher_id": launcherID, "status": "unknown", "error": "launch outcome unknown"])
                }
            case .launchUntitled(let request):
                guard ownedInstance == nil, receiptRunID == nil, pinnedUntitledLaunch == nil,
                      pinnedExistingCatalogLaunch == nil else {
                    emit(["kind": "launch_error", "launcher_id": launcherID, "status": "not_launched", "error": "launch already registered"])
                    continue
                }
                do {
                    let result = try await OwnedDocumentLauncherCore.launchUntitled(
                        launcherID: launcherID, launcherIdentity: identity, request: request
                    )
                    ownedInstance = result.instance
                    receiptRunID = result.receipt.runID
                    pinnedUntitledLaunch = result.receipt
                    emit(["kind": "untitled_launch_receipt", "launcher_id": launcherID, "receipt": object(result.receipt)])
                } catch let error as LauncherError {
                    emit(["kind": "launch_error", "launcher_id": launcherID,
                          "status": error.mayHaveLaunched ? "unknown" : "not_launched", "error": error.description])
                } catch {
                    emit(["kind": "launch_error", "launcher_id": launcherID, "status": "unknown", "error": "launch outcome unknown"])
                }
            case .stop(let runID):
                let result = OwnedDocumentLauncherCore.stopOwned(instance: ownedInstance, receiptRunID: receiptRunID, runID: runID)
                if result.status == "terminated" || result.status == "owned_identity_gone" {
                    ownedInstance = nil
                    receiptRunID = nil
                }
                emit(["kind": "stop_result", "launcher_id": launcherID, "run_id": runID,
                      "status": result.status, "target_pid": result.pid as Any? ?? NSNull()])
            case .activate(let runID):
                var activated = false
                let pinnedExistingRunMatches = pinnedExistingCatalogLaunch.map { $0.runID == runID } ?? true
                if let instance = ownedInstance, receiptRunID == runID, pinnedExistingRunMatches,
                   instance.runID == runID,
                   instance.identity.executablePath == normalizedPath(textEditExecutablePath),
                   instance.application.bundleIdentifier == textEditBundleID,
                   processIdentity(instance.identity.pid) == instance.identity {
                    activated = instance.application.activate(options: [])
                        && processIdentity(instance.identity.pid) == instance.identity
                }
                emit(["kind": "activation_result", "launcher_id": launcherID, "run_id": runID,
                      "status": activated ? "activated" : "unknown",
                      "target_pid": ownedInstance?.identity.pid as Any? ?? NSNull()])
            case .quit:
                let runID = receiptRunID ?? ""
                let result = OwnedDocumentLauncherCore.stopOwned(instance: ownedInstance, receiptRunID: receiptRunID, runID: runID)
                if result.status == "terminated" || result.status == "owned_identity_gone" || result.status == "no_owned_instance" {
                    emit(["kind": "quit_result", "launcher_id": launcherID, "status": result.status])
                    return
                }
                emit(["kind": "quit_result", "launcher_id": launcherID, "status": "unknown"])
            }
        }
        let result = OwnedDocumentLauncherCore.stopOwned(instance: ownedInstance, receiptRunID: receiptRunID, runID: receiptRunID ?? "")
        emit(["kind": "stdin_closed", "launcher_id": launcherID, "status": result.status])
    }
}
