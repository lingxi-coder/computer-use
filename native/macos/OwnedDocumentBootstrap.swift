import AppKit
import CryptoKit
import Darwin
import Foundation
import os

private let ownedBootstrapKeys: Set<String> = [
    "version", "registration_id", "pid", "start_seconds", "start_micros",
    "executable_path", "bundle_id", "document_path", "document_sha256",
    "document_dev", "document_ino", "directory_dev", "directory_ino", "issued_unix_ms",
]
private let ownedUntitledBootstrapKeys: Set<String> = [
    "kind", "version", "registration_id", "task_id", "pid", "start_seconds", "start_micros",
    "executable_path", "bundle_id", "output_directory", "document_name", "directory_dev", "directory_ino",
    "target_file_absent", "issued_unix_ms",
]

/// This prefix is read only with an explicit private child-process argument.
/// It is never a NativeRequest field or a model/renderer message.
struct OwnedDocumentBootstrap: Decodable, Sendable {
    let version: Int
    let registration_id: String
    let pid: UInt32
    let start_seconds: UInt64
    let start_micros: UInt64
    let executable_path: String
    let bundle_id: String
    let document_path: String
    let document_sha256: String
    let document_dev: UInt64
    let document_ino: UInt64
    let directory_dev: UInt64
    let directory_ino: UInt64
    let issued_unix_ms: UInt64

    static func decode(_ data: Data, nowMS: UInt64,
                       directoryPolicy: OwnedDocumentDirectoryPolicy = .privateTemporary) throws -> OwnedDocumentBootstrap {
        guard !data.isEmpty, data.count <= 8192,
              let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(fields.keys) == ownedBootstrapKeys else { throw NativeFailure("invalid private owned document bootstrap") }
        let value = try JSONDecoder().decode(Self.self, from: data)
        guard value.version == 1,
              UUID(uuidString: value.registration_id)?.uuidString.lowercased() == value.registration_id,
              value.pid > 0, value.pid <= UInt32(Int32.max), value.start_seconds > 0,
              value.start_micros < 1_000_000,
              value.executable_path == "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
              value.bundle_id == "com.apple.TextEdit",
              value.document_path.hasPrefix("/"), value.document_path.utf8.count <= 4096,
              !value.document_path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              ownedBootstrapAllowedName(URL(fileURLWithPath: value.document_path).lastPathComponent, policy: directoryPolicy),
              value.document_sha256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
              value.document_ino > 0, value.directory_ino > 0,
              [value.document_dev, value.document_ino, value.directory_dev, value.directory_ino].allSatisfy({ $0 <= 9_007_199_254_740_991 }),
              value.issued_unix_ms > 0,
              value.issued_unix_ms <= nowMS || value.issued_unix_ms - nowMS <= 1_000,
              nowMS <= value.issued_unix_ms || nowMS - value.issued_unix_ms <= 5_000 else {
            throw NativeFailure("invalid private owned document bootstrap")
        }
        return value
    }

    static func read(from handle: FileHandle, nowMS: UInt64? = nil,
                     directoryPolicy: OwnedDocumentDirectoryPolicy = .privateTemporary) throws -> OwnedDocumentBootstrapEnvelope {
        func exact(_ count: Int) throws -> Data {
            var data = Data()
            while data.count < count {
                guard let part = try handle.read(upToCount: count - data.count), !part.isEmpty else {
                    throw NativeFailure("truncated private owned document bootstrap")
                }
                data.append(part)
            }
            return data
        }
        let header = try exact(4)
        let count = header.reduce(0) { ($0 << 8) | Int($1) }
        guard count > 0, count <= 8192 else { throw NativeFailure("invalid private owned document bootstrap length") }
        let payload = try exact(count)
        return try OwnedDocumentBootstrapEnvelope.decode(payload,
            nowMS: nowMS ?? UInt64(Date().timeIntervalSince1970 * 1000), directoryPolicy: directoryPolicy)
    }

    func verifiedRegistration(directoryPolicy: OwnedDocumentDirectoryPolicy = .privateTemporary,
                              verifyInitialFileVersion: Bool = true) throws -> OwnedDocumentReceiverRegistration {
        let invalid = NativeFailure("private owned document identity is unavailable")
        let requiresInitialVersion = directoryPolicy != .frozenExistingTextEditOutput
            || verifyInitialFileVersion
        guard ProcessStamp.read(pid: pid) == ProcessStamp(seconds: start_seconds, micros: start_micros),
              NSRunningApplication(processIdentifier: Int32(pid))?.bundleIdentifier == bundle_id,
              ownedBootstrapExecutable(pid: pid) == executable_path,
              let canonicalDocument = ownedBootstrapCanonicalPath(document_path), canonicalDocument == document_path,
              ownedBootstrapAllowedName(URL(fileURLWithPath: document_path).lastPathComponent, policy: directoryPolicy) else {
            throw invalid
        }
        let directory = URL(fileURLWithPath: document_path).deletingLastPathComponent().path
        if directoryPolicy == .privateTemporary {
            guard let canonicalTemp = ownedBootstrapCanonicalPath(NSTemporaryDirectory()),
                  canonicalDocument.hasPrefix(canonicalTemp + "/") else { throw invalid }
        }
        var dir = stat()
        var file = stat()
        guard lstat(directory, &dir) == 0, lstat(document_path, &file) == 0,
              (dir.st_mode & S_IFMT) == S_IFDIR, (file.st_mode & S_IFMT) == S_IFREG,
              dir.st_uid == getuid(), file.st_uid == getuid(),
              ownedBootstrapDirectoryModeAllowed(dir.st_mode, policy: directoryPolicy),
              (file.st_mode & 0o777) == 0o600,
              dir.st_dev >= 0, file.st_dev >= 0,
              directoryPolicy == .privateTemporary || file.st_dev == dir.st_dev,
              UInt64(dir.st_dev) == directory_dev, UInt64(dir.st_ino) == directory_ino,
              !requiresInitialVersion || (UInt64(file.st_dev) == document_dev && UInt64(file.st_ino) == document_ino),
              file.st_nlink == 1, ownedBootstrapFileSizeAllowed(file.st_size, policy: directoryPolicy) else { throw invalid }
        let fd = open(document_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw invalid }
        defer { close(fd) }
        var descriptor = stat()
        var finalFile = stat()
        var finalDirectory = stat()
        guard fstat(fd, &descriptor) == 0, descriptor.st_dev == file.st_dev,
              descriptor.st_ino == file.st_ino, descriptor.st_size == file.st_size else { throw invalid }
        if !requiresInitialVersion {
            guard lstat(document_path, &finalFile) == 0,
                  finalFile.st_dev == descriptor.st_dev, finalFile.st_ino == descriptor.st_ino,
                  finalFile.st_size == descriptor.st_size,
                  finalFile.st_mtimespec.tv_sec == descriptor.st_mtimespec.tv_sec,
                  finalFile.st_mtimespec.tv_nsec == descriptor.st_mtimespec.tv_nsec,
                  finalFile.st_ctimespec.tv_sec == descriptor.st_ctimespec.tv_sec,
                  finalFile.st_ctimespec.tv_nsec == descriptor.st_ctimespec.tv_nsec,
                  (finalFile.st_mode & S_IFMT) == S_IFREG, finalFile.st_uid == getuid(),
                  (finalFile.st_mode & 0o777) == 0o600, finalFile.st_nlink == 1,
                  ownedBootstrapFileSizeAllowed(finalFile.st_size, policy: directoryPolicy),
                  finalFile.st_dev == dir.st_dev,
                  lstat(directory, &finalDirectory) == 0,
                  (finalDirectory.st_mode & S_IFMT) == S_IFDIR, finalDirectory.st_uid == getuid(),
                  ownedBootstrapDirectoryModeAllowed(finalDirectory.st_mode, policy: directoryPolicy),
                  finalDirectory.st_dev == dir.st_dev, finalDirectory.st_ino == dir.st_ino,
                  ProcessStamp.read(pid: pid) == ProcessStamp(seconds: start_seconds, micros: start_micros) else {
                throw invalid
            }
            return OwnedDocumentReceiverRegistration(registrationID: registration_id, pid: pid,
                process: ProcessStamp(seconds: start_seconds, micros: start_micros),
                executablePath: executable_path, bundleID: bundle_id,
                documentCanonicalPath: document_path, documentSHA256: document_sha256,
                directoryPolicy: directoryPolicy, plainTextDocument: true,
                targetWasNotPreexisting: false, processStartedWithinLaunchInterval: true)
        }
        let maximumSize = ownedBootstrapMaximumSize(policy: directoryPolicy)
        var bytes = [UInt8](repeating: 0, count: maximumSize + 1)
        var total = 0
        while total < bytes.count {
            let copied = bytes.withUnsafeMutableBytes { buffer in
                Darwin.read(fd, buffer.baseAddress!.advanced(by: total), buffer.count - total)
            }
            guard copied >= 0 else { throw invalid }
            if copied == 0 { break }
            total += copied
        }
        guard total == file.st_size, total <= maximumSize,
              SHA256.hash(data: Data(bytes.prefix(total))).map({ String(format: "%02x", $0) }).joined() == document_sha256,
              fstat(fd, &descriptor) == 0, descriptor.st_dev == file.st_dev,
              descriptor.st_ino == file.st_ino, descriptor.st_size == file.st_size,
              lstat(document_path, &finalFile) == 0, finalFile.st_dev == file.st_dev, finalFile.st_ino == file.st_ino,
              finalFile.st_size == file.st_size,
              finalFile.st_mtimespec.tv_sec == file.st_mtimespec.tv_sec,
              finalFile.st_mtimespec.tv_nsec == file.st_mtimespec.tv_nsec,
              finalFile.st_ctimespec.tv_sec == file.st_ctimespec.tv_sec,
              finalFile.st_ctimespec.tv_nsec == file.st_ctimespec.tv_nsec,
              (finalFile.st_mode & S_IFMT) == S_IFREG, finalFile.st_uid == getuid(),
              (finalFile.st_mode & 0o777) == 0o600, finalFile.st_nlink == 1,
              lstat(directory, &finalDirectory) == 0,
              (finalDirectory.st_mode & S_IFMT) == S_IFDIR, finalDirectory.st_uid == getuid(),
              ownedBootstrapDirectoryModeAllowed(finalDirectory.st_mode, policy: directoryPolicy),
              finalDirectory.st_dev == dir.st_dev, finalDirectory.st_ino == dir.st_ino,
              ProcessStamp.read(pid: pid) == ProcessStamp(seconds: start_seconds, micros: start_micros) else { throw invalid }
        return OwnedDocumentReceiverRegistration(registrationID: registration_id, pid: pid,
            process: ProcessStamp(seconds: start_seconds, micros: start_micros),
            executablePath: executable_path, bundleID: bundle_id,
            documentCanonicalPath: document_path, documentSHA256: document_sha256,
            directoryPolicy: directoryPolicy, plainTextDocument: true,
            targetWasNotPreexisting: directoryPolicy != .frozenExistingTextEditOutput,
            processStartedWithinLaunchInterval: true)
    }
}

struct OwnedDocumentUntitledBootstrap: Decodable, Sendable {
    let kind: String
    let version: Int
    let registration_id: String
    let task_id: String
    let pid: UInt32
    let start_seconds: UInt64
    let start_micros: UInt64
    let executable_path: String
    let bundle_id: String
    let output_directory: String
    let document_name: String
    let directory_dev: UInt64
    let directory_ino: UInt64
    let target_file_absent: Bool
    let issued_unix_ms: UInt64

    static func decode(_ data: Data, nowMS: UInt64) throws -> OwnedDocumentUntitledBootstrap {
        guard !data.isEmpty, data.count <= 8192,
              let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(fields.keys) == ownedUntitledBootstrapKeys else {
            throw NativeFailure("invalid private untitled TextEdit bootstrap")
        }
        let value = try JSONDecoder().decode(Self.self, from: data)
        let expectedName = ownedBootstrapExpectedFirstSaveName(value.task_id)
        guard value.kind == "untitled_textedit_v1", value.version == 1,
              UUID(uuidString: value.registration_id)?.uuidString.lowercased() == value.registration_id,
              value.task_id.range(of: "^TEXTEDIT-(0[1-9]|10)$", options: .regularExpression) != nil,
              expectedName == value.document_name,
              value.pid > 0, value.pid <= UInt32(Int32.max), value.start_seconds > 0,
              value.start_micros < 1_000_000,
              value.executable_path == "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
              value.bundle_id == "com.apple.TextEdit",
              value.output_directory.hasPrefix("/"), value.output_directory.utf8.count <= 4096,
              !value.output_directory.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              value.output_directory.split(separator: "/").allSatisfy({ $0 != ".." }),
              value.directory_ino > 0,
              [value.directory_dev, value.directory_ino].allSatisfy({ $0 <= 9_007_199_254_740_991 }),
              value.target_file_absent,
              value.issued_unix_ms > 0,
              value.issued_unix_ms <= nowMS || value.issued_unix_ms - nowMS <= 1_000,
              nowMS <= value.issued_unix_ms || nowMS - value.issued_unix_ms <= 5_000 else {
            throw NativeFailure("invalid private untitled TextEdit bootstrap")
        }
        return value
    }

    func verifiedLaunchScope() throws -> OwnedDocumentUntitledLaunchScope {
        let invalid = NativeFailure("private untitled TextEdit launch scope is unavailable")
        let targetPath = URL(fileURLWithPath: output_directory).appendingPathComponent(document_name).path
        guard ProcessStamp.read(pid: pid) == ProcessStamp(seconds: start_seconds, micros: start_micros),
              NSRunningApplication(processIdentifier: Int32(pid))?.bundleIdentifier == bundle_id,
              ownedBootstrapExecutable(pid: pid) == executable_path,
              let canonicalDirectory = ownedBootstrapCanonicalPath(output_directory),
              ownedBootstrapMatchesCanonicalTaskDirectory(output_directory, canonical: canonicalDirectory) else {
            throw invalid
        }
        var directory = stat()
        guard lstat(output_directory, &directory) == 0,
              (directory.st_mode & S_IFMT) == S_IFDIR,
              directory.st_uid == getuid(), (directory.st_mode & 0o022) == 0,
              directory.st_dev >= 0, directory.st_ino > 0,
              UInt64(directory.st_dev) == directory_dev, UInt64(directory.st_ino) == directory_ino,
              ownedBootstrapPathIsAbsent(targetPath),
              ProcessStamp.read(pid: pid) == ProcessStamp(seconds: start_seconds, micros: start_micros) else {
            throw invalid
        }
        return OwnedDocumentUntitledLaunchScope(registrationID: registration_id, taskID: task_id, pid: pid,
            process: ProcessStamp(seconds: start_seconds, micros: start_micros), executablePath: executable_path,
            bundleID: bundle_id, outputDirectory: output_directory, documentName: document_name,
            directoryDev: directory_dev, directoryIno: directory_ino, targetFileAbsent: true)
    }
}

struct OwnedDocumentUntitledLaunchScope: Sendable, Equatable {
    let registrationID: String
    let taskID: String
    let pid: UInt32
    let process: ProcessStamp
    let executablePath: String
    let bundleID: String
    let outputDirectory: String
    let documentName: String
    let directoryDev: UInt64
    let directoryIno: UInt64
    let targetFileAbsent: Bool

    /// Post-save identity check. It deliberately does not require ENOENT and
    /// does not read the file; Main performs the independent filesystem check.
    func verifyCurrentDirectoryAndProcess() throws {
        let invalid = NativeFailure("private first-save TextEdit identity is unavailable")
        guard ProcessStamp.read(pid: pid) == process,
              NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier == bundleID,
              ownedBootstrapExecutable(pid: pid) == executablePath,
              let canonicalDirectory = ownedBootstrapCanonicalPath(outputDirectory),
              ownedBootstrapMatchesCanonicalTaskDirectory(outputDirectory, canonical: canonicalDirectory) else {
            throw invalid
        }
        var directory = stat()
        guard lstat(outputDirectory, &directory) == 0,
              (directory.st_mode & S_IFMT) == S_IFDIR,
              directory.st_uid == getuid(), (directory.st_mode & 0o022) == 0,
              directory.st_dev >= 0, directory.st_ino > 0,
              UInt64(directory.st_dev) == directoryDev, UInt64(directory.st_ino) == directoryIno,
              ProcessStamp.read(pid: pid) == process,
              NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier == bundleID else {
            throw invalid
        }
    }

    func verifyCurrentIdentityAndAbsence() throws {
        let invalid = NativeFailure("private untitled TextEdit launch scope is unavailable")
        let targetPath = URL(fileURLWithPath: outputDirectory).appendingPathComponent(documentName).path
        guard targetFileAbsent,
              ProcessStamp.read(pid: pid) == process,
              NSRunningApplication(processIdentifier: Int32(pid))?.bundleIdentifier == bundleID,
              ownedBootstrapExecutable(pid: pid) == executablePath,
              let canonicalDirectory = ownedBootstrapCanonicalPath(outputDirectory),
              ownedBootstrapMatchesCanonicalTaskDirectory(outputDirectory, canonical: canonicalDirectory) else {
            throw invalid
        }
        var directory = stat()
        guard lstat(outputDirectory, &directory) == 0,
              (directory.st_mode & S_IFMT) == S_IFDIR,
              directory.st_uid == getuid(), (directory.st_mode & 0o022) == 0,
              directory.st_dev >= 0, directory.st_ino > 0,
              UInt64(directory.st_dev) == directoryDev, UInt64(directory.st_ino) == directoryIno,
              ownedBootstrapPathIsAbsent(targetPath),
              ProcessStamp.read(pid: pid) == process,
              NSRunningApplication(processIdentifier: Int32(pid))?.bundleIdentifier == bundleID else {
            throw invalid
        }
    }
}

enum OwnedDocumentBootstrapEnvelope: Sendable {
    case fileBacked(OwnedDocumentBootstrap, OwnedDocumentDirectoryPolicy)
    case untitled(OwnedDocumentUntitledBootstrap)

    static func decode(_ data: Data, nowMS: UInt64,
                       directoryPolicy: OwnedDocumentDirectoryPolicy = .privateTemporary) throws -> OwnedDocumentBootstrapEnvelope {
        guard let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NativeFailure("invalid private owned document bootstrap")
        }
        if fields["kind"] as? String == "untitled_textedit_v1" {
            guard directoryPolicy == .privateTemporary else {
                throw NativeFailure("frozen TextEdit output policy requires a file-backed owned document")
            }
            return .untitled(try OwnedDocumentUntitledBootstrap.decode(data, nowMS: nowMS))
        }
        return .fileBacked(try OwnedDocumentBootstrap.decode(data, nowMS: nowMS, directoryPolicy: directoryPolicy), directoryPolicy)
    }

    var pid: UInt32 {
        switch self { case .fileBacked(let value, _): value.pid; case .untitled(let value): value.pid }
    }

    var bundle_id: String {
        switch self { case .fileBacked(let value, _): value.bundle_id; case .untitled(let value): value.bundle_id }
    }

    func verifiedRegistration() throws -> OwnedDocumentReceiverRegistration {
        switch self {
        case .fileBacked(let value, let policy): return try value.verifiedRegistration(directoryPolicy: policy)
        case .untitled(let value):
            _ = try value.verifiedLaunchScope()
            throw NativeFailure("untitled TextEdit registration is path-scoped only; file-backed Source authority is not available")
        }
    }
}

func ownedBootstrapMaximumSize(policy: OwnedDocumentDirectoryPolicy) -> Int {
    switch policy {
    case .privateTemporary: 4096
    case .frozenCatalogOutput, .frozenExistingTextEditOutput: 2048
    }
}

func ownedBootstrapFileSizeAllowed(_ size: off_t, policy: OwnedDocumentDirectoryPolicy) -> Bool {
    switch policy {
    case .privateTemporary: size >= 0 && size <= 4096
    case .frozenCatalogOutput, .frozenExistingTextEditOutput: size >= 1 && size <= 2048
    }
}

func ownedBootstrapDirectoryModeAllowed(_ mode: mode_t, policy: OwnedDocumentDirectoryPolicy) -> Bool {
    switch policy {
    case .privateTemporary: (mode & 0o777) == 0o700
    case .frozenCatalogOutput, .frozenExistingTextEditOutput: (mode & 0o022) == 0
    }
}

func ownedBootstrapAllowedCatalogDocumentName(_ name: String) -> Bool {
    guard name.range(of: "^cu-mvp-textedit-(0[1-9]|10)\\.txt$", options: .regularExpression) != nil else {
        return false
    }
    return true
}

func ownedBootstrapAllowedExistingTextEditDocumentName(_ name: String) -> Bool {
    name.range(of: "^cu-mvp-textedit-(1[1-9]|20)\\.txt$", options: .regularExpression) != nil
}

private func ownedBootstrapAllowedName(_ name: String, policy: OwnedDocumentDirectoryPolicy) -> Bool {
    switch policy {
    case .privateTemporary: ownedBootstrapAllowedDocumentName(name)
    case .frozenCatalogOutput: ownedBootstrapAllowedCatalogDocumentName(name)
    case .frozenExistingTextEditOutput: ownedBootstrapAllowedExistingTextEditDocumentName(name)
    }
}

private func ownedBootstrapCanonicalPath(_ path: String) -> String? {
    guard let canonical = path.withCString({ realpath($0, nil) }) else { return nil }
    defer { free(canonical) }
    return String(cString: canonical)
}

private func ownedBootstrapMatchesCanonicalTaskDirectory(_ path: String, canonical: String) -> Bool {
    if path == canonical { return true }
    let knownMacAlias = path == "/tmp" || path.hasPrefix("/tmp/") || path.hasPrefix("/var/")
    return knownMacAlias && canonical == "/private" + path
}

private func ownedBootstrapAllowedDocumentName(_ name: String) -> Bool {
    if name == "document.txt" { return true }
    guard name.hasPrefix("cu-mvp-textedit-"), name.hasSuffix(".txt") else { return false }
    let digits = name.dropFirst("cu-mvp-textedit-".count).dropLast(".txt".count)
    guard digits.count == 2, let index = Int(digits), (1...20).contains(index) else { return false }
    return String(format: "cu-mvp-textedit-%02d.txt", index) == name
}

private func ownedBootstrapExpectedFirstSaveName(_ taskID: String) -> String? {
    guard taskID.range(of: "^TEXTEDIT-(0[1-9]|10)$", options: .regularExpression) != nil else { return nil }
    return "cu-mvp-\(taskID.lowercased()).txt"
}

private func ownedBootstrapPathIsAbsent(_ path: String) -> Bool {
    var file = stat()
    if lstat(path, &file) == 0 { return false }
    return errno == ENOENT
}

private func ownedBootstrapExecutable(pid: UInt32) -> String? {
    var bytes = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(Int32(pid), &bytes, UInt32(bytes.count)) > 0 else { return nil }
    return ownedBootstrapCanonicalPath(String(decoding: bytes.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
}

func ownedDocumentBootstrapExecutable(pid: UInt32) -> String? {
    ownedBootstrapExecutable(pid: pid)
}

private final class OwnedDocumentCancellation: Sendable {
    private let flag = OSAllocatedUnfairLock(initialState: false)
    var cancelled: Bool { flag.withLock { $0 } }
    func cancel() { flag.withLock { $0 = true } }
}

private struct OwnedDocumentReadDiagnostic: Encodable {
    let kind = "owned_document_read"
    let sequence: UInt64
    let observer_available: Bool
    let observer_reason: String?
    let evidence_present: Bool
    let profile_eligible: Bool
    let scope_complete: Bool
    let private_boundary_present: Bool
}

@MainActor
func observeOwnedDocument(bootstrap: OwnedDocumentBootstrapEnvelope, request: NativeRequest) async throws {
    switch bootstrap {
    case .fileBacked(let fileBacked, let directoryPolicy):
        try await observeFileBackedOwnedDocument(bootstrap: fileBacked,
            directoryPolicy: directoryPolicy, request: request)
    case .untitled(let untitled):
        try await observeUntitledDocument(bootstrap: untitled, request: request)
    }
}

@MainActor
private func observeFileBackedOwnedDocument(bootstrap: OwnedDocumentBootstrap,
                                            directoryPolicy: OwnedDocumentDirectoryPolicy,
                                            request: NativeRequest) async throws {
    guard ["observe", "watch"].contains(request.command), request.bundle_id == bootstrap.bundle_id, request.pid == bootstrap.pid,
          request.text_policy == nil else { throw NativeFailure("private owned document request does not match its registration") }
    let registration = try bootstrap.verifiedRegistration(directoryPolicy: directoryPolicy)
    let permissions = SourceMain.preflight()
    guard permissions.accessibility else { throw NativeFailure("Accessibility permission unavailable") }
    let app = AppIdentity(bundle_id: registration.bundleID, name: "TextEdit", pid: registration.pid)
    let session = AXSession(app: app, request: request, ownedDocumentRegistration: registration)
    let streamID = UUID().uuidString.lowercased()
    var sequence: UInt64 = 0
    var diagnosticCount = 0
    let cancellation = OwnedDocumentCancellation()
    let signals: [any DispatchSourceSignal] = [SIGTERM, SIGINT, SIGHUP].map { number in
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number,
            queue: DispatchQueue(label: "cu.source.owned-stop-\(number)"))
        source.setEventHandler { @Sendable in cancellation.cancel() }
        source.resume()
        return source
    }
    defer { for source in signals { source.cancel() } }
    do {
        repeat {
            if cancellation.cancelled { break }
            // First-save and private-file modes retain exact file-version checks.
            // The existing overwrite mode follows the exact AXDocument path while
            // Main independently admits the initial or causally proven saved version.
            _ = try bootstrap.verifiedRegistration(directoryPolicy: directoryPolicy,
                verifyInitialFileVersion: false)
            sequence += 1
            let started = UInt64(Date().timeIntervalSince1970 * 1000)
            let scope = OwnedDocumentReadScope(snapshotID: "\(streamID)-tree-\(sequence)", sourceSequence: sequence,
                observedMS: started, validUntilMS: started + UInt64(request.timeout) + 1_000, clockDomain: "native_unix_ms")
            let timer = SourceMain.watchdog(timeoutMS: request.timeout)
            let result = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) },
                                            ownedDocumentScope: scope)
            timer.cancel()
            if cancellation.cancelled { break }
            guard result.clock_pair_valid, let responseClock = boundedNativeClockPair() else {
                throw NativeFailure("private owned read did not produce a bounded Source clock pair")
            }
            let diagnostic = OwnedDocumentReadDiagnostic(sequence: sequence,
                observer_available: result.observer_available, observer_reason: result.observer_reason,
                evidence_present: result.owned_document_evidence != nil,
                profile_eligible: result.owned_document_evidence?.profile_eligible ?? false,
                scope_complete: result.owned_document_evidence?.scope_complete ?? false,
                private_boundary_present: result.owned_document_identity_boundary != nil)
            if diagnosticCount < 8, var data = try? JSONEncoder().encode(diagnostic), data.count <= 4096 {
                diagnosticCount += 1
                data.append(0x0a)
                try? FileHandle.standardError.write(contentsOf: data)
            }
            var structure = result.read.structure
            structure.owned_document_evidence = nil
            _ = try bootstrap.verifiedRegistration(directoryPolicy: directoryPolicy,
                verifyInitialFileVersion: false)
            let now = responseClock.unixMs
            if let evidence = result.owned_document_evidence, evidence.profile_eligible,
               evidence.provenance.sourceSequence == sequence,
               evidence.provenance.snapshotID == scope.snapshotID,
               evidence.provenance.clockDomain == scope.clockDomain,
               evidence.provenance.identityBoundary == result.owned_document_identity_boundary,
               now >= result.finished_unix_ms && now < evidence.provenance.validUntilMS {
                structure.owned_document_evidence = evidence
            }
            try SourceMain.emit(StreamObservationResponse(stream_id: streamID, sequence: sequence,
                received_uptime_ns: responseClock.uptimeNs, received_unix_ms: now, permissions: SourceMain.preflight(),
                structure: structure, structure_started_uptime_ns: result.read.started,
                structure_finished_uptime_ns: result.read.finished,
                structure_started_unix_ms: result.started_unix_ms, structure_finished_unix_ms: result.finished_unix_ms,
                frame_ref: nil, tree_revision: result.tree_revision, observer_revision: result.observer_revision,
                observer_available: false, observer_reason: "Generic AX observer coverage was not observed in private owned mode.",
                ocr: Ocr(), errors: ["Private owned scope does not provide generic AX completeness, screenshots or OCR."]))
            if request.command != "watch" { break }
            try await Task.sleep(for: .milliseconds(request.interval))
        } while !cancellation.cancelled
        await session.close()
    } catch {
        await session.close()
        throw error
    }
}
