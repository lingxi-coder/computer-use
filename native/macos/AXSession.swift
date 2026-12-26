import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import os

struct AXSessionRead: Sendable {
    var read: StructureRead
    let tree_revision: UInt64
    let observer_revision: UInt64
    let observer_root_available: Bool
    let clock_pair_valid: Bool
    var observer_available: Bool { observer_root_available }
    let observer_reason: String?
    let started_unix_ms: UInt64
    let finished_unix_ms: UInt64
    let identity_boundary: SourceIdentityBoundary?
    let owned_document_identity_boundary: SourceIdentityBoundary?
    let owned_document_evidence: OwnedDocumentReceiverEvidence?
    let owned_untitled_document_evidence: OwnedUntitledDocumentReceiverEvidence?
    let backgroundWindowContext: BackgroundAXWindowContext?
    /// Reader-local actual-CF continuity for the first capture baseline only.
    /// This is never serialized and does not grant input or general authority.
    let captureRootContinuous: Bool?

    init(read: StructureRead, tree_revision: UInt64, observer_revision: UInt64,
         observer_available: Bool, observer_reason: String?, started_unix_ms: UInt64,
         finished_unix_ms: UInt64, identity_boundary: SourceIdentityBoundary? = nil,
         owned_document_identity_boundary: SourceIdentityBoundary? = nil,
         owned_document_evidence: OwnedDocumentReceiverEvidence? = nil,
         owned_untitled_document_evidence: OwnedUntitledDocumentReceiverEvidence? = nil,
         captureRootContinuous: Bool? = nil,
         backgroundWindowContext: BackgroundAXWindowContext? = nil,
         clock_pair_valid: Bool = true) {
        self.read = read
        self.tree_revision = tree_revision
        self.observer_revision = observer_revision
        self.observer_root_available = observer_available
        self.observer_reason = observer_reason
        self.clock_pair_valid = clock_pair_valid
        self.started_unix_ms = started_unix_ms
        self.finished_unix_ms = finished_unix_ms
        self.identity_boundary = identity_boundary
        self.owned_document_identity_boundary = owned_document_identity_boundary
        self.owned_document_evidence = owned_document_evidence
        self.owned_untitled_document_evidence = owned_untitled_document_evidence
        self.backgroundWindowContext = backgroundWindowContext
        self.captureRootContinuous = captureRootContinuous
    }
}

private func unixMilliseconds() -> UInt64 {
    UInt64(max(0, Date().timeIntervalSince1970 * 1000))
}

func validBackgroundAXActionNames(_ names: [String]) -> Bool {
    names.count <= 32
        && names.allSatisfy { !$0.isEmpty && $0.utf8.count <= 64
            && !$0.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) }
        && Set(names).count == names.count
}

private func closedRead(app: AppIdentity, reason: String) -> AXSessionRead {
    var structure = Structure(app: app)
    structure.incomplete_reason = reason
    let clock = boundedNativeClockPair()
    let now = clock?.uptimeNs ?? 0
    let wall = clock?.unixMs ?? 0
    return AXSessionRead(read: StructureRead(structure: structure, started: now, finished: now, secureFrames: [],
                                            privacyRejection: .readUnavailable),
                         tree_revision: 0, observer_revision: 0, observer_available: false,
                         observer_reason: reason, started_unix_ms: wall, finished_unix_ms: wall,
                         clock_pair_valid: clock != nil)
}

// AXVisiblePrivacy walks a bounded tree recursively (request.depthLimit <= 12).
// In debug builds its captured local state is large enough that the platform's
// default ~512 KiB NSThread stack can exhaust during an AX RPC. Keep the worker
// reserve fixed and bounded without reducing the census or privacy limits.
let axSessionWorkerStackSize = 2 * 1024 * 1024

func configureAXSessionWorkerStack(_ thread: Thread) {
    thread.stackSize = axSessionWorkerStackSize
}

private struct AXReadCommand: Sendable {
    let frontmostPID: UInt32?
    let ownedDocumentScope: OwnedDocumentReadScope?
    let ownedUntitledDocumentScope: OwnedUntitledDocumentReadScope?
    let ownedFirstSaveScope: OwnedFirstSaveScope?
    let ownedFirstSaveStage: OwnedFirstSaveStage?
    let ownedFirstSaveSourceSessionID: String?
    let ownedFirstSaveAdmissionWindowID: String?
    let ownedFirstSaveAdmissionIdentityBoundary: SourceIdentityBoundary?
    let ownedFirstSaveSavedDocument: Bool
    let backgroundAXOnly: Bool
    let reply: CheckedContinuation<AXSessionRead, Never>
}

private enum AXCommand: Sendable {
    case read(AXReadCommand), close, idle
}

/// Only Sendable requests and continuations cross the thread boundary. AX refs
/// are created inside workerMain and never enter this lock's state.
private final class AXMailbox: Sendable {
    private struct State: Sendable {
        var reads: [AXReadCommand] = []
        var closing = false
        var finished = false
        var closeReply: CheckedContinuation<Void, Never>?
    }
    private let state = OSAllocatedUnfairLock(initialState: State())
    let app: AppIdentity

    init(app: AppIdentity) { self.app = app }

    func enqueue(_ command: AXReadCommand) -> Bool {
        state.withLock {
            guard !$0.closing, $0.reads.count < 2 else { return false }
            $0.reads.append(command)
            return true
        }
    }

    func next() -> AXCommand {
        state.withLock {
            if $0.closing { return .close }
            if !$0.reads.isEmpty { return .read($0.reads.removeFirst()) }
            return .idle
        }
    }

    func requestClose(_ reply: CheckedContinuation<Void, Never>? = nil) {
        let result = state.withLock { value -> (Bool, [AXReadCommand]) in
            if value.finished { return (true, []) }
            value.closing = true
            if let reply { value.closeReply = reply }
            let abandoned = value.reads
            value.reads.removeAll()
            return (false, abandoned)
        }
        for command in result.1 {
            command.reply.resume(returning: closedRead(app: app, reason: "AX session closed"))
        }
        if result.0 { reply?.resume() }
    }

    func finishClose() {
        let reply = state.withLock { value in
            value.finished = true
            let reply = value.closeReply
            value.closeReply = nil
            return reply
        }
        reply?.resume()
    }
}

/// One resident session per explicitly selected target process. The actor only
/// owns a Sendable mailbox; its dedicated Thread owns every AX reference and
/// the AXObserver run loop. No unchecked Sendable conformance is needed.
actor AXSession {
    private let app: AppIdentity
    private let mailbox: AXMailbox
    private var closing = false
    private var closed = false
    private var closeWaiters: [CheckedContinuation<Void, Never>] = []

    init(app: AppIdentity, request: NativeRequest,
         ownedDocumentRegistration: OwnedDocumentReceiverRegistration? = nil,
         ownedUntitledLaunchScope: OwnedDocumentUntitledLaunchScope? = nil) {
        self.app = app
        let mailbox = AXMailbox(app: app)
        self.mailbox = mailbox
        let expectedProcess = ProcessStamp.read(pid: app.pid)
        let thread = Thread {
            let worker = AXSessionWorker(app: app, request: request, expectedProcess: expectedProcess,
                ownedDocumentRegistration: ownedDocumentRegistration,
                ownedUntitledLaunchScope: ownedUntitledLaunchScope)
            while true {
                switch mailbox.next() {
                case .read(let command):
                    let result = autoreleasepool {
                        worker.read(frontmostPID: command.frontmostPID,
                            ownedDocumentScope: command.ownedDocumentScope,
                            ownedUntitledDocumentScope: command.ownedUntitledDocumentScope,
                            ownedFirstSaveScope: command.ownedFirstSaveScope,
                            ownedFirstSaveStage: command.ownedFirstSaveStage,
                            ownedFirstSaveSourceSessionID: command.ownedFirstSaveSourceSessionID,
                            ownedFirstSaveAdmissionWindowID: command.ownedFirstSaveAdmissionWindowID,
                            ownedFirstSaveAdmissionIdentityBoundary: command.ownedFirstSaveAdmissionIdentityBoundary,
                            ownedFirstSaveSavedDocument: command.ownedFirstSaveSavedDocument,
                            backgroundAXOnly: command.backgroundAXOnly)
                    }
                    command.reply.resume(returning: result)
                case .close:
                    worker.close()
                    mailbox.finishClose()
                    return
                case .idle:
                    worker.pumpNotifications()
                }
            }
        }
        thread.name = "cu.source.ax-session"
        thread.qualityOfService = .userInitiated
        configureAXSessionWorkerStack(thread)
        thread.start()
    }

    func read(frontmostPID: UInt32?, ownedDocumentScope: OwnedDocumentReadScope? = nil,
              ownedUntitledDocumentScope: OwnedUntitledDocumentReadScope? = nil,
              ownedFirstSaveScope: OwnedFirstSaveScope? = nil,
              ownedFirstSaveStage: OwnedFirstSaveStage? = nil,
              ownedFirstSaveSourceSessionID: String? = nil,
              ownedFirstSaveAdmissionWindowID: String? = nil,
              ownedFirstSaveAdmissionIdentityBoundary: SourceIdentityBoundary? = nil,
              ownedFirstSaveSavedDocument: Bool = false) async -> AXSessionRead {
        guard !closing else { return closedRead(app: app, reason: "AX session closed") }
        return await withCheckedContinuation { reply in
            if !mailbox.enqueue(AXReadCommand(frontmostPID: frontmostPID,
                                               ownedDocumentScope: ownedDocumentScope,
                                               ownedUntitledDocumentScope: ownedUntitledDocumentScope,
                                               ownedFirstSaveScope: ownedFirstSaveScope,
                                               ownedFirstSaveStage: ownedFirstSaveStage,
                                               ownedFirstSaveSourceSessionID: ownedFirstSaveSourceSessionID,
                                               ownedFirstSaveAdmissionWindowID: ownedFirstSaveAdmissionWindowID,
                                               ownedFirstSaveAdmissionIdentityBoundary: ownedFirstSaveAdmissionIdentityBoundary,
                                               ownedFirstSaveSavedDocument: ownedFirstSaveSavedDocument,
                                               backgroundAXOnly: false, reply: reply)) {
                reply.resume(returning: closedRead(app: app, reason: "AX session request queue full or closed"))
            }
        }
    }

    func readBackgroundAXOnly() async -> AXSessionRead {
        guard !closing else { return closedRead(app: app, reason: "AX session closed") }
        return await withCheckedContinuation { reply in
            if !mailbox.enqueue(AXReadCommand(frontmostPID: nil, ownedDocumentScope: nil,
                                               ownedUntitledDocumentScope: nil,
                                               ownedFirstSaveScope: nil, ownedFirstSaveStage: nil,
                                               ownedFirstSaveSourceSessionID: nil,
                                               ownedFirstSaveAdmissionWindowID: nil,
                                               ownedFirstSaveAdmissionIdentityBoundary: nil,
                                               ownedFirstSaveSavedDocument: false,
                                               backgroundAXOnly: true, reply: reply)) {
                reply.resume(returning: closedRead(app: app, reason: "AX session request queue full or closed"))
            }
        }
    }

    func close() async {
        if closed { return }
        if closing {
            await withCheckedContinuation { closeWaiters.append($0) }
            return
        }
        closing = true
        await withCheckedContinuation { mailbox.requestClose($0) }
        closed = true
        for waiter in closeWaiters { waiter.resume() }
        closeWaiters.removeAll()
    }

    deinit { mailbox.requestClose() }
}

struct AXElementContext: Equatable {
    let role: String
    let subrole: String?
    let frame: Rect
    let window: String
}

struct AXRootWindowProof: Equatable {
    let sourceSessionID: String
    let sessionEpoch: UInt64
    let process: KernelProcessIdentity
    let windowID: String
    let frame: Rect

    init?(_ context: WindowContext?) {
        guard let context,
              !context.source_session_id.isEmpty,
              context.session_epoch > 0,
              context.process.pid > 0,
              context.origin_window_id.hasPrefix("window-"),
              context.origin_window_frame.valid else { return nil }
        sourceSessionID = context.source_session_id
        sessionEpoch = context.session_epoch
        process = context.process
        windowID = context.origin_window_id
        frame = context.origin_window_frame
    }
}

func sameSelectedRoot(before: AXRootWindowProof?, after: AXRootWindowProof?, activeLayer: String?) -> Bool {
    guard let before, let after else { return false }
    return before == after && activeLayer == before.windowID
}

/// A read-local value can report whether its selected AX root matches the
/// actual retained root that started this AXSession. Unknown projections do not
/// initialize, clear, or recover the baseline; a witnessed replacement is
/// terminal for the lifetime of the session.
func observeCaptureRootContinuity(selectedRoot: MenuRetainedToken?, qualifies: Bool,
                                  baseline: inout MenuRetainedToken?,
                                  replacementLatched: inout Bool) -> Bool? {
    guard qualifies, let selectedRoot else { return nil }
    if replacementLatched { return false }
    guard let existingBaseline = baseline else {
        baseline = selectedRoot
        return true
    }
    guard existingBaseline.matches(selectedRoot.element) else {
        replacementLatched = true
        return false
    }
    return true
}

func canBeginWindowInventoryIdentityRevalidation(
    inventoryChanged: Bool,
    continuityVerified: Bool,
    dirty: Bool,
    processStable: Bool,
    frontmostStable: Bool,
    observerHealthy: Bool,
    bindingBoundaryInvalidationAvailable: Bool,
    hasSelectedRootProof: Bool
) -> Bool {
    inventoryChanged && continuityVerified && !dirty && processStable && frontmostStable
        && observerHealthy && bindingBoundaryInvalidationAvailable && hasSelectedRootProof
}

func canAcceptWindowInventoryIdentityRevalidationRead(
    rootStable: Bool,
    observerHealthy: Bool,
    observerRevisionStable: Bool,
    dirty: Bool,
    contentDirty: Bool,
    complete: Bool,
    treeStable: Bool,
    allCandidatesReused: Bool
) -> Bool {
    rootStable && observerHealthy && observerRevisionStable && !dirty && !contentDirty && complete
        && treeStable && allCandidatesReused
}

@discardableResult
func establishFreshContentReadBaseline(_ contentDirty: inout Bool) -> Bool {
    let changedBeforeRead = contentDirty
    contentDirty = false
    return changedBeforeRead
}

/// Retains only notification-covered identities across reads. Read-scoped
/// references are separate and disappear at the next read boundary.
final class AXIdentityRegistry {
    enum Assignment {
        case existing(String, UiObjectIdentityContinuity)
        case inserted(String, UiObjectIdentityContinuity)
        case changed, full
    }
    private struct Entry {
        let element: CFTypeRef
        var context: AXElementContext
        let id: String
        var ownerRoot: CFTypeRef?
        var candidate: Bool
        var candidateReused: Bool
    }
    struct CandidateSummary {
        let count: Int
        let reused: Int
        var discarded: Int { count - reused }
    }
    let capacity: Int
    let sessionID: String
    private(set) var generation: UInt64 = 1
    private var sequence: UInt64 = 0
    private var entries: [Entry] = []
    private struct ReadEntry {
        let element: CFTypeRef
        let context: AXElementContext
        let id: String
        let continuity: UiObjectIdentityContinuity
    }
    private var readEntries: [ReadEntry] = []
    private var readSequence: UInt64 = 0
    private var candidateRevalidation = false
    var count: Int { entries.count }
    var readCount: Int { readEntries.count }

    init(capacity: Int, sessionID: String = UUID().uuidString.lowercased()) {
        self.capacity = max(1, min(capacity, 512))
        self.sessionID = sessionID
    }

    func beginRead() {
        readEntries.removeAll(keepingCapacity: true)
        readSequence &+= 1
    }

    func assign(_ element: CFTypeRef, context: AXElementContext,
                ownerRoot: CFTypeRef? = nil, continuityCovered: Bool = true) -> Assignment {
        if let index = readEntries.firstIndex(where: { CFEqual($0.element, element) }) {
            guard readEntries[index].context == context else { return .changed }
            return .existing(readEntries[index].id, readEntries[index].continuity)
        }

        if let index = entries.firstIndex(where: { CFEqual($0.element, element) }) {
            if continuityCovered {
                entries[index].context = context
                entries[index].ownerRoot = ownerRoot
                if entries[index].candidate { entries[index].candidateReused = true }
                guard readEntries.count < capacity else { return .full }
                readEntries.append(ReadEntry(element: element, context: context,
                    id: entries[index].id, continuity: .notificationCovered))
                return .existing(entries[index].id, .notificationCovered)
            }
            entries.remove(at: index)
        }

        guard readEntries.count < capacity else { return .full }
        sequence += 1
        let id: String
        let continuity: UiObjectIdentityContinuity
        if continuityCovered, entries.count < capacity {
            id = "ax-\(sessionID)-g\(generation)-e\(sequence)"
            continuity = .notificationCovered
            entries.append(Entry(element: element, context: context, id: id, ownerRoot: ownerRoot,
                                 candidate: false, candidateReused: false))
        } else {
            id = "ax-\(sessionID)-g\(generation)-r\(readSequence)-e\(sequence)"
            continuity = .readScoped
        }
        readEntries.append(ReadEntry(element: element, context: context, id: id, continuity: continuity))
        return .inserted(id, continuity)
    }

    func invalidateObjects(_ elements: [CFTypeRef]) {
        guard !elements.isEmpty else { return }
        entries.removeAll { entry in elements.contains(where: { CFEqual(entry.element, $0) }) }
        readEntries.removeAll { entry in elements.contains(where: { CFEqual(entry.element, $0) }) }
    }

    func invalidateCurrentReadObjects() {
        invalidateObjects(readEntries.map(\.element))
        readEntries.removeAll(keepingCapacity: true)
    }

    func prune(to observed: [CFTypeRef]) {
        entries.removeAll { entry in !observed.contains(where: { CFEqual(entry.element, $0) }) }
    }

    func hasUniqueIdentityMatch(_ element: CFTypeRef) -> Bool {
        let retained = entries.filter { CFEqual($0.element, element) }
        let current = readEntries.filter { CFEqual($0.element, element) }
        guard retained.count <= 1, current.count <= 1 else { return false }
        if let retained = retained.first, let current = current.first {
            return retained.id == current.id
        }
        return !retained.isEmpty || !current.isEmpty
    }

    @discardableResult
    func beginOneReadCandidateRevalidation() -> Int {
        precondition(!candidateRevalidation)
        candidateRevalidation = true
        generation += 1
        sequence = 0
        for index in entries.indices {
            entries[index].candidate = true
            entries[index].candidateReused = false
        }
        return entries.count
    }

    func finishOneReadCandidateRevalidation() -> CandidateSummary {
        precondition(candidateRevalidation)
        let candidates = entries.filter(\.candidate)
        let summary = CandidateSummary(count: candidates.count, reused: candidates.filter(\.candidateReused).count)
        entries.removeAll { $0.candidate && !$0.candidateReused }
        for index in entries.indices {
            entries[index].candidate = false
            entries[index].candidateReused = false
        }
        candidateRevalidation = false
        return summary
    }

    var candidateReuseCount: Int {
        entries.filter { $0.candidate && $0.candidateReused }.count
    }

    func contains(_ element: CFTypeRef) -> Bool {
        entries.contains { CFEqual($0.element, element) }
            || readEntries.contains { CFEqual($0.element, element) }
    }

    func uniqueObjectRef(for element: CFTypeRef) -> String? {
        if let readMatches = readEntries.filter({ CFEqual($0.element, element) }).first,
           readEntries.filter({ CFEqual($0.element, element) }).count == 1 {
            return readMatches.continuity == .notificationCovered ? readMatches.id : nil
        }
        var id: String?
        var count = 0
        for entry in entries where CFEqual(entry.element, element) {
            count += 1
            id = entry.id
            if count > 1 { return nil }
        }
        return count == 1 ? id : nil
    }

    func diagnosticRoleCategory(for element: CFTypeRef) -> AXRetainedRoleCategory {
        var matchCount = 0
        var role: String?
        for entry in entries where CFEqual(entry.element, element) {
            matchCount += 1
            role = entry.context.role
            if matchCount > 1 { break }
        }
        return axRetainedRoleCategory(matchCount: matchCount, role: role)
    }

    func diagnosticOwnerRootMatch(for element: CFTypeRef, selectedRoot: CFTypeRef?) -> Bool? {
        var matchCount = 0
        var ownerRoot: CFTypeRef?
        for entry in entries where CFEqual(entry.element, element) {
            matchCount += 1
            ownerRoot = entry.ownerRoot
            if matchCount > 1 { break }
        }
        return axOwnerRootMatchesSelectedRoot(
            matchCount: matchCount,
            cachedOwnerRoot: ownerRoot,
            selectedRoot: selectedRoot)
    }

    func diagnosticSelectedRootWindowMatch(for element: CFTypeRef, selectedRootWindowID: String?) -> Bool? {
        var matchCount = 0
        var cachedWindow: String?
        for entry in entries where CFEqual(entry.element, element) {
            matchCount += 1
            cachedWindow = entry.context.window
            if matchCount > 1 { break }
        }
        return axRetainedWindowMatchesSelectedRoot(
            matchCount: matchCount,
            cachedWindow: cachedWindow,
            selectedRootWindowID: selectedRootWindowID)
    }

    func identityBoundary(globalRootVerified: Bool) -> SourceIdentityBoundary? {
        guard globalRootVerified, generation > 0,
              let session = UUID(uuidString: sessionID) else { return nil }
        return SourceIdentityBoundary(namespace: session.uuidString.lowercased(), generation: generation)
    }

    /// The same registry namespace and generation, admitted only by a complete
    /// dedicated owned-scope read rather than by generic Structure completeness.
    func ownedScopeIdentityBoundary(complete: Bool) -> SourceIdentityBoundary? {
        guard complete, generation > 0,
              let session = UUID(uuidString: sessionID) else { return nil }
        return SourceIdentityBoundary(namespace: session.uuidString.lowercased(), generation: generation)
    }

    func invalidate() {
        entries.removeAll()
        readEntries.removeAll()
        candidateRevalidation = false
        generation += 1
        sequence = 0
    }
}

struct ProcessStamp: Equatable, Sendable {
    let seconds: UInt64
    let micros: UInt64
    static func read(pid: UInt32) -> ProcessStamp? {
        guard pid > 0, pid <= UInt32(Int32.max) else { return nil }
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
        guard proc_pidinfo(Int32(pid), PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return ProcessStamp(seconds: info.pbi_start_tvsec, micros: info.pbi_start_tvusec)
    }
}

/// Extend the same non-atomic read interval through optional proof queries and
/// final checks, preserving the original AX start used for freshness mapping.
func finishAXSessionStructureRead(_ read: StructureRead, finishedNs: UInt64) -> StructureRead {
    StructureRead(structure: read.structure, started: read.started, finished: finishedNs,
                  secureFrames: read.secureFrames, visiblePrivacy: read.visiblePrivacy,
                  privacyRejection: read.privacyRejection,
                  modalScopedReadEligible: read.modalScopedReadEligible)
}

struct AXWindowContext: Equatable, Sendable {
    let id: UInt32
    let frame: Rect
    let zIndex: UInt32
}

/// An AX traversal is a series of RPCs, not an atomic snapshot. Revalidate the
/// target lifetime and window mapping after them even when notifications were
/// unsupported. On mismatch the caller discards every returned AX field.
func axPostReadContextMatches(expectedProcess: ProcessStamp, actualProcess: ProcessStamp?,
                              before: [AXWindowContext], after: [AXWindowContext]) -> Bool {
    actualProcess == expectedProcess && before == after
}

struct ScopedWindowCreatedRetryBaseline {
    let selectedRoot: MenuRetainedToken
    let rootProof: AXRootWindowProof
}

func scopedWindowCreatedRetryBaseline(hasScopedTableRequest: Bool,
                                      selectedRoot: MenuRetainedToken?,
                                      rootProof: AXRootWindowProof?) -> ScopedWindowCreatedRetryBaseline? {
    guard hasScopedTableRequest, let selectedRoot, let rootProof else { return nil }
    return ScopedWindowCreatedRetryBaseline(selectedRoot: selectedRoot, rootProof: rootProof)
}

func isScopedWindowCreatedAuxiliaryCandidate(hasScopedTableRequest: Bool,
                                             isRowPopupRequest: Bool,
                                             selectedRoot: MenuRetainedToken?,
                                             callbackElement: CFTypeRef) -> Bool {
    guard hasScopedTableRequest, !isRowPopupRequest, let selectedRoot else { return false }
    return !selectedRoot.matches(callbackElement)
}

func shouldRetryScopedWindowCreatedRead(hasScopedTableRequest: Bool,
                                        hasRetainedSelectedRoot: Bool,
                                        windowCreatedPending: Bool,
                                        alreadyRetried: Bool,
                                        rejection: ReadPrivacyRejection?) -> Bool {
    guard hasScopedTableRequest, hasRetainedSelectedRoot,
          windowCreatedPending, !alreadyRetried else { return false }
    switch rejection {
    case .some(.scopeBoundaryChanged), .some(.rootContinuityChanged), .some(.notificationDuringRead):
        return true
    default:
        return false
    }
}

func scopedWindowCreatedRootRevalidationAccepts(previous: ScopedWindowCreatedRetryBaseline?,
                                                currentRoot: MenuRetainedToken?,
                                                currentContext: WindowContext?,
                                                sameReadScopedPrivacyEligible: Bool) -> Bool {
    guard sameReadScopedPrivacyEligible, let previous, let currentRoot,
          let currentProof = AXRootWindowProof(currentContext),
          previous.rootProof == currentProof else { return false }
    return previous.selectedRoot.matches(currentRoot.element)
}

func scopedNativeWindowInventoryMatchesAuditedAuxiliaries(
    selectedWindowID: String,
    selectedWindowFrame: Rect,
    processID: UInt32,
    nativeWindows: [AXWindowContext],
    auditedAuxiliaries: [VisiblePrivacyAuxiliaryFingerprint]
) -> Bool {
    guard selectedWindowID.hasPrefix("window-"),
          let selectedID = UInt32(selectedWindowID.dropFirst("window-".count)), selectedID > 0,
          processID > 0,
          !nativeWindows.isEmpty, nativeWindows.count <= 32,
          auditedAuxiliaries.count <= 1,
          Set(nativeWindows.map(\.id)).count == nativeWindows.count,
          let selected = nativeWindows.filter({ $0.id == selectedID }).first,
          selected.frame == selectedWindowFrame else { return false }
    let extras = nativeWindows.filter { $0.id != selectedID }
    guard extras.count == auditedAuxiliaries.count else { return false }
    for auxiliary in auditedAuxiliaries {
        guard auxiliary.processID == processID,
              auxiliary.cgWindowID > 0,
              auxiliary.windowID == "window-\(auxiliary.cgWindowID)",
              auxiliary.role == kAXWindowRole,
              auxiliary.subrole == "AXDialog",
              !auxiliary.modal, !auxiliary.focused,
              let match = extras.filter({ $0.id == auxiliary.cgWindowID }).first,
              match.frame == auxiliary.frame else { return false }
    }
    return true
}

struct TreeContext: Equatable {
    let element: CFTypeRef
    let parentElement: CFTypeRef?
    let siblingIndex: Int?
    let window: String
    let role: String
    let subrole: String?
    let frame: Rect
    let group: String?

    init(_ object: UiObject, observed: ObservedAXElement) {
        self.init(object, element: observed.element,
                  parentElement: observed.parentElement,
                  siblingIndex: observed.siblingIndex)
    }

    init(_ object: UiObject, element: CFTypeRef, parentElement: CFTypeRef?, siblingIndex: Int?) {
        self.element = element
        self.parentElement = parentElement
        self.siblingIndex = siblingIndex
        window = object.window_id; role = object.role; subrole = object.subrole
        frame = object.frame; group = object.group
    }

    /// Test helper for pure topology checks; the string values stand in for
    /// CFEqual references and are deliberately independent from projected IDs.
    init(_ object: UiObject) {
        element = object.instance_ref as CFString
        parentElement = object.parent.map { $0 as CFString }
        siblingIndex = 0
        window = object.window_id; role = object.role; subrole = object.subrole
        frame = object.frame; group = object.group
    }

    static func == (lhs: TreeContext, rhs: TreeContext) -> Bool {
        let sameParent: Bool
        switch (lhs.parentElement, rhs.parentElement) {
        case (nil, nil): sameParent = true
        case let (left?, right?): sameParent = CFEqual(left, right)
        default: sameParent = false
        }
        return CFEqual(lhs.element, rhs.element) && sameParent
            && lhs.siblingIndex == rhs.siblingIndex && lhs.window == rhs.window
            && lhs.role == rhs.role && lhs.subrole == rhs.subrole
            && lhs.frame == rhs.frame && lhs.group == rhs.group
    }
}

func unchangedAXTreeBaseline(previous: [TreeContext]?, previousLayer: String?,
                             current: [TreeContext], currentLayer: String?) -> Bool {
    guard let previous,
          previous.allSatisfy({ $0.siblingIndex != nil }),
          current.allSatisfy({ $0.siblingIndex != nil }) else { return false }
    return previous == current && previousLayer == currentLayer
}

struct ContentContext: Equatable {
    let title: String?
    let description: String?
    let value: UiValue?
    let enabled: Bool
    let actions: [String]
    let secure: Bool
    let focused: Bool
    let inView: Bool
    let scroll: ScrollState?
    init(_ object: UiObject) {
        title = object.title; description = object.description; value = object.value
        enabled = object.enabled; actions = object.actions; secure = object.secure
        focused = object.focused; inView = object.in_view; scroll = object.scroll
    }
}

/// The C callback's refcon is an unretained worker pointer. Its run-loop source
/// is installed only on this worker's thread and removed before worker release;
/// AXObserver never invokes this callback on an actor or unrelated thread.
private func sessionAXCallback(_ observer: AXObserver, _ element: AXUIElement,
                               _ notification: CFString, _ context: UnsafeMutableRawPointer?) {
    guard let context else { return }
    Unmanaged<AXSessionWorker>.fromOpaque(context).takeUnretainedValue().notified(notification, element: element)
}

private struct AXObserverRegistrationFailureDiagnostic: Encodable {
    let kind = "source_ax_observer_registration_failure"
    let notification: String
    let error_code: Int32
    let role: String
    let subrole: String?
    let frame: Rect?
    let window_id: String?
    let instance_ref: String?
    let identity_generation: UInt64
}

private struct AXObjectNotificationRegistration {
    let element: AXUIElement
    let notification: ObserverNotification
    let succeeded: Bool
    let errorCode: Int32?
}

private func typedAXNotification(_ name: String) -> ObserverNotification? {
    switch name {
    case kAXUIElementDestroyedNotification: return .uiElementDestroyed
    case "AXCreated": return .created
    case kAXWindowMovedNotification: return .moved
    case kAXWindowResizedNotification: return .resized
    case kAXLayoutChangedNotification: return .layoutChanged
    case kAXValueChangedNotification: return .valueChanged
    case kAXTitleChangedNotification: return .titleChanged
    case "AXRowCountChanged": return .rowCountChanged
    default: return nil
    }
}

private struct AXIdentityContinuityDiagnostic: Encodable {
    let kind = "source_ax_identity_continuity"
    let reason: String
    let inventory_changed: Bool
    let candidate_started: Bool
    let process_stable: Bool
    let root_proof_available: Bool
    let root_stable: Bool
    let observer_healthy: Bool
    let observer_stable_during_read: Bool
    let content_dirty_before_read: Bool
    let content_stable_during_read: Bool
    let candidate_count: Int
    let candidate_reused: Int
}

enum AXInvalidatingNotificationKind: String, Encodable {
    case elementDestroyed = "element_destroyed"
    case windowMoved = "window_moved"
    case windowResized = "window_resized"
    case windowCreated = "window_created"
    case focusedWindowChanged = "focused_window_changed"
    case focusedElementChanged = "focused_element_changed"
    case applicationActivated = "application_activated"
    case applicationDeactivated = "application_deactivated"
    case layoutChanged = "layout_changed"
    case sheetCreated = "sheet_created"
    case menuOpened = "menu_opened"
    case menuClosed = "menu_closed"
    case unknown
}

enum AXRetainedRoleCategory: String, Encodable {
    case windowRoot = "window_root"
    case textReceiver = "text_receiver"
    case button
    case group
    case staticText = "static_text"
    case other
    case none
    case unknown
}

func axRetainedRoleCategory(matchCount: Int, role: String?) -> AXRetainedRoleCategory {
    guard matchCount > 0 else { return .none }
    guard matchCount == 1, let role else { return .unknown }
    switch role {
    case kAXWindowRole: return .windowRoot
    case kAXTextFieldRole, kAXTextAreaRole: return .textReceiver
    case kAXButtonRole, kAXPopUpButtonRole, kAXMenuButtonRole, kAXCheckBoxRole, kAXRadioButtonRole:
        return .button
    case kAXGroupRole: return .group
    case kAXStaticTextRole: return .staticText
    default: return .other
    }
}

/// False means no retained CFEqual entry exists; nil means root proof or unique
/// retained identity is unavailable, so no window comparison is justified.
func axRetainedWindowMatchesSelectedRoot(matchCount: Int, cachedWindow: String?,
                                         selectedRootWindowID: String?) -> Bool? {
    guard let selectedRootWindowID else { return nil }
    if matchCount == 0 { return false }
    guard matchCount == 1, let cachedWindow else { return nil }
    return cachedWindow == selectedRootWindowID
}

func axOwnerRootMatchesSelectedRoot(matchCount: Int, cachedOwnerRoot: CFTypeRef?,
                                    selectedRoot: CFTypeRef?) -> Bool? {
    guard matchCount == 1, let cachedOwnerRoot, let selectedRoot else { return nil }
    return CFEqual(cachedOwnerRoot, selectedRoot)
}

func axWindowCreatedRootMatchCount(callbackElement: CFTypeRef,
                                   actualWindowRoots: [MenuRetainedToken]) -> Int {
    actualWindowRoots.reduce(into: 0) { count, root in
        if root.matches(callbackElement) { count += 1 }
    }
}

func axWindowCreatedMatchesVerifiedSelectedRoot(matchCount: Int,
                                                callbackElement: CFTypeRef,
                                                selectedRoot: CFTypeRef?) -> Bool? {
    guard matchCount == 1, let selectedRoot else { return nil }
    return CFEqual(callbackElement, selectedRoot)
}

func axSelectedRootsMatch(previous: CFTypeRef?, currentVerified: CFTypeRef?) -> Bool? {
    guard let previous, let currentVerified else { return nil }
    return CFEqual(previous, currentVerified)
}

func axInvalidatingNotificationKind(_ notification: String) -> AXInvalidatingNotificationKind {
    switch notification {
    case kAXUIElementDestroyedNotification: return .elementDestroyed
    case kAXWindowMovedNotification: return .windowMoved
    case kAXWindowResizedNotification: return .windowResized
    case kAXWindowCreatedNotification: return .windowCreated
    case kAXFocusedWindowChangedNotification: return .focusedWindowChanged
    case kAXFocusedUIElementChangedNotification: return .focusedElementChanged
    case kAXApplicationActivatedNotification: return .applicationActivated
    case kAXApplicationDeactivatedNotification: return .applicationDeactivated
    case kAXLayoutChangedNotification: return .layoutChanged
    case kAXSheetCreatedNotification: return .sheetCreated
    case kAXMenuOpenedNotification: return .menuOpened
    case kAXMenuClosedNotification: return .menuClosed
    default: return .unknown
    }
}

struct AXInvalidatingNotificationDiagnostic: Encodable {
    let kind = "source_ax_invalidating_notification"
    let notification_kind: AXInvalidatingNotificationKind
    let registry_generation: UInt64
    let observer_revision: UInt64
    let matches_retained_registry: Bool
    let matches_application: Bool
    let retained_role_category: AXRetainedRoleCategory
    let retained_window_matches_selected_root: Bool?
    let retained_owner_root_matches_selected_cf: Bool?
}

private struct PendingWindowCreatedDiagnostic {
    let callbackElement: MenuRetainedToken
    let previousSelectedRoot: MenuRetainedToken?
    let registryGeneration: UInt64
    let observerRevision: UInt64
}

struct AXWindowCreatedTraversalDiagnostic: Encodable {
    let event_registry_generation: UInt64
    let event_observer_revision: UInt64
    let traversal_registry_generation: UInt64
    let traversal_observer_revision_before: UInt64
    let traversal_observer_revision_after: UInt64
    let actual_ax_window_root_match_count: Int
    let callback_root_matches_current_selected_cf: Bool?
    let previous_selected_root_matches_current_verified_cf: Bool?
    let raw_traversal_complete: Bool
    let observer_healthy_at_traversal_start: Bool
    let observer_revision_stable: Bool
    let observer_available_after_traversal: Bool
    let observer_continuity_verified_after_traversal: Bool

    private enum CodingKeys: String, CodingKey {
        case kind, event_registry_generation, event_observer_revision
        case traversal_registry_generation, traversal_observer_revision_before
        case traversal_observer_revision_after, actual_ax_window_root_match_count
        case callback_root_matches_current_selected_cf
        case previous_selected_root_matches_current_verified_cf
        case raw_traversal_complete, observer_healthy_at_traversal_start
        case observer_revision_stable, observer_available_after_traversal
        case observer_continuity_verified_after_traversal
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode("source_ax_window_created_traversal", forKey: .kind)
        try container.encode(event_registry_generation, forKey: .event_registry_generation)
        try container.encode(event_observer_revision, forKey: .event_observer_revision)
        try container.encode(traversal_registry_generation, forKey: .traversal_registry_generation)
        try container.encode(traversal_observer_revision_before, forKey: .traversal_observer_revision_before)
        try container.encode(traversal_observer_revision_after, forKey: .traversal_observer_revision_after)
        try container.encode(actual_ax_window_root_match_count, forKey: .actual_ax_window_root_match_count)
        if let callback_root_matches_current_selected_cf {
            try container.encode(callback_root_matches_current_selected_cf, forKey: .callback_root_matches_current_selected_cf)
        } else {
            try container.encodeNil(forKey: .callback_root_matches_current_selected_cf)
        }
        if let previous_selected_root_matches_current_verified_cf {
            try container.encode(previous_selected_root_matches_current_verified_cf,
                                 forKey: .previous_selected_root_matches_current_verified_cf)
        } else {
            try container.encodeNil(forKey: .previous_selected_root_matches_current_verified_cf)
        }
        try container.encode(raw_traversal_complete, forKey: .raw_traversal_complete)
        try container.encode(observer_healthy_at_traversal_start, forKey: .observer_healthy_at_traversal_start)
        try container.encode(observer_revision_stable, forKey: .observer_revision_stable)
        try container.encode(observer_available_after_traversal, forKey: .observer_available_after_traversal)
        try container.encode(observer_continuity_verified_after_traversal,
                             forKey: .observer_continuity_verified_after_traversal)
    }
}

private func boundedAXDiagnosticString(_ value: String?, maximum: Int = 96) -> String? {
    guard let value else { return nil }
    return String(value.prefix(maximum))
}

private func writeBoundedAXDiagnostic<T: Encodable>(_ diagnostic: T, maximumBytes: Int) {
    guard var data = try? JSONEncoder().encode(diagnostic), data.count < maximumBytes else { return }
    data.append(10)
    let originalFlags = fcntl(STDERR_FILENO, F_GETFL)
    guard originalFlags >= 0,
          fcntl(STDERR_FILENO, F_SETFL, originalFlags | O_NONBLOCK) == 0 else { return }
    data.withUnsafeBytes { bytes in _ = Darwin.write(STDERR_FILENO, bytes.baseAddress!, bytes.count) }
    _ = fcntl(STDERR_FILENO, F_SETFL, originalFlags)
}

/// Best-effort private diagnostic: a single bounded nonblocking write, after
/// the AX registration call has returned and with no observer lock held.
private func writeAXObserverRegistrationFailure(_ diagnostic: AXObserverRegistrationFailureDiagnostic) {
    writeBoundedAXDiagnostic(diagnostic, maximumBytes: 1024)
}

/// Fixed facts only; never writes object values, IDs, labels, or fingerprints.
private func writeAXIdentityContinuityDiagnostic(_ diagnostic: AXIdentityContinuityDiagnostic) {
    writeBoundedAXDiagnostic(diagnostic, maximumBytes: 768)
}

private func writeAXInvalidatingNotificationDiagnostic(_ diagnostic: AXInvalidatingNotificationDiagnostic) {
    writeBoundedAXDiagnostic(diagnostic, maximumBytes: 768)
}

private func writeAXWindowCreatedTraversalDiagnostic(_ diagnostic: AXWindowCreatedTraversalDiagnostic) {
    writeBoundedAXDiagnostic(diagnostic, maximumBytes: 768)
}

/// The generic window inventory is capped at 32. The owned proof must know
/// whether that cap hid a second frame match, so it reads a separate bounded
/// inventory and declines the sidecar if more entries exist.
private func ownedDocumentTargetWindows(pid: UInt32) -> [NativeWindow]? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return nil }
    var result: [NativeWindow] = []
    for (index, info) in list.enumerated() {
        guard let owner = info[kCGWindowOwnerPID as String] as? NSNumber,
              owner.uint32Value == pid,
              let id = info[kCGWindowNumber as String] as? NSNumber,
              let layer = info[kCGWindowLayer as String] as? NSNumber,
              layer.intValue == 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let cgFrame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { continue }
        let frame = Rect(cgFrame)
        guard frame.valid, frame.width > 0, frame.height > 0 else { continue }
        guard result.count < 512 else { return nil }
        result.append(NativeWindow(id: id.uint32Value, pid: pid, frame: frame, zIndex: UInt32(index)))
    }
    return result
}

private struct OwnedDocumentScopeAXNode {
    let element: MenuRetainedToken
    let parent: MenuRetainedToken?
    let role: OwnedDocumentAXRead<String>
    let subrole: OwnedDocumentAXRead<String>
    let modal: OwnedDocumentAXRead<Bool>
    let pid: UInt32?
    let children: OwnedDocumentAXElementArrayRead
}

private struct OwnedFirstSavePanelAXNode {
    let element: MenuRetainedToken
    let parent: MenuRetainedToken?
    let children: [MenuRetainedToken]
    let role: String
    let subrole: String?
    let identifier: String?
    let label: String?
    let frame: Rect
}

private func canonicalOwnedDocumentPath(_ path: String) -> String? {
    var buffer = [CChar](repeating: 0, count: 4 * 1024)
    let resolved = path.withCString { realpath($0, &buffer) }
    guard resolved != nil else { return nil }
    let terminator = buffer.firstIndex(of: 0) ?? buffer.endIndex
    return String(bytes: buffer[..<terminator].map { UInt8(bitPattern: $0) }, encoding: .utf8)
}

private struct OwnedDocumentPathBindingDiagnostic: Encodable {
    let kind = "owned_document_binding"
    let before: OwnedDocumentPathReadEvidence
    let after: OwnedDocumentPathReadEvidence
    let verified: Bool
}

struct OwnedDocumentProjectionGateDiagnostic: Encodable {
    let kind = "owned_document_projection_gate"
    let sequence: UInt64
    let result: OwnedDocumentProjectionGate
    let observer_state: OwnedDocumentObserverState?
    let scope_complete: Bool?
    let profile_eligible: Bool?
    let gate_summary: OwnedDocumentProjectionGateSummary

    init(sequence: UInt64, result: OwnedDocumentProjectionGate,
         evidence: OwnedDocumentReceiverEvidence?,
         gateSummary: OwnedDocumentProjectionGateSummary) {
        self.sequence = sequence
        self.result = result
        self.observer_state = evidence?.observer_state
        self.scope_complete = evidence?.scope_complete
        self.profile_eligible = evidence?.profile_eligible
        self.gate_summary = gateSummary
    }
}

private final class AXSessionWorker {
    let app: AppIdentity
    let request: NativeRequest
    let registry: AXIdentityRegistry
    let menuRegistry = MenuAnchorRegistry()
    private let rowPopupRegistry: RowPopupAnchorRegistry?
    private let modalRegistry: ModalScopeRegistry?
    private lazy var focusReader = FocusContextReader(sessionID: menuRegistry.sessionID)
    private lazy var windowReader = WindowContextReader(sessionID: menuRegistry.sessionID)
    let application: AXUIElement
    let runLoop = CFRunLoopGetCurrent()
    var observer: AXObserver?
    var observerRevision: UInt64 = 0
    private var observerWatchGeneration: UInt64 = 0
    var treeRevision: UInt64 = 1
    var dirty = false
    var contentDirty = false
    var observerReason: String?
    var applicationObserved = false
    var previousProcess: ProcessStamp?
    let boundProcess: ProcessStamp?
    let ownedDocumentRegistration: OwnedDocumentReceiverRegistration?
    let ownedUntitledLaunchScope: OwnedDocumentUntitledLaunchScope?
    private var activeOwnedFirstSaveScope: OwnedFirstSaveScope?
    private var ownedObserverRegistrations: [OwnedDocumentObserverRegistrationRead] = []
    var previousWindows: [AXWindowContext]?
    var previousFrontmost: UInt32?
    var previousTree: [TreeContext]?
    var previousContent: [ContentContext]?
    var previousLayer: String?
    var previousRootProof: AXRootWindowProof?
    var previousSelectedRoot: MenuRetainedToken?
    private var captureRootBaseline: MenuRetainedToken?
    private var captureRootReplacementLatched = false
    private var scopedWindowCreatedRetryRequested = false
    private var scopedWindowCreatedRevalidationInProgress = false
    // Kept only across the single fresh reread after a scoped WindowCreated
    // race. This is a private CF-root comparison token, not a restored AX
    // registry, observer generation, or execution authority.
    private var scopedWindowCreatedExpectedBaseline: ScopedWindowCreatedRetryBaseline?
    private lazy var backgroundWindowReader: BackgroundWindowContextReader? = {
        guard let target = request.background_target, let process = boundProcess,
              let watchScope = request.watchScope else { return nil }
        let actual = NativeBackgroundProcessIdentity(pid: app.pid, start_seconds: process.seconds,
                                                      start_micros: process.micros)
        guard target.process == nil || target.process == actual else { return nil }
        return BackgroundWindowContextReader(app: app, sourceSessionID: watchScope.watchID,
            sessionEpoch: watchScope.sessionEpoch, targetWindowID: target.window_id,
            expectedProcess: process, nodeLimit: request.nodeLimit, depthLimit: request.depthLimit)
    }()
    private var pendingWindowCreatedDiagnostics: [PendingWindowCreatedDiagnostic] = []
    var readDeadline: UInt64 = 0
    private var objectRegistrations: [AXObjectNotificationRegistration] = []
    private var traversalActive = false
    private var localNotificationDuringRead = false
    private var globalNotificationDuringRead = false
    private var rowPopupExpectedNotificationsDuringRead: UInt64 = 0
    private var rowPopupSafeTransitionDuringRead = false
    private var readInProgress = false
    var registrationFailed = false
    var continuityVerified = false
    private var hasWrittenRequiredRegistrationFailureDiagnostic = false
    private var privateAXDiagnosticCount = 0
    let messagingTimeoutInstalled: Bool

    var observerRootAvailable: Bool {
        observer != nil && applicationObserved && !registrationFailed
    }

    init(app: AppIdentity, request: NativeRequest, expectedProcess: ProcessStamp?,
         ownedDocumentRegistration: OwnedDocumentReceiverRegistration?,
         ownedUntitledLaunchScope: OwnedDocumentUntitledLaunchScope?) {
        self.app = app; self.request = request
        boundProcess = expectedProcess
        self.ownedDocumentRegistration = ownedDocumentRegistration
        self.ownedUntitledLaunchScope = ownedUntitledLaunchScope
        self.activeOwnedFirstSaveScope = request.owned_first_save_scope
        rowPopupRegistry = request.row_popup_scope == nil ? nil
            : request.watch_id.map { RowPopupAnchorRegistry(sessionID: $0) }
        modalRegistry = request.modal_scope == nil ? nil
            : request.watchScope.map { ModalScopeRegistry(sessionID: $0.watchID, sessionEpoch: $0.sessionEpoch) }
        registry = AXIdentityRegistry(capacity: request.nodeLimit)
        application = AXUIElementCreateApplication(pid_t(app.pid))
        let globalTimeout = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.04)
        let applicationTimeout = AXUIElementSetMessagingTimeout(application, 0.04)
        messagingTimeoutInstalled = globalTimeout == .success && applicationTimeout == .success
    }

    func notified(_ name: CFString, element: AXUIElement) {
        let notification = name as String
        if request.background_target != nil
            && (notification == kAXApplicationActivatedNotification
                || notification == kAXApplicationDeactivatedNotification) {
            // These report OS focus transitions, not a mutation to the fixed
            // target tree. Global focus is sampled independently at publish.
            return
        }
        observerRevision += 1
        menuRegistry.notified(element: element, name: notification)
        rowPopupRegistry?.notified(element: element, name: notification)
        modalRegistry?.notified(element: element, name: notification, application: application)
        if request.modal_scope != nil, CFEqual(application, element),
           [kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification,
            kAXLayoutChangedNotification, kAXMenuOpenedNotification,
            kAXMenuClosedNotification, kAXSheetCreatedNotification].contains(notification) {
            if readInProgress { localNotificationDuringRead = true }
            return
        }
        if request.row_popup_scope != nil, CFEqual(application, element),
           [kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification,
            kAXLayoutChangedNotification, kAXMenuOpenedNotification,
            kAXMenuClosedNotification].contains(notification) {
            // These app-root notifications can accompany opening/closing the
            // one fixed LIST-04 popup. They carry no authority; the following
            // read must still rebind the exact table, popup, menu and window.
            if readInProgress {
                rowPopupExpectedNotificationsDuringRead += 1
                rowPopupSafeTransitionDuringRead = true
                localNotificationDuringRead = true
            }
            return
        }
        if notification == kAXWindowCreatedNotification {
            // A table-scoped read may observe ScreenCaptureKit's auxiliary
            // window while this exact main AX root is already pinned by a
            // same-read visible-privacy certificate. Keep the event pending
            // for one fresh scoped reread; that reread must re-prove the same
            // main CF root and fully audit every current auxiliary window.
            let selectedRootBaseline = scopedWindowCreatedExpectedBaseline
                ?? scopedWindowCreatedRetryBaseline(
                    hasScopedTableRequest: request.table_scope != nil && request.row_popup_scope == nil,
                    selectedRoot: previousSelectedRoot, rootProof: previousRootProof)
            let callbackIsAuxiliaryCandidate = isScopedWindowCreatedAuxiliaryCandidate(
                hasScopedTableRequest: request.table_scope != nil,
                isRowPopupRequest: request.row_popup_scope != nil,
                selectedRoot: selectedRootBaseline?.selectedRoot,
                callbackElement: element)
            if privateAXDiagnosticCount < 8, pendingWindowCreatedDiagnostics.count < 8 {
                privateAXDiagnosticCount += 1
                pendingWindowCreatedDiagnostics.append(PendingWindowCreatedDiagnostic(
                    callbackElement: MenuRetainedToken(element),
                    previousSelectedRoot: selectedRootBaseline?.selectedRoot,
                    registryGeneration: registry.generation,
                    observerRevision: observerRevision))
            }
            if callbackIsAuxiliaryCandidate, selectedRootBaseline != nil {
                scopedWindowCreatedRetryRequested = true
                if traversalActive { localNotificationDuringRead = true }
                return
            }
            markGlobalUncertainty("application window inventory notification")
            return
        }

        guard !CFEqual(application, element),
              let typed = typedAXNotification(notification),
              registry.hasUniqueIdentityMatch(element) else {
            recordInvalidatingNotification(notification, element: element)
            markGlobalUncertainty("unmapped or global AX notification")
            return
        }

        if typed == .valueChanged || typed == .titleChanged { contentDirty = true }
        if [.uiElementDestroyed, .moved, .resized].contains(typed) {
            registry.invalidateObjects([element])
        }
        if traversalActive { localNotificationDuringRead = true }
        if privateAXDiagnosticCount < 8 {
            privateAXDiagnosticCount += 1
            writeAXInvalidatingNotificationDiagnostic(AXInvalidatingNotificationDiagnostic(
                notification_kind: axInvalidatingNotificationKind(notification),
                registry_generation: registry.generation,
                observer_revision: observerRevision,
                matches_retained_registry: true,
                matches_application: false,
                retained_role_category: registry.diagnosticRoleCategory(for: element),
                retained_window_matches_selected_root: registry.diagnosticSelectedRootWindowMatch(
                    for: element, selectedRootWindowID: previousRootProof?.windowID),
                retained_owner_root_matches_selected_cf: registry.diagnosticOwnerRootMatch(
                    for: element, selectedRoot: previousSelectedRoot?.element)))
        }
    }

    private func markGlobalUncertainty(_ reason: String) {
        dirty = true
        observerReason = reason
        if traversalActive { globalNotificationDuringRead = true }
    }

    private func recordInvalidatingNotification(_ notification: String, element: AXUIElement) {
        guard privateAXDiagnosticCount < 8 else { return }
        privateAXDiagnosticCount += 1
        writeAXInvalidatingNotificationDiagnostic(AXInvalidatingNotificationDiagnostic(
            notification_kind: axInvalidatingNotificationKind(notification),
            registry_generation: registry.generation,
            observer_revision: observerRevision,
            matches_retained_registry: registry.contains(element),
            matches_application: CFEqual(application, element),
            retained_role_category: registry.diagnosticRoleCategory(for: element),
            retained_window_matches_selected_root: registry.diagnosticSelectedRootWindowMatch(
                for: element, selectedRootWindowID: previousRootProof?.windowID),
            retained_owner_root_matches_selected_cf: registry.diagnosticOwnerRootMatch(
                for: element, selectedRoot: previousSelectedRoot?.element)))
    }

    func disposeObserver() {
        if let observer {
            CFRunLoopRemoveSource(runLoop, AXObserverGetRunLoopSource(observer), .defaultMode)
        }
        // Releasing the observer tears down its registrations as one bounded
        // lifecycle operation; do not make hundreds of synchronous remove RPCs.
        observer = nil
        applicationObserved = false
        ownedObserverRegistrations.removeAll(keepingCapacity: false)
        objectRegistrations.removeAll(keepingCapacity: false)
    }

    func invalidate() {
        registry.invalidate()
        rowPopupRegistry?.invalidate()
        modalRegistry?.invalidate()
        treeRevision += 1
        previousTree = nil; previousContent = nil; previousLayer = nil
        previousRootProof = nil; previousSelectedRoot = nil
        disposeObserver()
        dirty = false; contentDirty = false
    }

    func register(_ element: AXUIElement, _ name: String, required: Bool,
                  context: AXElementContext? = nil, instanceRef: String? = nil,
                  objectScoped: Bool = false) -> Bool {
        let scoped = objectScoped || context != nil || instanceRef != nil
        let typedNotification = typedAXNotification(name)
        if scoped, let typedNotification,
           let existing = objectRegistrations.first(where: {
               $0.notification == typedNotification && CFEqual($0.element, element)
           }) {
            return existing.succeeded
        }
        guard let observer, uptimeNs() < readDeadline else {
            if required && !scoped {
                registrationFailed = true
                observerReason = "AX observer registration budget exceeded"
            }
            return false
        }
        guard configureBackgroundAXQuery(element) else { return false }
        let result = AXObserverAddNotification(observer, element, name as CFString,
            Unmanaged.passUnretained(self).toOpaque())
        let timely = request.background_target == nil || uptimeNs() < readDeadline
        let ok = timely && (result == .success || result == .notificationAlreadyRegistered)
        if scoped, let typedNotification, objectRegistrations.count < request.nodeLimit * 8 {
            objectRegistrations.append(AXObjectNotificationRegistration(element: element,
                notification: typedNotification, succeeded: ok,
                errorCode: ok ? nil : Int32(result.rawValue)))
        }
        if let notification = OwnedDocumentObserverNotification(axName: name as String) {
            let read = OwnedDocumentObserverRegistrationRead(element: MenuRetainedToken(element),
                notification: notification, attempted: true, errorCode: Int32(result.rawValue),
                returnedLate: uptimeNs() >= readDeadline)
            if let existing = ownedObserverRegistrations.firstIndex(where: {
                $0.notification == notification && $0.element.matches(element)
            }) {
                ownedObserverRegistrations[existing] = read
            } else {
                ownedObserverRegistrations.append(read)
            }
        }
        if !ok, required {
            if !scoped {
                registrationFailed = true
                observerReason = "AX notification coverage unavailable: \(name) (\(result.rawValue))"
            }
            if !hasWrittenRequiredRegistrationFailureDiagnostic {
                hasWrittenRequiredRegistrationFailureDiagnostic = true
                let diagnostic = AXObserverRegistrationFailureDiagnostic(
                    notification: boundedAXDiagnosticString(name) ?? "unknown",
                    error_code: Int32(result.rawValue),
                    role: boundedAXDiagnosticString(context?.role) ?? "AXApplication",
                    subrole: boundedAXDiagnosticString(context?.subrole),
                    frame: context?.frame.valid == true ? context?.frame : nil,
                    window_id: boundedAXDiagnosticString(context?.window),
                    instance_ref: boundedAXDiagnosticString(instanceRef),
                    identity_generation: registry.generation)
                writeAXObserverRegistrationFailure(diagnostic)
            }
        }
        return ok
    }

    private func configureBackgroundAXQuery(_ element: AXUIElement) -> Bool {
        guard request.background_target != nil else { return true }
        let now = uptimeNs()
        guard now < readDeadline,
              let timeout = backgroundAXMessagingTimeoutSeconds(remainingNanoseconds: readDeadline - now),
              AXUIElementSetMessagingTimeout(element, timeout) == .success,
              uptimeNs() < readDeadline else { return false }
        return true
    }

    func ensureObserver() {
        guard observer == nil else { return }
        guard messagingTimeoutInstalled, uptimeNs() < readDeadline else {
            observerReason = "AX observer messaging timeout unavailable"
            registrationFailed = true
            return
        }
        var created: AXObserver?
        let result = AXObserverCreate(pid_t(app.pid), sessionAXCallback, &created)
        guard result == .success, let created else {
            observerReason = "AX observer unavailable (\(result.rawValue))"
            registrationFailed = true
            return
        }
        observer = created
        observerWatchGeneration &+= 1
        CFRunLoopAddSource(runLoop, AXObserverGetRunLoopSource(created), .defaultMode)
        let required = [kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification,
                        kAXWindowCreatedNotification, kAXApplicationActivatedNotification,
                        kAXApplicationDeactivatedNotification]
        applicationObserved = true
        for name in required {
            if !register(application, name, required: true) { applicationObserved = false }
        }
        for name in [kAXLayoutChangedNotification, kAXValueChangedNotification,
                     kAXTitleChangedNotification, kAXSheetCreatedNotification,
                     kAXMenuOpenedNotification, kAXMenuClosedNotification] {
            _ = register(application, name, required: false)
        }
    }

    private func elementBelongsToTarget(_ element: AXUIElement) -> Bool {
        guard uptimeNs() < readDeadline, configureBackgroundAXQuery(element) else { return false }
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success && pid > 0
            && UInt32(pid) == app.pid && uptimeNs() < readDeadline
    }

    private func elementLifetimeCovered(_ element: AXUIElement, role: String?,
                                        context: AXElementContext? = nil) -> Bool {
        guard observerRootAvailable, elementBelongsToTarget(element) else { return false }
        let destroyed = register(element, kAXUIElementDestroyedNotification, required: true,
            context: context, objectScoped: true)
        guard destroyed else { return false }
        guard let role else { return false }
        guard role == kAXWindowRole || role == kAXSheetRole else { return true }
        let moved = register(element, kAXWindowMovedNotification, required: true,
            context: context, objectScoped: true)
        let resized = register(element, kAXWindowResizedNotification, required: true,
            context: context, objectScoped: true)
        return moved && resized
    }

    func identityAssignment(_ element: AXUIElement, role: String, subrole: String?, frame: Rect,
                            window: String, ownerWindowRoot: MenuRetainedToken) -> AXIdentityAssignment? {
        guard uptimeNs() < readDeadline else {
            observerReason = "AX identity registration exceeded read budget"
            return nil
        }
        let context = AXElementContext(role: role, subrole: subrole, frame: frame, window: window)
        let lifetimeCovered = elementLifetimeCovered(element, role: role, context: context)
        switch registry.assign(element, context: context, ownerRoot: ownerWindowRoot.element,
                               continuityCovered: lifetimeCovered) {
        case .existing(let id, let continuity), .inserted(let id, let continuity):
            return AXIdentityAssignment(instance_ref: id, identity_continuity: continuity)
        case .changed:
            markGlobalUncertainty("AX proxy changed context within one traversal")
            return nil
        case .full:
            observerReason = "AX per-read identity token capacity exceeded"
            return nil
        }
    }

    func identity(_ element: AXUIElement, role: String, subrole: String?, frame: Rect,
                  window: String, ownerWindowRoot: MenuRetainedToken) -> String? {
        identityAssignment(element, role: role, subrole: subrole, frame: frame,
            window: window, ownerWindowRoot: ownerWindowRoot)?.instance_ref
    }

    private func observerCoverageFailures(for reader: AXReader,
                                          objects: [UiObject]) -> [ObserverRegistrationFailure] {
        var failures: [ObserverRegistrationFailure] = []
        var seen = Set<String>()
        for registration in objectRegistrations {
            guard let errorCode = registration.errorCode, errorCode != 0,
                  let observed = reader.observedElements.first(where: {
                      CFEqual($0.element, registration.element)
                  }),
                  let object = objects.first(where: { $0.instance_ref == observed.id }),
                  object.identity_continuity == .readScoped else { continue }
            let key = "\(object.instance_ref)\u{0}\(registration.notification.rawValue)"
            guard seen.insert(key).inserted else { continue }
            failures.append(ObserverRegistrationFailure(instance_ref: object.instance_ref,
                notification: registration.notification, error_code: errorCode))
        }
        return failures
    }

    func pumpNotifications() {
        let result = CFRunLoopRunInMode(.defaultMode, 0.02, true)
        if result == .finished { Thread.sleep(forTimeInterval: 0.02) }
    }

    private func takePendingWindowCreatedDiagnostics(through observerRevision: UInt64)
        -> [PendingWindowCreatedDiagnostic]
    {
        let count = pendingWindowCreatedDiagnostics.prefix {
            $0.observerRevision <= observerRevision
        }.count
        guard count > 0 else { return [] }
        let pending = Array(pendingWindowCreatedDiagnostics.prefix(count))
        pendingWindowCreatedDiagnostics.removeFirst(count)
        return pending
    }

    private func recordWindowCreatedDiagnostics(
        _ events: [PendingWindowCreatedDiagnostic],
        reader: AXReader,
        rawTraversalComplete: Bool,
        observerHealthyAtTraversalStart: Bool,
        observerRevisionBefore: UInt64,
        observerRevisionStable: Bool,
        observerAvailableAfterTraversal: Bool,
        observerContinuityVerifiedAfterTraversal: Bool,
        currentVerifiedSelectedRoot: MenuRetainedToken?
    ) {
        for event in events {
            let rootMatchCount = axWindowCreatedRootMatchCount(
                callbackElement: event.callbackElement.element,
                actualWindowRoots: reader.actualAXWindowRoots)
            let diagnostic = AXWindowCreatedTraversalDiagnostic(
                event_registry_generation: event.registryGeneration,
                event_observer_revision: event.observerRevision,
                traversal_registry_generation: registry.generation,
                traversal_observer_revision_before: observerRevisionBefore,
                traversal_observer_revision_after: observerRevision,
                actual_ax_window_root_match_count: rootMatchCount,
                callback_root_matches_current_selected_cf: axWindowCreatedMatchesVerifiedSelectedRoot(
                    matchCount: rootMatchCount,
                    callbackElement: event.callbackElement.element,
                    selectedRoot: currentVerifiedSelectedRoot?.element),
                previous_selected_root_matches_current_verified_cf: axSelectedRootsMatch(
                    previous: event.previousSelectedRoot?.element,
                    currentVerified: currentVerifiedSelectedRoot?.element),
                raw_traversal_complete: rawTraversalComplete,
                observer_healthy_at_traversal_start: observerHealthyAtTraversalStart,
                observer_revision_stable: observerRevisionStable,
                observer_available_after_traversal: observerAvailableAfterTraversal,
                observer_continuity_verified_after_traversal: observerContinuityVerifiedAfterTraversal)
            writeAXWindowCreatedTraversalDiagnostic(diagnostic)
        }
    }

    private func readOwnedUntitledDocumentScopeOnly(
        scope: OwnedUntitledDocumentReadScope,
        launchScope: OwnedDocumentUntitledLaunchScope,
        frontmostPID: UInt32?,
        firstSaveScope: OwnedFirstSaveScope?,
        firstSaveStage: OwnedFirstSaveStage?,
        firstSaveSourceSessionID: String?,
        firstSaveAdmissionWindowID: String?,
        firstSaveAdmissionIdentityBoundary: SourceIdentityBoundary?,
        wallStarted: UInt64,
        start: UInt64
    ) -> AXSessionRead {
        func finish(evidence: OwnedUntitledDocumentReceiverEvidence?, observerAvailable: Bool,
                    observerReason: String?, firstSaveProof: OwnedFirstSaveSourceProof? = nil) -> AXSessionRead {
            continuityVerified = false
            let clock = boundedNativeClockPair().flatMap {
                $0.uptimeNs >= start && $0.unixMs >= wallStarted ? $0 : nil
            }
            let finishedMS = clock?.unixMs ?? wallStarted
            var finalEvidence = evidence
            if let evidence {
                let actualBoundary = registry.ownedScopeIdentityBoundary(complete: evidence.scope_complete)
                let expectedProvenance = scope.provenance(identityBoundary: actualBoundary,
                    readStartedMS: wallStarted, readFinishedMS: finishedMS)
                if actualBoundary != evidence.provenance.identityBoundary
                    || expectedProvenance != evidence.provenance
                    || finishedMS >= evidence.provenance.validUntilMS
                    || (try? launchScope.verifyCurrentIdentityAndAbsence()) == nil {
                    registry.invalidateCurrentReadObjects()
                    finalEvidence = nil
                }
            }
            if clock == nil {
                finalEvidence = nil
            }
            var structure = Structure(app: app)
            structure.complete = false
            let firstSaveMode = firstSaveScope != nil
            structure.incomplete_reason = firstSaveMode
                ? ownedFirstSaveNoGenericStructureReason
                : "generic AX Structure was not observed in untitled-document mode"
            structure.owned_document_evidence = nil
            structure.owned_untitled_document_evidence = firstSaveMode ? nil : finalEvidence
            structure.owned_first_save_source_proof = finalEvidence == nil ? nil : firstSaveProof
            let finishedNs = clock?.uptimeNs ?? start
            return AXSessionRead(read: StructureRead(structure: structure, started: start,
                finished: finishedNs, secureFrames: [], privacyRejection: .readUnavailable),
                tree_revision: treeRevision, observer_revision: observerRevision,
                observer_available: observerAvailable, observer_reason: observerReason,
                started_unix_ms: wallStarted, finished_unix_ms: finishedMS,
                identity_boundary: nil, owned_document_identity_boundary: nil,
                owned_document_evidence: nil,
                owned_untitled_document_evidence: firstSaveMode ? nil : finalEvidence,
                clock_pair_valid: clock != nil)
        }

        func fail(_ reason: String, resetGlobal: Bool = false) -> AXSessionRead {
            let globalReset = resetGlobal || dirty || registrationFailed || !observerRootAvailable
            if globalReset { invalidate() }
            else { registry.invalidateCurrentReadObjects() }
            return finish(evidence: nil, observerAvailable: !globalReset && observerRootAvailable,
                          observerReason: reason)
        }

        let (twoSecondBound, twoSecondBoundOverflow) = scope.observedMS.addingReportingOverflow(2_000)
        let firstSaveRouteIsValid: Bool
        if let firstSaveScope {
            if let activeOwnedFirstSaveScope {
                firstSaveRouteIsValid = activeOwnedFirstSaveScope == firstSaveScope
                    && firstSaveStage != nil
                    && validOpaqueNativeID(firstSaveSourceSessionID ?? "")
                    && firstSaveAdmissionWindowID == nil
                    && firstSaveAdmissionIdentityBoundary == nil
            } else {
                let currentBoundary = registry.ownedScopeIdentityBoundary(complete: true)
                firstSaveRouteIsValid = request.owned_first_save_scope == nil
                    && firstSaveStage == .editReceiver
                    && firstSaveSourceSessionID.map(validOpaqueNativeID) == true
                    && firstSaveAdmissionWindowID == firstSaveScope.owner_window_id
                    && firstSaveAdmissionIdentityBoundary != nil
                    && currentBoundary == firstSaveAdmissionIdentityBoundary
                    && firstSaveScope.valid
                    && firstSaveScope.owner_process.matches(OwnedDocumentProcessIdentity(
                        pid: launchScope.pid, startSeconds: launchScope.process.seconds,
                        startMicros: launchScope.process.micros))
                    && firstSaveScope.task_id == launchScope.taskID
                    && firstSaveScope.untitled_registration_id == launchScope.registrationID
                    && firstSaveScope.session_epoch == request.session_epoch
            }
        } else {
            firstSaveRouteIsValid = firstSaveStage == nil && firstSaveSourceSessionID == nil
                && firstSaveAdmissionWindowID == nil && firstSaveAdmissionIdentityBoundary == nil
                && (request.owned_first_save_scope != nil || activeOwnedFirstSaveScope == nil)
        }
        guard request.command == "observe" || request.command == "watch",
              request.bundle_id == launchScope.bundleID, request.pid == launchScope.pid,
              app.bundle_id == launchScope.bundleID, app.pid == launchScope.pid,
              launchScope.targetFileAbsent, ownedDocumentRegistration == nil,
              request.text_policy == nil, request.table_scope == nil,
              request.row_popup_scope == nil, request.row_revisit_scope == nil,
              request.modal_scope == nil, request.modal_parent_window_id == nil,
              request.background_target == nil, frontmostPID == app.pid,
              firstSaveRouteIsValid,
              boundProcess == launchScope.process,
              scope.sourceSequence > 0, scope.observedMS > 0,
              scope.observedMS <= wallStarted,
              scope.validUntilMS > scope.observedMS,
              !twoSecondBoundOverflow, scope.validUntilMS <= twoSecondBound,
              scope.clockDomain == "native_unix_ms",
              ownedUntitledValidReference(scope.snapshotID) else {
            return fail("private untitled Source request or launch scope mismatch", resetGlobal: true)
        }

        if let firstSaveScope, activeOwnedFirstSaveScope == nil {
            activeOwnedFirstSaveScope = firstSaveScope
        }

        do { try launchScope.verifyCurrentIdentityAndAbsence() }
        catch { return fail("private untitled process or destination changed before AX read", resetGlobal: true) }
        guard ProcessStamp.read(pid: app.pid) == launchScope.process else {
            return fail("private untitled TextEdit process identity changed", resetGlobal: true)
        }

        let previousReadInProgress = readInProgress
        let previousTraversalActive = traversalActive
        let previousLocalNotification = localNotificationDuringRead
        let previousGlobalNotification = globalNotificationDuringRead
        readInProgress = true
        traversalActive = true
        localNotificationDuringRead = false
        globalNotificationDuringRead = false
        defer {
            readInProgress = previousReadInProgress
            traversalActive = previousTraversalActive
            localNotificationDuringRead = previousLocalNotification
            globalNotificationDuringRead = previousGlobalNotification
        }

        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        if dirty { invalidate() }
        observerReason = nil
        registrationFailed = false
        registry.beginRead()
        ensureObserver()
        let generationBefore = registry.generation
        let revisionBefore = observerRevision
        let watchGenerationBefore = observerWatchGeneration
        let observerAvailableBefore = observerRootAvailable
        guard observerAvailableBefore else {
            return fail("untitled observer application coverage unavailable", resetGlobal: true)
        }

        func pid(_ token: MenuRetainedToken?) -> UInt32? {
            guard let token else { return nil }
            var value: pid_t = 0
            guard AXUIElementGetPid(unsafeDowncast(token.element, to: AXUIElement.self), &value) == .success,
                  value > 0 else { return nil }
            return UInt32(value)
        }

        func executablePath(_ pid: UInt32) -> String? {
            guard pid > 0, pid <= UInt32(Int32.max) else { return nil }
            var buffer = [CChar](repeating: 0, count: 4 * 1024)
            let count = buffer.withUnsafeMutableBufferPointer {
                proc_pidpath(pid_t(pid), $0.baseAddress, UInt32($0.count))
            }
            guard count > 0 else { return nil }
            let end = buffer.firstIndex(of: 0) ?? buffer.endIndex
            return String(bytes: buffer[..<end].map { UInt8(bitPattern: $0) }, encoding: .utf8)
        }

        func sameRead<Value: Equatable>(_ before: OwnedDocumentAXRead<Value>,
                                       _ after: OwnedDocumentAXRead<Value>) -> Bool {
            before.timely && after.timely
                && before.value == after.value
                && before.observation.status == after.observation.status
                && before.observation.code == after.observation.code
                && before.cfTypeID == after.cfTypeID
        }

        func noChildren(_ read: OwnedDocumentAXElementArrayRead) -> Bool {
            read.observation.status == .noValue
                && read.observation.code == AXError.noValue.rawValue
                && read.elements.isEmpty && !read.returnedLate
        }

        func actionTargetForReceiver(
            receiver: MenuRetainedToken,
            receiverRef: String,
            receiverFrame: Rect,
            windowID: String,
            windowRoot: MenuRetainedToken
        ) -> OwnedFirstSaveActionTargetEvidence? {
            guard let index = censusIndex(receiver),
                  censusNodes.indices.contains(index),
                  let parent = censusNodes[index].parent,
                  let parentIndex = censusIndex(parent),
                  censusNodes.indices.contains(parentIndex) else { return nil }
            let parentNode = censusNodes[parentIndex]
            guard parentNode.children.complete, !parentNode.children.truncated,
                  !parentNode.children.elements.isEmpty,
                  parentNode.children.elements.count <= 128,
                  let parentRole = parentNode.role.value,
                  let parentPID = pid(parent), parentPID == launchScope.pid else { return nil }
            let parentAX = unsafeDowncast(parent.element, to: AXUIElement.self)
            let parentFrameRead = ax.frame(parentAX)
            guard parentFrameRead.timely, let parentFrame = parentFrameRead.value,
                  let parentRef = identity(parentAX, role: parentRole, subrole: parentNode.subrole.value,
                      frame: parentFrame, window: windowID, ownerWindowRoot: windowRoot) else { return nil }

            var children: [OwnedFirstSaveTargetChild] = []
            var targetIndex: Int?
            for (childIndex, child) in parentNode.children.elements.enumerated() {
                guard let childCensusIndex = censusIndex(child),
                      censusNodes.indices.contains(childCensusIndex),
                      censusNodes[childCensusIndex].parent?.matches(parent.element) == true,
                      let role = censusNodes[childCensusIndex].role.value else { return nil }
                let childFrame: Rect
                if child.matches(receiver.element) {
                    childFrame = receiverFrame
                    targetIndex = childIndex
                } else {
                    let frameRead = ax.frame(unsafeDowncast(child.element, to: AXUIElement.self))
                    guard frameRead.timely, let frame = frameRead.value else { return nil }
                    childFrame = frame
                }
                let childRef = identity(unsafeDowncast(child.element, to: AXUIElement.self),
                    role: role, subrole: censusNodes[childCensusIndex].subrole.value, frame: childFrame,
                    window: windowID, ownerWindowRoot: windowRoot)
                guard let childRef, ownedUntitledValidReference(childRef) else { return nil }
                children.append(OwnedFirstSaveTargetChild(object_ref: childRef, role: role,
                    identifier: nil, label: nil, frame: childFrame))
            }
            guard let targetIndex, children.indices.contains(targetIndex),
                  children[targetIndex].object_ref == receiverRef,
                  children.filter({ $0.role == kAXTextAreaRole && $0.frame == receiverFrame }).count == 1,
                  targetIndex <= Int(UInt8.max), ownedUntitledValidReference(parentRef) else { return nil }
            return OwnedFirstSaveActionTargetEvidence(object_ref: receiverRef,
                parent_object_ref: parentRef, containing_window_id: windowID,
                parent_role: parentRole, role: .textReceiver, identifier: nil, label: nil,
                frame: receiverFrame, parent_children: children,
                target_child_index: UInt8(targetIndex), parent_census_complete: true,
                enabled: true, secure: false, value_settable: true, press_action: false)
        }

        func currentMenuActionTarget(labelCandidates: Set<String>,
                                     windowID: String,
                                     windowRoot: MenuRetainedToken,
                                     stage: OwnedFirstSaveStage) -> OwnedFirstSaveActionTargetEvidence? {
            guard stage == .openSavePanel else { return nil }
            let menuBarRead = ax.axElement(application, attribute: kAXMenuBarAttribute)
            guard menuBarRead.timely, let menuBarToken = menuBarRead.value else { return nil }
            let menuBar = unsafeDowncast(menuBarToken.element, to: AXUIElement.self)
            let barRole = ax.string(menuBar, attribute: kAXRoleAttribute)
            let topItems = ax.elements(menuBar, attribute: kAXChildrenAttribute, maximum: 64)
            guard barRole.timely, barRole.value == kAXMenuBarRole, topItems.complete,
                  let fileItem = topItems.elements.first(where: { token in
                      let item = unsafeDowncast(token.element, to: AXUIElement.self)
                      let role = ax.string(item, attribute: kAXRoleAttribute)
                      let title = ax.string(item, attribute: kAXTitleAttribute)
                      return role.timely && role.value == kAXMenuItemRole
                          && title.timely && title.value == "File"
                  }) else { return nil }
            let fileItemAX = unsafeDowncast(fileItem.element, to: AXUIElement.self)
            let fileMenuRead = ax.elements(fileItemAX, attribute: kAXChildrenAttribute, maximum: 4)
            guard fileMenuRead.complete, fileMenuRead.elements.count == 1,
                  let fileMenuToken = fileMenuRead.elements.first else { return nil }
            let fileMenu = unsafeDowncast(fileMenuToken.element, to: AXUIElement.self)
            let menuRole = ax.string(fileMenu, attribute: kAXRoleAttribute)
            let menuFrame = ax.frame(fileMenu)
            guard menuRole.timely, menuRole.value == kAXMenuRole,
                  menuFrame.timely, let menuFrameValue = menuFrame.value else { return nil }
            let childrenRead = ax.elements(fileMenu, attribute: kAXChildrenAttribute, maximum: 64)
            guard childrenRead.complete, !childrenRead.elements.isEmpty,
                  childrenRead.elements.count <= 64 else { return nil }
            var childFacts: [OwnedFirstSaveTargetChild] = []
            var targetIndex: Int?
            for (index, child) in childrenRead.elements.enumerated() {
                let element = unsafeDowncast(child.element, to: AXUIElement.self)
                let role = ax.string(element, attribute: kAXRoleAttribute)
                let frame = ax.frame(element)
                let title = ax.string(element, attribute: kAXTitleAttribute)
                guard role.timely, let roleValue = role.value,
                      frame.timely, let frameValue = frame.value,
                      title.timely else { return nil }
                let isTarget = roleValue == kAXMenuItemRole
                    && title.value.map(labelCandidates.contains) == true
                let childRef = identity(element, role: roleValue, subrole: nil, frame: frameValue,
                    window: windowID, ownerWindowRoot: windowRoot)
                guard let childRef, ownedUntitledValidReference(childRef) else { return nil }
                if isTarget {
                    guard targetIndex == nil, index <= Int(UInt8.max) else { return nil }
                    targetIndex = index
                }
                childFacts.append(OwnedFirstSaveTargetChild(object_ref: childRef, role: roleValue,
                    identifier: nil, label: isTarget ? title.value : nil, frame: frameValue))
            }
            guard let targetIndex, childFacts.indices.contains(targetIndex),
                  childrenRead.elements.count == childFacts.count,
                  childFacts.filter({ $0.role == kAXMenuItemRole
                      && labelCandidates.contains($0.label ?? "") }).count == 1 else { return nil }
            let targetToken = childrenRead.elements[targetIndex]
            let targetAX = unsafeDowncast(targetToken.element, to: AXUIElement.self)
            let enabled = ax.boolean(targetAX, attribute: kAXEnabledAttribute)
            let childrenAfter = ax.elements(fileMenu, attribute: kAXChildrenAttribute, maximum: 64)
            var rawActions: CFArray?
            let actionsError = AXUIElementCopyActionNames(targetAX, &rawActions)
            guard enabled.timely, enabled.value == true, actionsError == .success,
                  let actions = rawActions as? [String], actions.count <= 32,
                  Set(actions).count == actions.count,
                  childrenAfter.complete, childrenAfter.elements.count == childrenRead.elements.count,
                  zip(childrenAfter.elements, childrenRead.elements).allSatisfy({ $0.matches($1.element) }) else { return nil }
            let parentRef = identity(fileMenu, role: kAXMenuRole, subrole: nil,
                frame: menuFrameValue, window: windowID, ownerWindowRoot: windowRoot)
            guard let parentRef else { return nil }
            return OwnedFirstSaveActionTargetEvidence(object_ref: childFacts[targetIndex].object_ref,
                parent_object_ref: parentRef, containing_window_id: windowID,
                parent_role: kAXMenuRole, role: .saveAsMenuItem,
                identifier: nil, label: childFacts[targetIndex].label,
                frame: childFacts[targetIndex].frame, parent_children: childFacts,
                target_child_index: UInt8(targetIndex), parent_census_complete: true,
                enabled: true, secure: false, value_settable: false,
                press_action: actions.contains(kAXPressAction as String))
        }

        let ax = OwnedDocumentAXReader(deadline: readDeadline, maximumArrayElements: request.nodeLimit)
        let firstSaveFormatBefore = firstSaveScope == nil ? nil : currentPlainTextFormat()

        let firstSaveValueStable: (OwnedDocumentAXRead<String>?, OwnedDocumentAXRead<String>?) -> Bool = { before, after in
            guard firstSaveStage == .openSavePanel else { return true }
            guard let before, let after else { return false }
            return sameRead(before, after)
        }

        func currentPlainTextFormat() -> OwnedFirstSaveDocumentFormatEvidence? {
            ownedFirstSaveFormatEvidenceFromAX(ax, application: application)
        }

        guard let processBefore = ProcessStamp.read(pid: app.pid),
              processBefore == launchScope.process,
              NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier == launchScope.bundleID,
              executablePath(app.pid) == launchScope.executablePath,
              let cgWindowsBefore = ownedDocumentTargetWindows(pid: app.pid),
              cgWindowsBefore.count == 1 else {
            return fail("untitled process or complete native window inventory unavailable", resetGlobal: true)
        }

        let applicationToken = MenuRetainedToken(application)
        let system = AXUIElementCreateSystemWide()
        let focusedApplicationBefore = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedApplicationBeforePID = pid(focusedApplicationBefore.value)
        let applicationPID = pid(applicationToken)
        let windowsBefore = ax.elements(application, attribute: kAXWindowsAttribute,
            maximum: request.nodeLimit)
        let focusedWindowBefore = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let systemReceiverBefore = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let applicationReceiverBefore = ax.axElement(application, attribute: kAXFocusedUIElementAttribute)
        guard windowsBefore.complete, windowsBefore.elements.count == 1,
              focusedApplicationBefore.timely,
              focusedApplicationBefore.value?.matches(applicationToken.element) == true,
              focusedApplicationBeforePID == launchScope.pid,
              applicationPID == launchScope.pid,
              focusedWindowBefore.timely,
              focusedWindowBefore.value?.matches(windowsBefore.elements[0].element) == true,
              let receiverBeforeToken = systemReceiverBefore.value,
              systemReceiverBefore.timely,
              applicationReceiverBefore.timely,
              applicationReceiverBefore.value?.matches(receiverBeforeToken.element) == true else {
            return fail("untitled application, window, or current focus is unavailable", resetGlobal: true)
        }

        let windowToken = windowsBefore.elements[0]
        let windowAX = unsafeDowncast(windowToken.element, to: AXUIElement.self)
        let windowRoleBefore = ax.string(windowAX, attribute: kAXRoleAttribute)
        let windowSubroleBefore = ax.string(windowAX, attribute: kAXSubroleAttribute)
        let windowModalBefore = ax.boolean(windowAX, attribute: kAXModalAttribute)
        let windowFrameBefore = ax.frame(windowAX)
        guard windowRoleBefore.timely, windowRoleBefore.value == kAXWindowRole,
              windowSubroleBefore.timely, windowSubroleBefore.value == kAXStandardWindowSubrole,
              windowModalBefore.timely, windowModalBefore.value == false,
              windowFrameBefore.timely, let windowFrame = windowFrameBefore.value,
              ownedUntitledBoundedFrame(windowFrame),
              let identifiedWindowBefore = matchAXWindow(windowFrame, windows: cgWindowsBefore),
              identifiedWindowBefore.id > 0,
              identifiedWindowBefore.pid == launchScope.pid else {
            return fail("untitled source requires one verified normal window")
        }
        let windowID = identifiedWindowBefore.ref
        let rootRef = identity(windowAX, role: kAXWindowRole,
            subrole: kAXStandardWindowSubrole, frame: windowFrame,
            window: windowID, ownerWindowRoot: windowToken)
        guard let rootRef, ownedUntitledValidReference(rootRef),
              registry.uniqueObjectRef(for: windowToken.element) == rootRef,
              register(windowAX, kAXLayoutChangedNotification, required: true,
                context: AXElementContext(role: kAXWindowRole, subrole: kAXStandardWindowSubrole,
                    frame: windowFrame, window: windowID), instanceRef: rootRef) else {
            return fail("untitled normal window observer identity unavailable")
        }

        let nodeLimit = max(1, min(request.nodeLimit, 512))
        let depthLimit = max(0, min(request.depthLimit, 64))
        var censusNodes: [OwnedUntitledDocumentCensusNode] = []
        var censusComplete = true
        var transientNodeFound = false
        var candidateCount = 0

        func censusIndex(_ token: MenuRetainedToken) -> Int? {
            let matching = censusNodes.indices.filter { censusNodes[$0].element.matches(token.element) }
            return matching.count == 1 ? matching[0] : nil
        }

        func visit(_ token: MenuRetainedToken, parent: MenuRetainedToken?, depth: Int) {
            guard censusComplete else { return }
            guard depth <= depthLimit, censusNodes.count < nodeLimit,
                  !censusNodes.contains(where: { $0.element.matches(token.element) }),
                  let nodePID = pid(token), nodePID == launchScope.pid else {
                censusComplete = false
                return
            }
            let element = unsafeDowncast(token.element, to: AXUIElement.self)
            let role = ax.string(element, attribute: kAXRoleAttribute)
            let subrole = ax.string(element, attribute: kAXSubroleAttribute)
            let modal = ax.boolean(element, attribute: kAXModalAttribute)
            guard role.timely, let roleValue = role.value, !roleValue.isEmpty,
                  subrole.timely, modal.timely else {
                censusComplete = false
                return
            }
            if modal.value == true
                || [kAXSheetRole, "AXDialog", "AXPopover", kAXMenuRole].contains(roleValue) {
                transientNodeFound = true
            }
            var enabled: OwnedDocumentAXRead<Bool>?
            var valueSettable: OwnedDocumentAXRead<Bool>?
            if roleValue == kAXTextAreaRole {
                let enabledRead = ax.boolean(element, attribute: kAXEnabledAttribute)
                let settableRead = ax.valueIsSettable(element)
                guard enabledRead.timely, settableRead.timely,
                      let candidate = ownedUntitledReceiverCandidate(role: role,
                        subrole: subrole, enabled: enabledRead, valueSettable: settableRead) else {
                    censusComplete = false
                    return
                }
                enabled = enabledRead
                valueSettable = settableRead
                if candidate { candidateCount += 1 }
            }
            let remaining = nodeLimit - censusNodes.count
            let children = ax.elements(element, attribute: kAXChildrenAttribute,
                maximum: max(1, remaining))
            let childTokens: [MenuRetainedToken]
            if children.complete {
                childTokens = children.elements
            } else if noChildren(children) {
                childTokens = []
            } else {
                censusComplete = false
                return
            }
            censusNodes.append(OwnedUntitledDocumentCensusNode(element: token, parent: parent,
                role: role, subrole: subrole, modal: modal, pid: nodePID,
                children: children, enabled: enabled, valueSettable: valueSettable))
            if depth >= depthLimit, !childTokens.isEmpty {
                censusComplete = false
                return
            }
            for child in childTokens { visit(child, parent: token, depth: depth + 1) }
        }
        visit(windowToken, parent: nil, depth: 0)
        guard censusComplete, !transientNodeFound,
              censusNodes.first?.element.matches(windowToken.element) == true,
              censusNodes.first?.children.complete == true,
              candidateCount == 1,
              let receiverIndex = censusIndex(receiverBeforeToken),
              censusNodes.indices.contains(receiverIndex) else {
            return fail("untitled complete window census or unique receiver unavailable")
        }
        let receiverNode = censusNodes[receiverIndex]
        guard let enabledBefore = receiverNode.enabled,
              let settableBefore = receiverNode.valueSettable,
              ownedUntitledReceiverCandidate(role: receiverNode.role,
                subrole: receiverNode.subrole, enabled: enabledBefore,
                valueSettable: settableBefore) == true,
              receiverNode.pid == launchScope.pid else {
            return fail("untitled complete window census or unique receiver unavailable")
        }
        let receiverAX = unsafeDowncast(receiverBeforeToken.element, to: AXUIElement.self)
        let firstSaveValueBefore = firstSaveStage == .openSavePanel
            ? ax.boundedValue(receiverAX) : nil
        let receiverRoleBefore = receiverNode.role
        let receiverSubroleBefore = receiverNode.subrole
        let receiverFocusedBefore = ax.boolean(receiverAX, attribute: kAXFocusedAttribute)
        let receiverFrameBefore = ax.frame(receiverAX)
        let markedRangeReadBefore = ax.markedRange(receiverAX)
        let markedRangeBefore = OwnedDocumentMarkedRangeRead(receiver: receiverBeforeToken,
            observedMS: unixMilliseconds(), read: markedRangeReadBefore)
        let axDocumentReadBefore = ax.documentAttributeAbsenceOnly(windowAX)
        let axDocumentBefore = ownedUntitledAXDocumentRead(axDocumentReadBefore,
            observedMS: unixMilliseconds())
        guard receiverFocusedBefore.timely, receiverFocusedBefore.value == true,
              receiverFrameBefore.timely, let receiverFrame = receiverFrameBefore.value,
              ownedUntitledBoundedFrame(receiverFrame),
              windowFrame.cgRect.contains(receiverFrame.cgRect),
              let axDocumentBefore else {
            return fail("untitled focused receiver, frame, or explicit AXDocument absence unavailable")
        }

        var ancestorNodes: [MenuRetainedToken] = []
        var ancestorEvidence: [OwnedDocumentReceiverAncestryNode] = []
        var seenAncestorTokens: [MenuRetainedToken] = [receiverBeforeToken]
        var seenAncestorRefs = Set<String>()
        var expectedChild = receiverBeforeToken
        var ancestryComplete = false
        for _ in 0..<8 {
            guard let childIndex = censusIndex(expectedChild),
                  let childParent = censusNodes[childIndex].parent else { break }
            let childAX = unsafeDowncast(expectedChild.element, to: AXUIElement.self)
            let parentAX = unsafeDowncast(childParent.element, to: AXUIElement.self)
            let parentAttribute = ax.axElement(childAX, attribute: kAXParentAttribute)
            let parentChildren = ax.elements(parentAX, attribute: kAXChildrenAttribute,
                maximum: nodeLimit)
            let parentPID = pid(childParent)
            let parentRole = ax.string(parentAX, attribute: kAXRoleAttribute)
            guard parentAttribute.timely,
                  parentAttribute.value?.matches(childParent.element) == true,
                  parentChildren.complete,
                  parentChildren.membershipCount(of: expectedChild.element) == 1,
                  let parentIndex = censusIndex(childParent),
                  censusNodes.indices.contains(parentIndex) else {
                return fail("untitled receiver ancestry or parent-child membership changed")
            }
            let parentNode = censusNodes[parentIndex]
            guard parentNode.children.complete,
                  parentNode.children.elements.count == parentChildren.elements.count,
                  zip(parentNode.children.elements, parentChildren.elements).allSatisfy({ $0.matches($1.element) }),
                  parentPID == launchScope.pid,
                  parentRole.timely, parentRole.value == parentNode.role.value,
                  let parentRoleValue = parentRole.value else {
                return fail("untitled receiver ancestry or parent-child membership changed")
            }
            let parentFrameRead = childParent.matches(windowToken.element)
                ? windowFrameBefore : ax.frame(parentAX)
            guard parentFrameRead.timely, let parentFrame = parentFrameRead.value else {
                return fail("untitled receiver ancestry frame unavailable")
            }
            let parentRef = identity(parentAX, role: parentRoleValue,
                subrole: parentNode.subrole.value, frame: parentFrame,
                window: windowID, ownerWindowRoot: windowToken)
            guard let parentRef, ownedUntitledValidReference(parentRef),
                  parentRoleValue.utf8.count <= 128,
                  !isSensitiveField(role: parentRoleValue, subrole: parentNode.subrole.value,
                    registeredEditor: true),
                  seenAncestorRefs.insert(parentRef).inserted,
                  !seenAncestorTokens.contains(where: { $0.matches(childParent.element) }) else {
                return fail("untitled receiver ancestry identity is ambiguous")
            }
            ancestorNodes.append(childParent)
            ancestorEvidence.append(OwnedDocumentReceiverAncestryNode(object_ref: parentRef,
                role: parentRoleValue))
            seenAncestorTokens.append(childParent)
            if childParent.matches(windowToken.element) {
                ancestryComplete = parentRoleValue == kAXWindowRole && parentRef == rootRef
                break
            }
            if parentRoleValue == kAXWindowRole { break }
            expectedChild = childParent
        }
        guard ancestryComplete, !ancestorNodes.isEmpty,
              ancestorNodes.count <= 8,
              ancestorEvidence.last?.object_ref == rootRef,
              ancestorEvidence.last?.role == kAXWindowRole else {
            return fail("untitled receiver ancestry does not terminate at its AXWindow")
        }

        let receiverSubroleValue: String? = receiverSubroleBefore.observation.status == .value
            ? receiverSubroleBefore.value : nil
        let receiverRef = identity(receiverAX, role: kAXTextAreaRole,
            subrole: receiverSubroleValue, frame: receiverFrame,
            window: windowID, ownerWindowRoot: windowToken)
        guard let receiverRef, ownedUntitledValidReference(receiverRef),
              ownedUntitledValidReference(windowID),
              receiverRef != rootRef,
              registry.uniqueObjectRef(for: receiverBeforeToken.element) == receiverRef else {
            return fail("untitled actual receiver identity unavailable")
        }

        let roleAfter = ax.string(receiverAX, attribute: kAXRoleAttribute)
        let subroleAfter = ax.string(receiverAX, attribute: kAXSubroleAttribute)
        let enabledAfter = ax.boolean(receiverAX, attribute: kAXEnabledAttribute)
        let focusedAfter = ax.boolean(receiverAX, attribute: kAXFocusedAttribute)
        let valueSettableAfter = ax.valueIsSettable(receiverAX)
        let receiverFrameAfter = ax.frame(receiverAX)
        let firstSaveValueAfter = firstSaveStage == .openSavePanel
            ? ax.boundedValue(receiverAX) : nil
        let firstSaveValueAfterMS = firstSaveStage == .openSavePanel ? unixMilliseconds() : nil
        let markedRangeReadAfter = ax.markedRange(receiverAX)
        let markedRangeAfter = OwnedDocumentMarkedRangeRead(receiver: receiverBeforeToken,
            observedMS: unixMilliseconds(), read: markedRangeReadAfter)
        let axDocumentReadAfter = ax.documentAttributeAbsenceOnly(windowAX)
        let axDocumentAfter = ownedUntitledAXDocumentRead(axDocumentReadAfter,
            observedMS: unixMilliseconds())
        let windowRoleAfter = ax.string(windowAX, attribute: kAXRoleAttribute)
        let windowSubroleAfter = ax.string(windowAX, attribute: kAXSubroleAttribute)
        let windowModalAfter = ax.boolean(windowAX, attribute: kAXModalAttribute)
        let windowFrameAfter = ax.frame(windowAX)
        let focusedApplicationAfter = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedWindowAfter = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let systemReceiverAfter = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let applicationReceiverAfter = ax.axElement(application, attribute: kAXFocusedUIElementAttribute)
        let windowsAfter = ax.elements(application, attribute: kAXWindowsAttribute,
            maximum: request.nodeLimit)
        let cgWindowsAfter = ownedDocumentTargetWindows(pid: app.pid)
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        let processAfter = ProcessStamp.read(pid: app.pid)
        let observedBundleAfter = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
        let observedExecutableAfter = executablePath(app.pid)
        let revisionAfter = observerRevision
        let generationAfter = registry.generation
        let watchGenerationAfter = observerWatchGeneration
        let observerAvailableAfter = observerRootAvailable

        do { try launchScope.verifyCurrentIdentityAndAbsence() }
        catch { return fail("private untitled process or destination changed during AX read", resetGlobal: true) }
        let identifiedWindowAfter: NativeWindow? = {
            guard let cgWindowsAfter, let frame = windowFrameAfter.value else { return nil }
            return matchAXWindow(frame, windows: cgWindowsAfter)
        }()
        guard processBefore == launchScope.process, processAfter == launchScope.process,
              observedBundleAfter == launchScope.bundleID,
              observedExecutableAfter == launchScope.executablePath,
              focusedApplicationAfter.timely,
              focusedApplicationAfter.value?.matches(applicationToken.element) == true,
              focusedWindowAfter.timely,
              focusedWindowAfter.value?.matches(windowToken.element) == true,
              systemReceiverAfter.timely,
              systemReceiverAfter.value?.matches(receiverBeforeToken.element) == true,
              applicationReceiverAfter.timely,
              applicationReceiverAfter.value?.matches(receiverBeforeToken.element) == true,
              windowsAfter.complete, windowsAfter.elements.count == 1,
              windowsAfter.elements[0].matches(windowToken.element),
              sameRead(windowRoleBefore, windowRoleAfter),
              sameRead(windowSubroleBefore, windowSubroleAfter),
              sameRead(windowModalBefore, windowModalAfter),
              sameRead(windowFrameBefore, windowFrameAfter),
              windowFrameAfter.value == windowFrame,
              cgWindowsAfter?.count == 1,
              identifiedWindowAfter?.id == identifiedWindowBefore.id,
              identifiedWindowAfter?.pid == identifiedWindowBefore.pid,
              identifiedWindowAfter?.frame == identifiedWindowBefore.frame,
              sameRead(receiverRoleBefore, roleAfter),
              sameRead(receiverSubroleBefore, subroleAfter),
              sameRead(enabledBefore, enabledAfter),
              sameRead(settableBefore, valueSettableAfter),
              focusedAfter.timely, focusedAfter.value == true,
              sameRead(receiverFrameBefore, receiverFrameAfter),
              firstSaveValueStable(firstSaveValueBefore, firstSaveValueAfter),
              receiverFrameAfter.value == receiverFrame,
              windowFrame.cgRect.contains(receiverFrame.cgRect),
              markedRangeReadBefore.timely, markedRangeReadAfter.timely,
              let rangeBefore = markedRangeReadBefore.value, rangeBefore.valid,
              let rangeAfter = markedRangeReadAfter.value, rangeAfter.valid,
              rangeBefore.length == 0, rangeAfter.length == 0, rangeBefore == rangeAfter,
              let axDocumentAfter,
              markedRangeBefore.observedMS >= scope.observedMS,
              markedRangeAfter.observedMS >= markedRangeBefore.observedMS,
              markedRangeAfter.observedMS < scope.validUntilMS,
              axDocumentBefore.observed_ms >= scope.observedMS,
              axDocumentAfter.observed_ms >= axDocumentBefore.observed_ms,
              axDocumentAfter.observed_ms < scope.validUntilMS,
              axDocumentBefore.observed_ms <= axDocumentAfter.observed_ms,
              revisionBefore == revisionAfter, generationBefore == generationAfter,
              watchGenerationBefore == watchGenerationAfter,
              observerAvailableBefore && observerAvailableAfter, !registrationFailed, !dirty,
              let identityBoundary = registry.ownedScopeIdentityBoundary(complete: censusComplete),
              let provenance = scope.provenance(identityBoundary: identityBoundary,
                readStartedMS: wallStarted, readFinishedMS: unixMilliseconds()) else {
            return fail("untitled process, window, receiver, focus, or two-pass facts changed")
        }

        let observerRead = OwnedDocumentObserverScopeRead(sameWatch: watchGenerationBefore == watchGenerationAfter,
            observerAvailableBefore: observerAvailableBefore, observerAvailableAfter: observerAvailableAfter,
            generationBefore: generationBefore, generationAfter: generationAfter,
            revisionBefore: revisionBefore, revisionAfter: revisionAfter,
            registrations: ownedObserverRegistrations)
        let observerState = observerRead.state(application: applicationToken, window: windowToken,
            receiver: receiverBeforeToken, ancestors: Array(ancestorNodes.dropLast()))
        guard observerState == .continuous,
              candidateCount == 1,
              ownedUntitledReceiverCandidate(role: roleAfter, subrole: subroleAfter,
                enabled: enabledAfter, valueSettable: valueSettableAfter) == true,
              focusedAfter.value == true,
              valueSettableAfter.value == true,
              let receiverFrameValue = receiverFrameAfter.value,
              let windowFrameValue = windowFrameAfter.value,
              let receiverPID = pid(receiverBeforeToken), receiverPID == launchScope.pid else {
            return fail("untitled receiver profile or continuous observer check failed")
        }

        let markedBeforeEvidence = OwnedDocumentMarkedRangeEvidence(
            receiver_object_ref: receiverRef,
            receiver_same_cf_as_actual_object_ref: markedRangeBefore.receiver.matches(receiverBeforeToken.element),
            observed_ms: markedRangeBefore.observedMS,
            observation: ownedDocumentProperty(markedRangeBefore.read))
        let markedAfterEvidence = OwnedDocumentMarkedRangeEvidence(
            receiver_object_ref: receiverRef,
            receiver_same_cf_as_actual_object_ref: markedRangeAfter.receiver.matches(receiverBeforeToken.element),
            observed_ms: markedRangeAfter.observedMS,
            observation: ownedDocumentProperty(markedRangeAfter.read))
        guard markedBeforeEvidence.receiver_same_cf_as_actual_object_ref,
              markedAfterEvidence.receiver_same_cf_as_actual_object_ref else {
            return fail("untitled marked-range receiver identity changed")
        }
        let evidence = OwnedUntitledDocumentReceiverEvidence(
            registration_id: launchScope.registrationID, task_id: launchScope.taskID,
            profile: .ownedUntitledTextEditReceiverV1, provenance: provenance,
            process: OwnedDocumentProcessIdentity(pid: receiverPID,
                startSeconds: launchScope.process.seconds, startMicros: launchScope.process.micros),
            window_id: windowID, window_object_ref: rootRef, window_frame: windowFrameValue,
            actual_object_ref: receiverRef, receiver_frame: receiverFrameValue,
            application_focused_object_ref: receiverRef, system_focused_object_ref: receiverRef,
            ancestry: ancestorEvidence, owned_window_count: UInt32(windowsBefore.elements.count),
            eligible_receiver_count: UInt32(candidateCount), scope_complete: true,
            profile_eligible: true,
            marked_range_stable_unmarked: rangeBefore == rangeAfter && rangeBefore.length == 0,
            observer_state: observerState, secure: false,
            ax_document: OwnedUntitledDocumentAXDocumentEvidence(before: axDocumentBefore,
                after: axDocumentAfter),
            role: ownedDocumentProperty(roleAfter), subrole: ownedDocumentProperty(subroleAfter),
            enabled: ownedDocumentProperty(enabledAfter), focused: ownedDocumentProperty(focusedAfter),
            value_settable: ownedDocumentProperty(valueSettableAfter),
            marked_range_before: markedBeforeEvidence, marked_range_after: markedAfterEvidence)
        var firstSaveProof: OwnedFirstSaveSourceProof?
        if let firstSaveScope, let firstSaveStage, let firstSaveSourceSessionID,
           firstSaveScope.owner_process.matches(evidence.process),
           firstSaveScope.owner_window_id == evidence.window_id,
           let identityBoundary = evidence.provenance.identityBoundary,
           let formatBefore = firstSaveFormatBefore,
           let formatAfter = currentPlainTextFormat(),
           formatBefore == formatAfter, formatAfter.provesPlainText {
            let actionTarget: OwnedFirstSaveActionTargetEvidence?
            let fact: OwnedFirstSaveSourceFact?
            switch firstSaveStage {
            case .editReceiver:
                actionTarget = actionTargetForReceiver(receiver: receiverBeforeToken,
                    receiverRef: receiverRef, receiverFrame: receiverFrameValue,
                    windowID: windowID, windowRoot: windowToken)
                fact = .untitledReceiver(receiver: evidence, plainText: true)
            case .openSavePanel:
                actionTarget = currentMenuActionTarget(
                    labelCandidates: ["Save As…", "Save As..."], windowID: windowID,
                    windowRoot: windowToken, stage: firstSaveStage)
                if let before = firstSaveValueBefore, let after = firstSaveValueAfter,
                   before.timely, after.timely, let beforeValue = before.value,
                   let afterValue = after.value, beforeValue == afterValue,
                   let valueObservedMS = firstSaveValueAfterMS,
                   let valueReadback = ownedFirstSaveValueReadback(text: afterValue,
                       receiverObjectRef: receiverRef, actualObjectRef: receiverRef,
                       observedMS: valueObservedMS) {
                    fact = .editedReceiver(receiver: evidence,
                        valueReadback: valueReadback, plainText: true)
                } else {
                    fact = nil
                }
            default:
                actionTarget = nil
                fact = nil
            }
            if let actionTarget, let fact {
                let readIdentity = OwnedFirstSaveReadIdentity(
                    source_session_id: firstSaveSourceSessionID,
                    session_epoch: firstSaveScope.session_epoch,
                    snapshot_id: scope.snapshotID,
                    clock_domain: scope.clockDomain,
                    identity_boundary: identityBoundary,
                    source_sequence: scope.sourceSequence,
                    observed_ms: scope.observedMS,
                    valid_until_ms: scope.validUntilMS)
                firstSaveProof = OwnedFirstSaveSourceProof(scope: firstSaveScope,
                    stage: firstSaveStage, read: readIdentity,
                    target_ref: firstSaveStage.targetRef,
                    document_format: formatAfter, action_target: actionTarget, fact: fact)
            }
        }
        return finish(evidence: evidence, observerAvailable: observerAvailableAfter,
            observerReason: nil, firstSaveProof: firstSaveProof)
    }

    private func readOwnedFirstSaveSavedDocumentOnly(
        scope: OwnedUntitledDocumentReadScope,
        launchScope: OwnedDocumentUntitledLaunchScope,
        firstSaveScope: OwnedFirstSaveScope,
        sourceSessionID: String,
        wallStarted: UInt64,
        start: UInt64
    ) -> AXSessionRead {
        func sameRead<Value: Equatable>(_ before: OwnedDocumentAXRead<Value>,
                                       _ after: OwnedDocumentAXRead<Value>) -> Bool {
            before.timely && after.timely
                && before.value == after.value
                && before.observation.status == after.observation.status
                && before.observation.code == after.observation.code
                && before.cfTypeID == after.cfTypeID
        }

        func finish(_ proof: OwnedFirstSaveSavedDocumentProof?, reason: String) -> AXSessionRead {
            _ = reason
            continuityVerified = false
            let clock = boundedNativeClockPair().flatMap {
                $0.uptimeNs >= start && $0.unixMs >= wallStarted ? $0 : nil
            }
            var structure = Structure(app: app)
            structure.complete = false
            structure.incomplete_reason = ownedFirstSaveNoGenericStructureReason
            structure.owned_document_evidence = nil
            structure.owned_untitled_document_evidence = nil
            structure.owned_first_save_source_proof = nil
            structure.owned_first_save_saved_document_proof = clock == nil ? nil : proof
            let finishedNS = clock?.uptimeNs ?? start
            let finishedMS = clock?.unixMs ?? wallStarted
            return AXSessionRead(read: StructureRead(structure: structure, started: start,
                finished: finishedNS, secureFrames: [], privacyRejection: .readUnavailable),
                tree_revision: treeRevision, observer_revision: observerRevision,
                observer_available: observerRootAvailable,
                observer_reason: observerRootAvailable ? nil : "first-save observer continuity unavailable",
                started_unix_ms: wallStarted, finished_unix_ms: finishedMS,
                clock_pair_valid: clock != nil)
        }

        func fail(_ reason: String, reset: Bool = false) -> AXSessionRead {
            if reset || dirty || registrationFailed || !observerRootAvailable { invalidate() }
            else { registry.invalidateCurrentReadObjects() }
            return finish(nil, reason: reason)
        }

        guard request.command == "watch", activeOwnedFirstSaveScope == firstSaveScope,
              firstSaveScope.valid, firstSaveScope.owner_process.pid == launchScope.pid,
              firstSaveScope.task_id == launchScope.taskID,
              firstSaveScope.untitled_registration_id == launchScope.registrationID,
              firstSaveScope.session_epoch == request.session_epoch,
              request.owned_first_save_scope == nil || request.owned_first_save_scope == firstSaveScope,
              validOpaqueNativeID(sourceSessionID),
              scope.sourceSequence > 0, scope.observedMS > 0,
              scope.clockDomain == "native_unix_ms",
              boundProcess == launchScope.process else {
            return fail("saved first-save Source scope or process differs", reset: true)
        }
        do { try launchScope.verifyCurrentDirectoryAndProcess() }
        catch { return fail("saved first-save destination directory identity changed", reset: true) }

        let previousReadInProgress = readInProgress
        let previousTraversalActive = traversalActive
        let previousLocalNotification = localNotificationDuringRead
        let previousGlobalNotification = globalNotificationDuringRead
        readInProgress = true
        traversalActive = true
        localNotificationDuringRead = false
        globalNotificationDuringRead = false
        defer {
            readInProgress = previousReadInProgress
            traversalActive = previousTraversalActive
            localNotificationDuringRead = previousLocalNotification
            globalNotificationDuringRead = previousGlobalNotification
        }
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        if dirty { invalidate() }
        observerReason = nil
        registrationFailed = false
        registry.beginRead()
        ensureObserver()
        let generationBefore = registry.generation
        let revisionBefore = observerRevision
        let watchGenerationBefore = observerWatchGeneration
        let observerAvailableBefore = observerRootAvailable
        guard observerAvailableBefore else { return fail("saved first-save observer unavailable", reset: true) }

        let ax = OwnedDocumentAXReader(deadline: readDeadline, maximumArrayElements: request.nodeLimit)
        let applicationToken = MenuRetainedToken(application)
        let system = AXUIElementCreateSystemWide()
        let processBefore = ProcessStamp.read(pid: app.pid)
        let appBundleBefore = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
        guard processBefore == launchScope.process, appBundleBefore == launchScope.bundleID,
              ownedDocumentBootstrapExecutable(pid: app.pid) == launchScope.executablePath,
              let windowsNativeBefore = ownedDocumentTargetWindows(pid: app.pid),
              windowsNativeBefore.count == 1 else {
            return fail("saved TextEdit process or native window inventory unavailable", reset: true)
        }
        let focusedApplicationBefore = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedApplicationPIDBefore: UInt32? = {
            guard let value = focusedApplicationBefore.value else { return nil }
            var pid: pid_t = 0
            guard AXUIElementGetPid(unsafeDowncast(value.element, to: AXUIElement.self), &pid) == .success,
                  pid > 0 else { return nil }
            return UInt32(pid)
        }()
        let windowsBefore = ax.elements(application, attribute: kAXWindowsAttribute, maximum: 64)
        let focusedWindowBefore = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let systemReceiverBefore = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let applicationReceiverBefore = ax.axElement(application, attribute: kAXFocusedUIElementAttribute)
        guard windowsBefore.complete, windowsBefore.elements.count == 1,
              focusedApplicationBefore.timely,
              focusedApplicationBefore.value?.matches(applicationToken.element) == true,
              focusedApplicationPIDBefore == launchScope.pid,
              let windowToken = windowsBefore.elements.first,
              focusedWindowBefore.timely,
              focusedWindowBefore.value?.matches(windowToken.element) == true,
              let receiverToken = systemReceiverBefore.value,
              systemReceiverBefore.timely, applicationReceiverBefore.timely,
              applicationReceiverBefore.value?.matches(receiverToken.element) == true else {
            return fail("saved TextEdit window or receiver focus is unavailable", reset: true)
        }

        let windowAX = unsafeDowncast(windowToken.element, to: AXUIElement.self)
        let windowRoleBefore = ax.string(windowAX, attribute: kAXRoleAttribute)
        let windowSubroleBefore = ax.string(windowAX, attribute: kAXSubroleAttribute)
        let windowModalBefore = ax.boolean(windowAX, attribute: kAXModalAttribute)
        let windowFrameBefore = ax.frame(windowAX)
        guard windowRoleBefore.timely, windowRoleBefore.value == kAXWindowRole,
              windowSubroleBefore.timely, windowSubroleBefore.value == kAXStandardWindowSubrole,
              windowModalBefore.timely, windowModalBefore.value == false,
              windowFrameBefore.timely, let windowFrame = windowFrameBefore.value,
              ownedUntitledBoundedFrame(windowFrame),
              let nativeWindow = matchAXWindow(windowFrame, windows: windowsNativeBefore),
              nativeWindow.pid == launchScope.pid,
              nativeWindow.ref == firstSaveScope.owner_window_id else {
            return fail("saved TextEdit window differs from the initial owner window")
        }
        let windowID = nativeWindow.ref
        let windowRef = identity(windowAX, role: kAXWindowRole,
            subrole: kAXStandardWindowSubrole, frame: windowFrame,
            window: windowID, ownerWindowRoot: windowToken)
        guard let windowRef, registry.uniqueObjectRef(for: windowToken.element) == windowRef,
              register(windowAX, kAXLayoutChangedNotification, required: true,
                context: AXElementContext(role: kAXWindowRole, subrole: kAXStandardWindowSubrole,
                    frame: windowFrame, window: windowID), instanceRef: windowRef) else {
            return fail("saved TextEdit owner window identity unavailable")
        }

        let receiverAX = unsafeDowncast(receiverToken.element, to: AXUIElement.self)
        let roleBefore = ax.string(receiverAX, attribute: kAXRoleAttribute)
        let subroleBefore = ax.string(receiverAX, attribute: kAXSubroleAttribute)
        let enabledBefore = ax.boolean(receiverAX, attribute: kAXEnabledAttribute)
        let focusedBefore = ax.boolean(receiverAX, attribute: kAXFocusedAttribute)
        let settableBefore = ax.valueIsSettable(receiverAX)
        let frameBefore = ax.frame(receiverAX)
        let documentBefore = ax.documentURL(windowAX)
        let documentBeforeMS = unixMilliseconds()
        let valueBefore = ax.boundedValue(receiverAX)
        guard roleBefore.timely, roleBefore.value == kAXTextAreaRole,
              subroleBefore.timely,
              enabledBefore.timely, focusedBefore.timely, focusedBefore.value == true,
              settableBefore.timely, settableBefore.value == true,
              frameBefore.timely, let receiverFrame = frameBefore.value,
              ownedUntitledBoundedFrame(receiverFrame), windowFrame.cgRect.contains(receiverFrame.cgRect),
              documentBefore.timely, let documentURLBefore = documentBefore.value,
              documentURLBefore.isFileURL,
              documentURLBefore.path == URL(fileURLWithPath: launchScope.outputDirectory)
                .appendingPathComponent(launchScope.documentName).path,
              ownedFirstSaveTargetPathCommitment(documentURLBefore.path) == firstSaveScope.target_path_sha256,
              valueBefore.timely, let contentBefore = valueBefore.value else {
            return fail("saved TextEdit receiver, AXDocument, or AXValue is unavailable")
        }

        let receiverSubrole = subroleBefore.observation.status == .value ? subroleBefore.value : nil
        let receiverRef = identity(receiverAX, role: kAXTextAreaRole,
            subrole: receiverSubrole, frame: receiverFrame, window: windowID,
            ownerWindowRoot: windowToken)
        guard let receiverRef, receiverRef == registry.uniqueObjectRef(for: receiverToken.element),
              register(receiverAX, kAXValueChangedNotification, required: true,
                context: AXElementContext(role: kAXTextAreaRole, subrole: receiverSubrole,
                    frame: receiverFrame, window: windowID), instanceRef: receiverRef) else {
            return fail("saved TextEdit receiver identity or observer registration unavailable")
        }
        let formatBefore = ownedFirstSaveFormatEvidenceFromAX(ax, application: application)
        guard formatBefore?.provesPlainText == true else {
            return fail("saved TextEdit plain-text Format menu proof unavailable")
        }
        func confirmsNoAttachedSheets(_ read: OwnedDocumentAXElementArrayRead) -> Bool {
            if read.complete { return read.elements.isEmpty }
            return read.observation.status == .noValue
                && read.observation.code == AXError.noValue.rawValue
                && read.elements.isEmpty && read.rawElementCount == nil
                && !read.returnedLate
        }
        let attachedSheetsBefore = ax.elements(windowAX, attribute: "AXSheets", maximum: 16)
        let windowChildrenBefore = ax.elements(windowAX, attribute: kAXChildrenAttribute, maximum: 128)
        guard confirmsNoAttachedSheets(attachedSheetsBefore),
              windowChildrenBefore.complete,
              !windowChildrenBefore.elements.contains(where: { token in
                  let child = unsafeDowncast(token.element, to: AXUIElement.self)
                  let role = ax.string(child, attribute: kAXRoleAttribute)
                  let modal = ax.boolean(child, attribute: kAXModalAttribute)
                  return role.timely && (role.value == kAXSheetRole || role.value == "AXDialog")
                      || modal.timely && modal.value == true
              }) else {
            return fail("saved TextEdit still has an active modal sheet")
        }

        let boundaryBefore = registry.generation
        let revisionAtValues = observerRevision
        let attachedSheetsAfter = ax.elements(windowAX, attribute: "AXSheets", maximum: 16)
        let valueReadAfter = ax.boundedValue(receiverAX)
        let valueObservedMS = unixMilliseconds()
        let documentReadAfter = ax.documentURL(windowAX)
        let documentAfterMS = unixMilliseconds()
        let formatAfter = ownedFirstSaveFormatEvidenceFromAX(ax, application: application)
        let focusedApplicationAfter = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedWindowAfter = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let systemReceiverAfter = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let applicationReceiverAfter = ax.axElement(application, attribute: kAXFocusedUIElementAttribute)
        let windowsAfter = ax.elements(application, attribute: kAXWindowsAttribute, maximum: 64)
        let windowRoleAfter = ax.string(windowAX, attribute: kAXRoleAttribute)
        let windowSubroleAfter = ax.string(windowAX, attribute: kAXSubroleAttribute)
        let windowModalAfter = ax.boolean(windowAX, attribute: kAXModalAttribute)
        let windowFrameAfter = ax.frame(windowAX)
        let receiverRoleAfter = ax.string(receiverAX, attribute: kAXRoleAttribute)
        let receiverSubroleAfter = ax.string(receiverAX, attribute: kAXSubroleAttribute)
        let receiverEnabledAfter = ax.boolean(receiverAX, attribute: kAXEnabledAttribute)
        let receiverFocusedAfter = ax.boolean(receiverAX, attribute: kAXFocusedAttribute)
        let receiverSettableAfter = ax.valueIsSettable(receiverAX)
        let receiverFrameAfter = ax.frame(receiverAX)
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        let processAfter = ProcessStamp.read(pid: app.pid)
        let bundleAfter = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
        let windowsNativeAfter = ownedDocumentTargetWindows(pid: app.pid)
        do { try launchScope.verifyCurrentDirectoryAndProcess() }
        catch { return fail("saved TextEdit process or private directory changed during read", reset: true) }

        guard let documentURLAfter = documentReadAfter.value,
              documentReadAfter.timely,
              documentURLAfter.isFileURL,
              documentURLAfter.path == documentURLBefore.path,
              ownedFirstSaveTargetPathCommitment(documentURLAfter.path) == firstSaveScope.target_path_sha256,
              valueReadAfter.timely, let contentAfter = valueReadAfter.value,
              contentAfter == contentBefore,
              focusedApplicationAfter.timely,
              focusedApplicationAfter.value?.matches(applicationToken.element) == true,
              focusedWindowAfter.timely, focusedWindowAfter.value?.matches(windowToken.element) == true,
              systemReceiverAfter.timely, systemReceiverAfter.value?.matches(receiverToken.element) == true,
              applicationReceiverAfter.timely, applicationReceiverAfter.value?.matches(receiverToken.element) == true,
              windowsAfter.complete, windowsAfter.elements.count == 1,
              windowsAfter.elements[0].matches(windowToken.element),
              sameRead(windowRoleBefore, windowRoleAfter),
              sameRead(windowSubroleBefore, windowSubroleAfter),
              sameRead(windowModalBefore, windowModalAfter),
              sameRead(windowFrameBefore, windowFrameAfter), windowFrameAfter.value == windowFrame,
              sameRead(roleBefore, receiverRoleAfter), sameRead(subroleBefore, receiverSubroleAfter),
              sameRead(enabledBefore, receiverEnabledAfter), sameRead(focusedBefore, receiverFocusedAfter),
              sameRead(settableBefore, receiverSettableAfter), sameRead(frameBefore, receiverFrameAfter),
              receiverFrameAfter.value == receiverFrame,
              confirmsNoAttachedSheets(attachedSheetsAfter),
              formatAfter == formatBefore, let verifiedFormat = formatAfter,
              verifiedFormat.provesPlainText,
              windowsNativeAfter?.count == 1,
              windowsNativeAfter?.first?.ref == nativeWindow.ref,
              processAfter == launchScope.process, bundleAfter == launchScope.bundleID,
              boundaryBefore == registry.generation, revisionAtValues == observerRevision,
              watchGenerationBefore == observerWatchGeneration,
              observerRootAvailable, !registrationFailed, !dirty,
              let identityBoundary = registry.ownedScopeIdentityBoundary(complete: true),
              scope.provenance(identityBoundary: identityBoundary,
                  readStartedMS: wallStarted, readFinishedMS: unixMilliseconds()) != nil else {
            return fail("saved TextEdit identity, AXDocument, AXValue or focus changed")
        }

        let observerRead = OwnedDocumentObserverScopeRead(sameWatch: watchGenerationBefore == observerWatchGeneration,
            observerAvailableBefore: observerAvailableBefore, observerAvailableAfter: observerRootAvailable,
            generationBefore: generationBefore, generationAfter: registry.generation,
            revisionBefore: revisionBefore, revisionAfter: observerRevision,
            registrations: ownedObserverRegistrations)
        let observerState = observerRead.state(application: applicationToken,
            window: windowToken, receiver: receiverToken, ancestors: [])
        guard observerState == .continuous,
              let contentReadback = ownedFirstSaveValueReadback(text: contentAfter,
                  receiverObjectRef: receiverRef, actualObjectRef: receiverRef,
                  observedMS: valueObservedMS),
              let documentBeforeCommitment = ownedFirstSaveTargetPathCommitment(documentURLBefore.path),
              let documentAfterCommitment = ownedFirstSaveTargetPathCommitment(documentURLAfter.path),
              let finished = boundedNativeClockPair(), finished.unixMs >= wallStarted else {
            return fail("saved TextEdit continuous observer or commitment evidence unavailable")
        }
        let proof = OwnedFirstSaveSavedDocumentProof(scope: firstSaveScope,
            source_session_id: sourceSessionID, session_epoch: firstSaveScope.session_epoch,
            snapshot_id: scope.snapshotID, clock_domain: scope.clockDomain,
            identity_boundary: identityBoundary, source_sequence: scope.sourceSequence,
            observed_ms: scope.observedMS, valid_until_ms: scope.validUntilMS,
            owner_process: OwnedFirstSaveProcessIdentity(pid: launchScope.pid,
                start_seconds: launchScope.process.seconds, start_micros: launchScope.process.micros),
            owner_window_id: windowID, document_format: verifiedFormat, no_active_save_panel: true,
            receiver_object_ref: receiverRef,
            ax_document_path_sha256_before: documentBeforeCommitment,
            ax_document_path_sha256_after: documentAfterCommitment,
            ax_document_read_before_ms: documentBeforeMS,
            ax_document_read_after_ms: documentAfterMS,
            value_sha256: contentReadback.value_sha256,
            value_byte_count: contentReadback.value_byte_count,
            value_observed_ms: contentReadback.observed_ms,
            application_focused_object_ref: receiverRef,
            system_focused_object_ref: receiverRef,
            scope_complete: true, observer_state: observerState, secure: false)
        return finish(proof, reason: "")
    }

    private func readOwnedFirstSavePanelStageOnly(
        scope: OwnedUntitledDocumentReadScope,
        launchScope: OwnedDocumentUntitledLaunchScope,
        firstSaveScope: OwnedFirstSaveScope,
        stage: OwnedFirstSaveStage,
        sourceSessionID: String,
        frontmostPID: UInt32?,
        wallStarted: UInt64,
        start: UInt64
    ) -> AXSessionRead {
        func finish(_ proof: OwnedFirstSaveSourceProof?) -> AXSessionRead {
            continuityVerified = false
            let clock = boundedNativeClockPair().flatMap {
                $0.uptimeNs >= start && $0.unixMs >= wallStarted ? $0 : nil
            }
            var structure = ownedFirstSavePartialStructure(app: app)
            structure.owned_first_save_source_proof = clock == nil ? nil : proof
            structure.owned_first_save_saved_document_proof = nil
            let finishedNS = clock?.uptimeNs ?? start
            let finishedMS = clock?.unixMs ?? wallStarted
            return AXSessionRead(read: StructureRead(structure: structure, started: start,
                finished: finishedNS, secureFrames: [], privacyRejection: .readUnavailable),
                tree_revision: treeRevision, observer_revision: observerRevision,
                observer_available: observerRootAvailable,
                observer_reason: observerRootAvailable ? nil : "first-save observer continuity unavailable",
                started_unix_ms: wallStarted, finished_unix_ms: finishedMS,
                clock_pair_valid: clock != nil)
        }

        func fail(_ reset: Bool = false) -> AXSessionRead {
            if reset || dirty || registrationFailed || !observerRootAvailable { invalidate() }
            else { registry.invalidateCurrentReadObjects() }
            return finish(nil)
        }

        func noChildren(_ read: OwnedDocumentAXElementArrayRead) -> Bool {
            read.observation.status == .noValue
                && read.observation.code == AXError.noValue.rawValue
                && read.elements.isEmpty && read.rawElementCount == nil && !read.returnedLate
        }

        func optionalString(_ read: OwnedDocumentAXRead<String>) -> (valid: Bool, value: String?) {
            guard read.timely else { return (false, nil) }
            switch read.observation.status {
            case .value:
                guard let value = read.value, !value.isEmpty, value.utf8.count <= 256,
                      !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
                    return (false, nil)
                }
                return (true, value)
            case .noValue where read.observation.code == AXError.noValue.rawValue,
                 .unsupported where read.observation.code == AXError.attributeUnsupported.rawValue:
                return (true, nil)
            default:
                return (false, nil)
            }
        }

        let (twoSecondBound, twoSecondOverflow) = scope.observedMS.addingReportingOverflow(2_000)
        guard stage == .setDirectory || stage == .setFilename || stage == .commitSave,
              request.command == "watch", activeOwnedFirstSaveScope == firstSaveScope,
              firstSaveScope.valid, firstSaveScope.owner_process.pid == launchScope.pid,
              firstSaveScope.task_id == launchScope.taskID,
              firstSaveScope.untitled_registration_id == launchScope.registrationID,
              firstSaveScope.session_epoch == request.session_epoch,
              request.owned_first_save_scope == nil || request.owned_first_save_scope == firstSaveScope,
              request.bundle_id == launchScope.bundleID, request.pid == launchScope.pid,
              validOpaqueNativeID(sourceSessionID), scope.sourceSequence > 0,
              scope.observedMS > 0, scope.observedMS <= wallStarted,
              scope.validUntilMS > scope.observedMS,
              !twoSecondOverflow, scope.validUntilMS <= twoSecondBound,
              scope.clockDomain == "native_unix_ms",
              frontmostPID == launchScope.pid, boundProcess == launchScope.process,
              ownedUntitledValidReference(scope.snapshotID) else {
            return fail(true)
        }
        do { try launchScope.verifyCurrentIdentityAndAbsence() }
        catch { return fail(true) }

        let previousReadInProgress = readInProgress
        let previousTraversalActive = traversalActive
        let previousLocalNotification = localNotificationDuringRead
        let previousGlobalNotification = globalNotificationDuringRead
        readInProgress = true
        traversalActive = true
        localNotificationDuringRead = false
        globalNotificationDuringRead = false
        defer {
            readInProgress = previousReadInProgress
            traversalActive = previousTraversalActive
            localNotificationDuringRead = previousLocalNotification
            globalNotificationDuringRead = previousGlobalNotification
        }
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        if dirty { invalidate() }
        observerReason = nil
        registrationFailed = false
        registry.beginRead()
        ensureObserver()
        let generationBefore = registry.generation
        let revisionBefore = observerRevision
        let watchGenerationBefore = observerWatchGeneration
        let observerAvailableBefore = observerRootAvailable
        guard observerAvailableBefore else { return fail(true) }

        let ax = OwnedDocumentAXReader(deadline: readDeadline, maximumArrayElements: request.nodeLimit)
        let applicationToken = MenuRetainedToken(application)
        let system = AXUIElementCreateSystemWide()
        guard ProcessStamp.read(pid: app.pid) == launchScope.process,
              NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier == launchScope.bundleID,
              ownedDocumentBootstrapExecutable(pid: app.pid) == launchScope.executablePath,
              let nativeWindowsBefore = ownedDocumentTargetWindows(pid: app.pid),
              nativeWindowsBefore.count == 2 else { return fail(true) }

        let appWindowsBefore = ax.elements(application, attribute: kAXWindowsAttribute, maximum: 64)
        guard appWindowsBefore.complete, appWindowsBefore.elements.count == 1,
              let ownerToken = appWindowsBefore.elements.first else { return fail(true) }
        let ownerAX = unsafeDowncast(ownerToken.element, to: AXUIElement.self)
        let ownerRoleBefore = ax.string(ownerAX, attribute: kAXRoleAttribute)
        let ownerSubroleBefore = ax.string(ownerAX, attribute: kAXSubroleAttribute)
        let ownerModalBefore = ax.boolean(ownerAX, attribute: kAXModalAttribute)
        let ownerFrameBefore = ax.frame(ownerAX)
        guard ownerRoleBefore.timely, ownerRoleBefore.value == kAXWindowRole,
              ownerSubroleBefore.timely, ownerSubroleBefore.value == kAXStandardWindowSubrole,
              ownerModalBefore.timely, ownerModalBefore.value == false,
              ownerFrameBefore.timely, let ownerFrame = ownerFrameBefore.value,
              ownedUntitledBoundedFrame(ownerFrame),
              let ownerNative = matchAXWindow(ownerFrame, windows: nativeWindowsBefore),
              ownerNative.pid == launchScope.pid,
              ownerNative.ref == firstSaveScope.owner_window_id else { return fail(true) }
        let ownerWindowID = ownerNative.ref
        let ownerRef = identity(ownerAX, role: kAXWindowRole,
            subrole: kAXStandardWindowSubrole, frame: ownerFrame,
            window: ownerWindowID, ownerWindowRoot: ownerToken)
        guard let ownerRef, registry.uniqueObjectRef(for: ownerToken.element) == ownerRef,
              register(ownerAX, kAXLayoutChangedNotification, required: true,
                context: AXElementContext(role: kAXWindowRole, subrole: kAXStandardWindowSubrole,
                    frame: ownerFrame, window: ownerWindowID), instanceRef: ownerRef) else { return fail() }

        let sheetsBefore = ax.elements(ownerAX, attribute: "AXSheets", maximum: 16)
        let ownerChildrenBefore = ax.elements(ownerAX, attribute: kAXChildrenAttribute, maximum: 128)
        guard sheetsBefore.complete, sheetsBefore.elements.count == 1,
              ownerChildrenBefore.complete,
              ownerChildrenBefore.membershipCount(of: sheetsBefore.elements[0].element) == 1,
              let panelToken = sheetsBefore.elements.first else { return fail() }
        let panelAX = unsafeDowncast(panelToken.element, to: AXUIElement.self)
        var panelPID: pid_t = 0
        guard AXUIElementGetPid(panelAX, &panelPID) == .success,
              panelPID > 0, UInt32(panelPID) == launchScope.pid,
              let panelProcess = ProcessStamp.read(pid: UInt32(panelPID)),
              panelProcess == launchScope.process else { return fail(true) }

        let panelRoleBefore = ax.string(panelAX, attribute: kAXRoleAttribute)
        let panelSubroleBefore = ax.string(panelAX, attribute: kAXSubroleAttribute)
        let panelFrameBefore = ax.frame(panelAX)
        let panelParentBefore = ax.axElement(panelAX, attribute: kAXParentAttribute)
        guard panelRoleBefore.timely, panelRoleBefore.value == kAXSheetRole,
              panelSubroleBefore.timely,
              panelFrameBefore.timely, let panelFrame = panelFrameBefore.value,
              ownedUntitledBoundedFrame(panelFrame),
              panelParentBefore.timely, panelParentBefore.value?.matches(ownerToken.element) == true,
              let panelNative = matchAXSheetWindow(panelFrame, attachedTo: ownerNative,
                  windows: nativeWindowsBefore),
              panelNative.ref != ownerWindowID else { return fail() }
        let panelWindowID = panelNative.ref
        let panelSubrole = panelSubroleBefore.observation.status == .value ? panelSubroleBefore.value : nil
        let panelRef = identity(panelAX, role: kAXSheetRole, subrole: panelSubrole,
            frame: panelFrame, window: panelWindowID, ownerWindowRoot: ownerToken)
        guard let panelRef,
              register(panelAX, kAXLayoutChangedNotification, required: true,
                context: AXElementContext(role: kAXSheetRole, subrole: panelSubrole,
                    frame: panelFrame, window: panelWindowID), instanceRef: panelRef) else { return fail() }

        let focusedApplicationBefore = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedWindowBefore = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let focusedElementBefore = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let systemWindowBeforeRead = focusedElementBefore.value.map {
            ax.axElement(unsafeDowncast($0.element, to: AXUIElement.self), attribute: kAXWindowAttribute)
        }
        let systemWindowBefore = systemWindowBeforeRead?.value
        var focusedApplicationPID: pid_t = 0
        guard let focusedApplication = focusedApplicationBefore.value,
              focusedApplicationBefore.timely,
              AXUIElementGetPid(unsafeDowncast(focusedApplication.element, to: AXUIElement.self),
                  &focusedApplicationPID) == .success,
              UInt32(focusedApplicationPID) == launchScope.pid,
              focusedApplication.matches(applicationToken.element),
              focusedWindowBefore.timely,
              focusedWindowBefore.value?.matches(panelToken.element) == true,
              focusedElementBefore.timely, focusedElementBefore.value != nil,
              systemWindowBeforeRead?.timely == true,
              systemWindowBefore?.matches(panelToken.element) == true else { return fail() }

        let ownerDocumentBeforeRead = ax.documentAttributeAbsenceOnly(ownerAX)
        guard ownedUntitledAXDocumentRead(ownerDocumentBeforeRead, observedMS: unixMilliseconds()) != nil else {
            return fail()
        }
        guard let formatBefore = ownedFirstSaveFormatEvidenceFromAX(ax, application: application),
              formatBefore.provesPlainText else { return fail() }

        func optionalAttribute(_ element: AXUIElement, _ attribute: String) -> (Bool, String?) {
            let result = optionalString(ax.string(element, attribute: attribute))
            return (result.valid, result.value)
        }

        func collectPanelTree() -> [OwnedFirstSavePanelAXNode]? {
            var nodes: [OwnedFirstSavePanelAXNode] = []
            var complete = true
            let nodeLimit = max(1, min(request.nodeLimit, 512))
            func visit(_ token: MenuRetainedToken, parent: MenuRetainedToken?, depth: Int) {
                guard complete, depth <= 16, nodes.count < nodeLimit,
                      !nodes.contains(where: { $0.element.matches(token.element) }) else {
                    complete = false
                    return
                }
                let element = unsafeDowncast(token.element, to: AXUIElement.self)
                var pid: pid_t = 0
                let roleRead = ax.string(element, attribute: kAXRoleAttribute)
                let subroleRead = ax.string(element, attribute: kAXSubroleAttribute)
                let frameRead = ax.frame(element)
                let identifierRead = optionalAttribute(element, kAXIdentifierAttribute)
                let descriptionRead = optionalAttribute(element, kAXDescriptionAttribute)
                let titleRead = optionalAttribute(element, kAXTitleAttribute)
                let childrenRead = ax.elements(element, attribute: kAXChildrenAttribute, maximum: 128)
                guard AXUIElementGetPid(element, &pid) == .success, UInt32(pid) == launchScope.pid,
                      roleRead.timely, let role = roleRead.value, !role.isEmpty, role.utf8.count <= 128,
                      subroleRead.timely, frameRead.timely, let frame = frameRead.value,
                      ownedUntitledBoundedFrame(frame), identifierRead.0, descriptionRead.0, titleRead.0,
                      childrenRead.complete || noChildren(childrenRead) else {
                    complete = false
                    return
                }
                let subrole = subroleRead.observation.status == .value ? subroleRead.value : nil
                if role == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole
                    || [kAXMenuRole, "AXDialog", "AXPopover"].contains(role) {
                    complete = false
                    return
                }
                let childTokens = childrenRead.complete ? childrenRead.elements : []
                guard childTokens.count <= 128 else { complete = false; return }
                nodes.append(OwnedFirstSavePanelAXNode(element: token, parent: parent,
                    children: childTokens, role: role, subrole: subrole,
                    identifier: identifierRead.1,
                    label: descriptionRead.1 ?? titleRead.1, frame: frame))
                for child in childTokens { visit(child, parent: token, depth: depth + 1) }
            }
            visit(panelToken, parent: ownerToken, depth: 0)
            return complete && nodes.first?.element.matches(panelToken.element) == true ? nodes : nil
        }

        func nodeIndex(_ nodes: [OwnedFirstSavePanelAXNode], token: MenuRetainedToken) -> Int? {
            let matches = nodes.indices.filter { nodes[$0].element.matches(token.element) }
            return matches.count == 1 ? matches.first : nil
        }

        func treesMatch(_ before: [OwnedFirstSavePanelAXNode], _ after: [OwnedFirstSavePanelAXNode]) -> Bool {
            guard before.count == after.count else { return false }
            return before.indices.allSatisfy { index in
                let lhs = before[index], rhs = after[index]
                let parentMatches: Bool
                switch (lhs.parent, rhs.parent) {
                case (nil, nil): parentMatches = true
                case (let left?, let right?): parentMatches = left.matches(right.element)
                default: parentMatches = false
                }
                return lhs.element.matches(rhs.element) && parentMatches && lhs.role == rhs.role
                    && lhs.subrole == rhs.subrole && lhs.identifier == rhs.identifier
                    && lhs.label == rhs.label && lhs.frame == rhs.frame
                    && lhs.children.count == rhs.children.count
                    && zip(lhs.children, rhs.children).allSatisfy { $0.matches($1.element) }
            }
        }

        func selectedTargetIndex(_ nodes: [OwnedFirstSavePanelAXNode], targetStage: OwnedFirstSaveStage) -> Int? {
            let candidates = nodes.indices.filter { index in
                let node = nodes[index]
                let selector = ((node.identifier ?? "") + " " + (node.label ?? "")).lowercased()
                switch targetStage {
                case .setDirectory:
                    return node.role == kAXTextFieldRole
                        && ["where", "location", "directory", "save in"].contains(where: { selector.contains($0) })
                case .setFilename:
                    return node.role == kAXTextFieldRole
                        && ["filename", "file name", "save as", "name"].contains(where: { selector.contains($0) })
                case .commitSave:
                    return node.role == kAXButtonRole
                        && (node.label?.lowercased() == "save"
                            || ["savebutton", "save-button"].contains(where: { selector.contains($0) }))
                default:
                    return false
                }
            }
            return candidates.count == 1 ? candidates.first : nil
        }

        func actionTarget(_ nodes: [OwnedFirstSavePanelAXNode]) -> OwnedFirstSaveActionTargetEvidence? {
            guard let targetIndex = selectedTargetIndex(nodes, targetStage: stage),
                  nodes.indices.contains(targetIndex), let parentToken = nodes[targetIndex].parent,
                  let parentIndex = nodeIndex(nodes, token: parentToken) else { return nil }
            let target = nodes[targetIndex]
            let parent = nodes[parentIndex]
            guard !parent.children.isEmpty, parent.children.count <= 128 else { return nil }
            let parentRole = parent.role
            let parentAX = unsafeDowncast(parent.element.element, to: AXUIElement.self)
            let parentRef = identity(parentAX, role: parentRole, subrole: parent.subrole,
                frame: parent.frame, window: panelWindowID, ownerWindowRoot: ownerToken)
            guard let parentRef else { return nil }
            var children: [OwnedFirstSaveTargetChild] = []
            var targetChildIndex: Int?
            for (index, childToken) in parent.children.enumerated() {
                guard let childIndex = nodeIndex(nodes, token: childToken),
                      nodes.indices.contains(childIndex) else { return nil }
                let child = nodes[childIndex]
                let childAX = unsafeDowncast(child.element.element, to: AXUIElement.self)
                guard let childRef = identity(childAX, role: child.role, subrole: child.subrole,
                    frame: child.frame, window: panelWindowID, ownerWindowRoot: ownerToken),
                    ownedUntitledValidReference(childRef) else { return nil }
                if child.element.matches(target.element.element) { targetChildIndex = index }
                children.append(OwnedFirstSaveTargetChild(object_ref: childRef, role: child.role,
                    identifier: child.identifier, label: child.label, frame: child.frame))
            }
            guard let targetChildIndex, children.indices.contains(targetChildIndex),
                  targetChildIndex <= Int(UInt8.max),
                  children.filter({ $0.role == target.role && $0.identifier == target.identifier
                      && $0.label == target.label && $0.frame == target.frame }).count == 1 else { return nil }
            let targetAX = unsafeDowncast(target.element.element, to: AXUIElement.self)
            let enabled = ax.boolean(targetAX, attribute: kAXEnabledAttribute)
            let settable = ax.valueIsSettable(targetAX)
            var rawActions: CFArray?
            let actionError = AXUIElementCopyActionNames(targetAX, &rawActions)
            guard enabled.timely, enabled.value == true, settable.timely,
                  actionError == .success, let actionNames = rawActions as? [String],
                  actionNames.count <= 32, Set(actionNames).count == actionNames.count else { return nil }
            let textField = stage == .setDirectory || stage == .setFilename
            if textField {
                guard target.role == kAXTextFieldRole,
                      target.subrole != nil, target.subrole != kAXSecureTextFieldSubrole,
                      settable.value == true, !actionNames.contains(kAXPressAction as String) else { return nil }
            } else {
                guard target.role == kAXButtonRole, settable.value == false,
                      actionNames.contains(kAXPressAction as String) else { return nil }
            }
            let targetRole: OwnedFirstSaveActionTargetRole
            switch stage {
            case .setDirectory: targetRole = .savePanelDirectoryField
            case .setFilename: targetRole = .savePanelFilenameField
            case .commitSave: targetRole = .savePanelSaveButton
            default: return nil
            }
            return OwnedFirstSaveActionTargetEvidence(object_ref: children[targetChildIndex].object_ref,
                parent_object_ref: parentRef, containing_window_id: panelWindowID,
                parent_role: parentRole, role: targetRole, identifier: target.identifier,
                label: target.label, frame: target.frame, parent_children: children,
                target_child_index: UInt8(targetChildIndex), parent_census_complete: true,
                enabled: true, secure: false, value_settable: settable.value == true,
                press_action: actionNames.contains(kAXPressAction as String))
        }

        func fieldValue(_ nodes: [OwnedFirstSavePanelAXNode], stage targetStage: OwnedFirstSaveStage) -> String? {
            guard let index = selectedTargetIndex(nodes, targetStage: targetStage), nodes.indices.contains(index) else {
                return nil
            }
            let element = unsafeDowncast(nodes[index].element.element, to: AXUIElement.self)
            let read = ax.boundedValue(element)
            guard read.timely, read.observation.status == .value,
                  let value = read.value, !value.isEmpty, value.utf8.count <= 4_096,
                  !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
                return nil
            }
            return value
        }

        guard let panelTreeBefore = collectPanelTree(), panelTreeBefore.count <= 512 else { return fail() }
        let documentBeforeRead = ax.documentAttributeAbsenceOnly(ownerAX)
        guard ownedUntitledAXDocumentRead(documentBeforeRead, observedMS: unixMilliseconds()) != nil else {
            return fail()
        }

        let panelEvidence = OwnedFirstSaveLinkedPanelEvidence(
            owner_process: firstSaveScope.owner_process, owner_window_id: ownerWindowID,
            panel_process: OwnedFirstSaveProcessIdentity(pid: launchScope.pid,
                start_seconds: launchScope.process.seconds, start_micros: launchScope.process.micros),
            panel_window_id: panelWindowID, panel_parent_window_id: ownerWindowID,
            owner_sheet_window_ids: [panelWindowID], application_focused_window_id: panelWindowID,
            system_focused_window_id: panelWindowID, census_complete: true, plain_text: true)
        let fact: OwnedFirstSaveSourceFact
        var observedDirectoryValue: String?
        var observedFilenameValue: String?
        switch stage {
        case .setDirectory:
            fact = .savePanel(panel: panelEvidence)
        case .setFilename:
            guard let directory = fieldValue(panelTreeBefore, stage: .setDirectory),
                  directory == launchScope.outputDirectory,
                  let digest = ownedFirstSaveDirectoryCommitment(directory),
                  digest == firstSaveScope.target_directory_sha256 else { return fail() }
            observedDirectoryValue = directory
            fact = .directorySelected(panel: panelEvidence,
                observedDirectorySHA256: digest, plainText: true)
        case .commitSave:
            guard let directory = fieldValue(panelTreeBefore, stage: .setDirectory),
                  directory == launchScope.outputDirectory,
                  let directoryDigest = ownedFirstSaveDirectoryCommitment(directory),
                  directoryDigest == firstSaveScope.target_directory_sha256,
                  let filename = fieldValue(panelTreeBefore, stage: .setFilename),
                  filename == launchScope.documentName,
                  let targetPath = ownedFirstSaveTargetPath(directory: directory, filename: filename),
                  let digest = ownedFirstSaveTargetPathCommitment(targetPath),
                  digest == firstSaveScope.target_path_sha256 else { return fail() }
            observedDirectoryValue = directory
            observedFilenameValue = filename
            fact = .targetSelected(panel: panelEvidence,
                observedTargetPathSHA256: digest, plainText: true)
        default:
            return fail()
        }

        let action = actionTarget(panelTreeBefore)
        guard let action else { return fail() }

        let appWindowsAfter = ax.elements(application, attribute: kAXWindowsAttribute, maximum: 64)
        let sheetsAfter = ax.elements(ownerAX, attribute: "AXSheets", maximum: 16)
        let ownerChildrenAfter = ax.elements(ownerAX, attribute: kAXChildrenAttribute, maximum: 128)
        let ownerRoleAfter = ax.string(ownerAX, attribute: kAXRoleAttribute)
        let ownerSubroleAfter = ax.string(ownerAX, attribute: kAXSubroleAttribute)
        let ownerModalAfter = ax.boolean(ownerAX, attribute: kAXModalAttribute)
        let ownerFrameAfter = ax.frame(ownerAX)
        let panelRoleAfter = ax.string(panelAX, attribute: kAXRoleAttribute)
        let panelSubroleAfter = ax.string(panelAX, attribute: kAXSubroleAttribute)
        let panelFrameAfter = ax.frame(panelAX)
        let panelParentAfter = ax.axElement(panelAX, attribute: kAXParentAttribute)
        let focusedApplicationAfter = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedWindowAfter = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let focusedElementAfter = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let systemWindowAfterRead = focusedElementAfter.value.map {
            ax.axElement(unsafeDowncast($0.element, to: AXUIElement.self), attribute: kAXWindowAttribute)
        }
        let systemWindowAfter = systemWindowAfterRead?.value
        let ownerDocumentAfterRead = ax.documentAttributeAbsenceOnly(ownerAX)
        guard appWindowsAfter.complete, appWindowsAfter.elements.count == 1,
              appWindowsAfter.elements[0].matches(ownerToken.element),
              sheetsAfter.complete, sheetsAfter.elements.count == 1,
              sheetsAfter.elements[0].matches(panelToken.element), ownerChildrenAfter.complete,
              ownerChildrenAfter.membershipCount(of: panelToken.element) == 1,
              ownerRoleAfter.timely, ownerRoleAfter.value == kAXWindowRole,
              ownerSubroleAfter.timely, ownerSubroleAfter.value == kAXStandardWindowSubrole,
              ownerModalAfter.timely, ownerModalAfter.value == false,
              ownerFrameAfter.timely, ownerFrameAfter.value == ownerFrame,
              panelRoleAfter.timely, panelRoleAfter.value == kAXSheetRole,
              panelSubroleAfter.timely, panelSubroleAfter.value == panelSubroleBefore.value,
              panelFrameAfter.timely, panelFrameAfter.value == panelFrame,
              panelParentAfter.timely, panelParentAfter.value?.matches(ownerToken.element) == true,
              focusedApplicationAfter.timely,
              focusedApplicationAfter.value?.matches(applicationToken.element) == true,
              focusedWindowAfter.timely,
              focusedWindowAfter.value?.matches(panelToken.element) == true,
              focusedElementAfter.timely, focusedElementAfter.value != nil,
              systemWindowAfterRead?.timely == true,
              systemWindowAfter?.matches(panelToken.element) == true,
              let panelTreeAfter = collectPanelTree(), treesMatch(panelTreeBefore, panelTreeAfter),
              ownedUntitledAXDocumentRead(ownerDocumentAfterRead, observedMS: unixMilliseconds()) != nil,
              let formatAfter = ownedFirstSaveFormatEvidenceFromAX(ax, application: application),
              formatAfter == formatBefore, formatAfter.provesPlainText else { return fail() }

        if let observedDirectoryValue {
            guard fieldValue(panelTreeAfter, stage: .setDirectory) == observedDirectoryValue else { return fail() }
        }
        if let observedFilenameValue {
            guard fieldValue(panelTreeAfter, stage: .setFilename) == observedFilenameValue else { return fail() }
        }

        let windowsNativeAfter = ownedDocumentTargetWindows(pid: app.pid)
        do { try launchScope.verifyCurrentIdentityAndAbsence() }
        catch { return fail(true) }
        guard windowsNativeAfter?.count == 2,
              windowsNativeAfter?.contains(where: { $0.ref == ownerWindowID && $0.frame == ownerFrame }) == true,
              windowsNativeAfter?.contains(where: { $0.ref == panelWindowID && $0.frame == panelFrame }) == true,
              ProcessStamp.read(pid: app.pid) == launchScope.process,
              registry.generation == generationBefore, observerRevision == revisionBefore,
              observerWatchGeneration == watchGenerationBefore,
              observerRootAvailable, !registrationFailed, !dirty,
              let identityBoundary = registry.ownedScopeIdentityBoundary(complete: true),
              scope.provenance(identityBoundary: identityBoundary,
                  readStartedMS: wallStarted, readFinishedMS: unixMilliseconds()) != nil,
              let finished = boundedNativeClockPair(), finished.unixMs >= wallStarted,
              finished.unixMs < scope.validUntilMS else { return fail() }

        let readIdentity = OwnedFirstSaveReadIdentity(source_session_id: sourceSessionID,
            session_epoch: firstSaveScope.session_epoch, snapshot_id: scope.snapshotID,
            clock_domain: scope.clockDomain, identity_boundary: identityBoundary,
            source_sequence: scope.sourceSequence, observed_ms: scope.observedMS,
            valid_until_ms: scope.validUntilMS)
        let proof = OwnedFirstSaveSourceProof(scope: firstSaveScope, stage: stage,
            read: readIdentity, target_ref: stage.targetRef, document_format: formatAfter,
            action_target: action, fact: fact)
        return finish(proof)
    }

    private func readOwnedDocumentScopeOnly(scope: OwnedDocumentReadScope,
                                            registration: OwnedDocumentReceiverRegistration,
                                            frontmostPID: UInt32?,
                                            wallStarted: UInt64,
                                            start: UInt64) -> AXSessionRead {
        func finish(evidence: OwnedDocumentReceiverEvidence?, observerAvailable: Bool,
                    observerReason: String?) -> AXSessionRead {
            continuityVerified = false
            var finalEvidence = evidence
            var finalObserverAvailable = observerAvailable
            var finalObserverReason = observerReason
            var finalOwnedBoundary: SourceIdentityBoundary?
            let clock = boundedNativeClockPair().flatMap {
                $0.uptimeNs >= start && $0.unixMs >= wallStarted ? $0 : nil
            }
            let finishedMS = clock?.unixMs ?? wallStarted
            if let evidence {
                let registryBoundary = registry.ownedScopeIdentityBoundary(complete: evidence.scope_complete)
                let finalProvenance = registryBoundary.flatMap {
                    scope.provenance(identityBoundary: $0,
                        readStartedMS: wallStarted, readFinishedMS: finishedMS)
                }
                if let returnedProof = ownedDocumentProofForReturn(evidence: evidence,
                        actualRegistryBoundary: registryBoundary, finalProvenance: finalProvenance) {
                    finalEvidence = returnedProof.evidence
                    finalOwnedBoundary = returnedProof.identityBoundary
                } else {
                    registry.invalidateCurrentReadObjects()
                    finalEvidence = nil
                    finalObserverAvailable = observerRootAvailable
                    finalObserverReason = "owned scope provenance expired before return"
                }
            }
            if clock == nil {
                finalEvidence = nil
                finalOwnedBoundary = nil
                finalObserverAvailable = false
                finalObserverReason = "native Source clock pair could not be bounded"
            }
            var structure = Structure(app: app)
            structure.complete = false
            structure.incomplete_reason = "generic AX Structure was not observed in owned-scope mode"
            structure.owned_document_evidence = finalEvidence
            let finishedNs = clock?.uptimeNs ?? start
            return AXSessionRead(read: StructureRead(structure: structure, started: start,
                finished: finishedNs, secureFrames: [], privacyRejection: .readUnavailable), tree_revision: treeRevision,
                observer_revision: observerRevision, observer_available: finalObserverAvailable,
                observer_reason: finalObserverReason, started_unix_ms: wallStarted,
                finished_unix_ms: finishedMS, identity_boundary: nil,
                owned_document_identity_boundary: finalOwnedBoundary,
                owned_document_evidence: finalEvidence, clock_pair_valid: clock != nil)
        }

        func fail(_ reason: String, resetGlobal: Bool = false) -> AXSessionRead {
            let globalReset = resetGlobal || dirty || registrationFailed || !observerRootAvailable
            if globalReset { invalidate() }
            else { registry.invalidateCurrentReadObjects() }
            return finish(evidence: nil, observerAvailable: !globalReset && observerRootAvailable,
                          observerReason: reason)
        }

        _ = CFRunLoopRunInMode(.defaultMode, 0, true)

        func pid(_ token: MenuRetainedToken?) -> UInt32? {
            guard let token else { return nil }
            var value: pid_t = 0
            guard AXUIElementGetPid(unsafeDowncast(token.element, to: AXUIElement.self), &value) == .success,
                  value > 0 else { return nil }
            return UInt32(value)
        }

        func executablePath(_ pid: UInt32) -> String? {
            guard pid > 0, pid <= UInt32(Int32.max) else { return nil }
            var buffer = [CChar](repeating: 0, count: 4 * 1024)
            let count = buffer.withUnsafeMutableBufferPointer {
                proc_pidpath(pid_t(pid), $0.baseAddress, UInt32($0.count))
            }
            guard count > 0 else { return nil }
            let terminator = buffer.firstIndex(of: 0) ?? buffer.endIndex
            return String(bytes: buffer[..<terminator].map { UInt8(bitPattern: $0) }, encoding: .utf8)
        }

        func documentPathMatch(_ read: OwnedDocumentAXRead<URL>) -> Bool {
            guard read.observation.status == .value, read.timely,
                  let url = read.value, isLocalOwnedDocumentFileURL(url),
                  let expected = canonicalOwnedDocumentPath(registration.documentCanonicalPath),
                  let actual = canonicalOwnedDocumentPath(url.path) else { return false }
            return expected == actual
        }

        func documentReadEvidence(_ read: OwnedDocumentAXRead<URL>, observedMS: UInt64,
                                  pathMatches: Bool) -> OwnedDocumentPathReadEvidence {
            OwnedDocumentPathReadEvidence(status: read.observation.status,
                api_code: read.observation.status == .value ? AXError.success.rawValue : read.observation.code,
                cf_type_id: read.cfTypeID.map(UInt64.init), observed_ms: observedMS,
                timely: read.timely, registered_path_matches: pathMatches)
        }

        guard registration.pid == app.pid, boundProcess == registration.process,
              ProcessStamp.read(pid: app.pid) == registration.process,
              frontmostPID == nil || frontmostPID == app.pid else {
            return fail("owned scope registration or process identity mismatch", resetGlobal: true)
        }
        if dirty { invalidate() }
        observerReason = nil
        registrationFailed = false
        registry.beginRead()
        ensureObserver()
        let generationBefore = registry.generation
        let revisionBefore = observerRevision
        let watchGenerationBefore = observerWatchGeneration
        let observerAvailableBefore = observerRootAvailable
        guard observerAvailableBefore else { return fail("owned scope application observer unavailable", resetGlobal: true) }

        let processBefore = ProcessStamp.read(pid: app.pid)
        guard let cgWindowsBefore = ownedDocumentTargetWindows(pid: app.pid) else {
            return fail("owned scope CG window inventory unavailable", resetGlobal: true)
        }
        let ax = OwnedDocumentAXReader(deadline: readDeadline, maximumArrayElements: request.nodeLimit)
        let applicationToken = MenuRetainedToken(application)
        let system = AXUIElementCreateSystemWide()
        let focusedApplicationBefore = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedApplicationBeforePID = pid(focusedApplicationBefore.value)
        let applicationPID = pid(applicationToken)
        let windowsBefore = ax.elements(application, attribute: kAXWindowsAttribute,
                                        maximum: request.nodeLimit)
        let focusedWindowBefore = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let systemReceiverBefore = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let applicationReceiverBefore = ax.axElement(application, attribute: kAXFocusedUIElementAttribute)
        guard windowsBefore.complete, windowsBefore.elements.count == 1,
              focusedApplicationBefore.value?.matches(applicationToken.element) == true,
              applicationReceiverBefore.value != nil,
              systemReceiverBefore.value?.matches(applicationReceiverBefore.value!.element) == true,
              focusedWindowBefore.value?.matches(windowsBefore.elements[0].element) == true else {
            return fail("owned scope app focus or complete AX window inventory unavailable", resetGlobal: true)
        }

        let windowToken = windowsBefore.elements[0]
        let receiverToken = systemReceiverBefore.value!
        let windowAX = unsafeDowncast(windowToken.element, to: AXUIElement.self)
        let receiverAX = unsafeDowncast(receiverToken.element, to: AXUIElement.self)
        let windowRole = ax.string(windowAX, attribute: kAXRoleAttribute)
        let windowSubrole = ax.string(windowAX, attribute: kAXSubroleAttribute)
        let windowModal = ax.boolean(windowAX, attribute: kAXModalAttribute)
        let windowFrameBefore = ax.frame(windowAX)
        let documentBefore = ax.documentURL(windowAX)
        let documentBeforeMS = unixMilliseconds()
        guard let windowRoleValue = windowRole.value, windowRole.timely,
              let windowSubroleValue = windowSubrole.value, windowSubrole.timely,
              windowRoleValue == kAXWindowRole,
              windowSubroleValue == kAXStandardWindowSubrole,
              windowModal.observation.status == .value, windowModal.timely,
              windowModal.value == false,
              let windowFrameValue = windowFrameBefore.value, windowFrameBefore.timely,
              let cgWindowBefore = matchAXWindow(windowFrameValue, windows: cgWindowsBefore),
              cgWindowBefore.pid == app.pid,
              let rootID = identity(windowAX, role: windowRoleValue, subrole: windowSubroleValue,
                  frame: windowFrameValue, window: cgWindowBefore.ref, ownerWindowRoot: windowToken),
              registry.uniqueObjectRef(for: windowToken.element) == rootID,
              register(windowAX, kAXLayoutChangedNotification, required: true,
                  context: AXElementContext(role: windowRoleValue, subrole: windowSubroleValue,
                      frame: windowFrameValue, window: cgWindowBefore.ref), instanceRef: rootID) else {
            return fail("owned scope selected window identity or observer registration failed")
        }

        let nodeLimit = max(1, min(request.nodeLimit, 512))
        let depthLimit = max(0, min(request.depthLimit, 64))
        var nodes: [OwnedDocumentScopeAXNode] = []
        var transientFound = false
        var secureNodes: [MenuRetainedToken] = []
        var unknownTextRoleNodes: [MenuRetainedToken] = []
        var treeComplete = true
        func visit(_ token: MenuRetainedToken, parent: MenuRetainedToken?, depth: Int) {
            guard treeComplete else { return }
            guard depth <= depthLimit, nodes.count < nodeLimit,
                  !nodes.contains(where: { $0.element.matches(token.element) }),
                  let nodePID = pid(token), nodePID == app.pid else {
                treeComplete = false
                return
            }
            let element = unsafeDowncast(token.element, to: AXUIElement.self)
            let role = ax.string(element, attribute: kAXRoleAttribute)
            let subrole = ax.string(element, attribute: kAXSubroleAttribute)
            let modal = ax.boolean(element, attribute: kAXModalAttribute)
            guard role.observation.status == .value, role.timely,
                  let roleValue = role.value, !roleValue.isEmpty,
                  subrole.timely else {
                treeComplete = false
                return
            }
            if modal.observation.status == .value && modal.value == true
                || [kAXSheetRole, "AXDialog", "AXPopover", kAXMenuRole].contains(roleValue) {
                transientFound = true
            }
            if roleValue == "AXSecureTextField"
                || subrole.observation.status == .value && subrole.value == kAXSecureTextFieldSubrole {
                secureNodes.append(token)
            }
            if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(roleValue) {
                let subroleKnownPlain = ownedTextSubroleIsKnownPlain(subrole,
                    isCurrentReceiver: token.matches(receiverToken.element))
                if !subroleKnownPlain { unknownTextRoleNodes.append(token) }
            }
            let remaining = nodeLimit - nodes.count
            let children = ax.elements(element, attribute: kAXChildrenAttribute,
                                        maximum: max(1, remaining))
            let childTokens: [MenuRetainedToken]
            if children.complete {
                childTokens = children.elements
            } else if children.observation.status == .noValue
                        && children.observation.code == AXError.noValue.rawValue
                        && !children.returnedLate && children.elements.isEmpty {
                childTokens = []
            } else {
                treeComplete = false
                return
            }
            nodes.append(OwnedDocumentScopeAXNode(element: token, parent: parent,
                role: role, subrole: subrole, modal: modal, pid: nodePID, children: children))
            for child in childTokens { visit(child, parent: token, depth: depth + 1) }
        }
        visit(windowToken, parent: nil, depth: 0)
        guard treeComplete, let rootNode = nodes.first(where: { $0.element.matches(windowToken.element) }),
              rootNode.children.complete else {
            return fail("owned scope selected window subtree incomplete or truncated")
        }
        let receiverOccurrences = nodes.filter { $0.element.matches(receiverToken.element) }
        guard receiverOccurrences.count == 1 else {
            return fail("owned scope focused receiver is not unique in selected window")
        }

        func node(_ token: MenuRetainedToken) -> OwnedDocumentScopeAXNode? {
            let matches = nodes.filter { $0.element.matches(token.element) }
            return matches.count == 1 ? matches[0] : nil
        }

        var ancestorRelations: [OwnedDocumentAncestorRelationRead] = []
        var childToken = receiverToken
        var visitedChain: [MenuRetainedToken] = [receiverToken]
        var ancestorChainComplete = false
        for _ in 0..<8 {
            guard let childNode = node(childToken), let expectedParent = childNode.parent else { break }
            let childAX = unsafeDowncast(childToken.element, to: AXUIElement.self)
            let parentAXRead = ax.axElement(childAX, attribute: kAXParentAttribute)
            guard let actualParent = parentAXRead.value,
                  actualParent.matches(expectedParent.element),
                  let parentNode = node(actualParent),
                  parentNode.children.complete,
                  parentNode.children.membershipCount(of: childToken.element) == 1,
                  !visitedChain.contains(where: { $0.matches(actualParent.element) }) else {
                return fail("owned scope focused receiver parent chain incomplete or changed")
            }
            let parentAX = unsafeDowncast(actualParent.element, to: AXUIElement.self)
            let parentFrame = actualParent.matches(windowToken.element)
                ? windowFrameBefore : ax.frame(parentAX)
            guard parentNode.role.timely, let parentRole = parentNode.role.value,
                  parentNode.subrole.timely,
                  let parentRect = parentFrame.value, parentFrame.timely,
                  let parentID = identity(parentAX, role: parentRole,
                      subrole: parentNode.subrole.value, frame: parentRect,
                      window: cgWindowBefore.ref, ownerWindowRoot: windowToken),
                  registry.uniqueObjectRef(for: actualParent.element) == parentID else {
                return fail("owned scope ancestor identity could not be assigned in registry")
            }
            ancestorRelations.append(OwnedDocumentAncestorRelationRead(child: childToken,
                parent: actualParent, parentAttribute: parentAXRead,
                parentChildren: parentNode.children, parentPID: parentNode.pid,
                parentObjectRef: parentID, parentRole: parentNode.role))
            if actualParent.matches(windowToken.element) {
                ancestorChainComplete = true
                break
            }
            childToken = actualParent
            visitedChain.append(actualParent)
        }
        guard ancestorChainComplete else { return fail("owned scope receiver ancestry exceeded bound") }

        let chainContains: (MenuRetainedToken) -> Bool = { token in
            visitedChain.contains(where: { $0.matches(token.element) })
        }
        guard !secureNodes.contains(where: { !chainContains($0) }),
              !unknownTextRoleNodes.contains(where: { !chainContains($0) }),
              !secureNodes.contains(where: { !$0.matches(receiverToken.element) && chainContains($0) }),
              !unknownTextRoleNodes.contains(where: { !$0.matches(receiverToken.element) && chainContains($0) }),
              !transientFound else {
            return fail("owned scope window contains secure, unknown text, modal, or transient content")
        }

        let receiverNode = receiverOccurrences[0]
        let receiverFrameBefore = ax.frame(receiverAX)
        guard let receiverFrameValue = receiverFrameBefore.value, receiverFrameBefore.timely,
              let receiverRoleValue = receiverNode.role.value, receiverNode.role.timely,
              receiverNode.subrole.timely,
              let receiverID = identity(receiverAX, role: receiverRoleValue,
                  subrole: receiverNode.subrole.value, frame: receiverFrameValue,
                  window: cgWindowBefore.ref, ownerWindowRoot: windowToken),
              registry.uniqueObjectRef(for: receiverToken.element) == receiverID else {
            return fail("owned scope receiver identity could not be assigned in registry")
        }
        let receiverEnabled = ax.boolean(receiverAX, attribute: kAXEnabledAttribute)
        let receiverFocused = ax.boolean(receiverAX, attribute: kAXFocusedAttribute)
        let receiverSettable = ax.valueIsSettable(receiverAX)
        let receiverTitle = ax.string(receiverAX, attribute: kAXTitleAttribute)
        let receiverDescription = ax.string(receiverAX, attribute: kAXDescriptionAttribute)
        let markedBeforeRead = ax.markedRange(receiverAX)
        let markedBefore = OwnedDocumentMarkedRangeRead(receiver: receiverToken,
            observedMS: unixMilliseconds(), read: markedBeforeRead)

        let receiverFrameAfter = ax.frame(receiverAX)
        let windowFrameAfter = ax.frame(windowAX)
        let documentAfter = ax.documentURL(windowAX)
        let documentAfterMS = unixMilliseconds()
        let windowRoleAfter = ax.string(windowAX, attribute: kAXRoleAttribute)
        let windowSubroleAfter = ax.string(windowAX, attribute: kAXSubroleAttribute)
        let windowModalAfter = ax.boolean(windowAX, attribute: kAXModalAttribute)
        let focusedApplicationAfter = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
        let focusedWindowAfter = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
        let systemReceiverAfter = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
        let applicationReceiverAfter = ax.axElement(application, attribute: kAXFocusedUIElementAttribute)
        let windowsAfter = ax.elements(application, attribute: kAXWindowsAttribute,
                                       maximum: request.nodeLimit)
        let cgWindowsAfter = ownedDocumentTargetWindows(pid: app.pid)
        let markedAfterRead = ax.markedRange(receiverAX)
        let markedAfter = OwnedDocumentMarkedRangeRead(receiver: receiverToken,
            observedMS: unixMilliseconds(), read: markedAfterRead)
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        let observedExecutablePath = executablePath(app.pid)
        let observedBundleID = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
        let processAfter = ProcessStamp.read(pid: app.pid)
        let revisionAfter = observerRevision
        let generationAfter = registry.generation
        let watchGenerationAfter = observerWatchGeneration
        let observerAvailableAfter = observer != nil && applicationObserved && !registrationFailed
        let documentBeforeMatches = documentPathMatch(documentBefore)
        let documentAfterMatches = documentPathMatch(documentAfter)
        let documentBinding = OwnedDocumentPathBindingEvidence(
            before: documentReadEvidence(documentBefore, observedMS: documentBeforeMS,
                                         pathMatches: documentBeforeMatches),
            after: documentReadEvidence(documentAfter, observedMS: documentAfterMS,
                                         pathMatches: documentAfterMatches))
        let documentBindingVerified = documentBeforeMatches && documentAfterMatches
            && documentBefore.value?.isFileURL == true && documentAfter.value?.isFileURL == true
        if privateAXDiagnosticCount < 8 {
            privateAXDiagnosticCount += 1
            writeBoundedAXDiagnostic(OwnedDocumentPathBindingDiagnostic(before: documentBinding.before,
                after: documentBinding.after, verified: documentBindingVerified), maximumBytes: 768)
        }

        let cgWindowAfter = cgWindowsAfter.flatMap { matchAXWindow(windowFrameAfter.value ?? windowFrameValue, windows: $0) }
        let windowsStable = windowsAfter.complete && windowsAfter.elements.count == 1
            && windowsAfter.elements[0].matches(windowToken.element)
        let windowAttributesStable = windowRoleAfter.observation.status == .value
            && windowRoleAfter.timely && windowRoleAfter.value == windowRoleValue
            && windowSubroleAfter.observation.status == .value && windowSubroleAfter.timely
            && windowSubroleAfter.value == windowSubroleValue
            && windowModalAfter.observation.status == .value && windowModalAfter.timely
            && windowModalAfter.value == false
        guard processBefore == registration.process, processAfter == registration.process,
              applicationPID == registration.pid, focusedApplicationBeforePID == registration.pid,
              focusedApplicationAfter.value?.matches(applicationToken.element) == true,
              focusedWindowAfter.value?.matches(windowToken.element) == true,
              systemReceiverAfter.value?.matches(receiverToken.element) == true,
              applicationReceiverAfter.value?.matches(receiverToken.element) == true,
              windowsStable, windowAttributesStable,
              windowFrameBefore.value == windowFrameAfter.value,
              cgWindowAfter?.id == cgWindowBefore.id, cgWindowAfter?.pid == cgWindowBefore.pid,
              cgWindowAfter?.frame == cgWindowBefore.frame,
              documentBindingVerified,
              revisionBefore == revisionAfter, generationBefore == generationAfter,
              watchGenerationBefore == watchGenerationAfter,
              observerAvailableBefore && observerAvailableAfter, !dirty,
              let scopeBoundary = registry.ownedScopeIdentityBoundary(complete: treeComplete),
              let finishedProvenance = scope.provenance(identityBoundary: scopeBoundary,
                  readStartedMS: wallStarted, readFinishedMS: unixMilliseconds()) else {
            return fail("owned scope identity, document, focus, observer, or provenance changed")
        }

        let windowRead = OwnedDocumentReceiverWindowRead(element: windowToken,
            objectRef: rootID, role: windowRole, subrole: windowSubrole, modal: windowModal,
            frameBefore: windowFrameBefore, frameAfter: windowFrameAfter,
            cgWindowsBefore: cgWindowsBefore, cgWindowsAfter: cgWindowsAfter ?? [])
        let receiverRead = OwnedDocumentReceiverElementRead(element: receiverToken,
            objectRef: receiverID, pid: pid(receiverToken), frameBefore: receiverFrameBefore,
            frameAfter: receiverFrameAfter, role: receiverNode.role, subrole: receiverNode.subrole,
            enabled: receiverEnabled, focused: receiverFocused, valueSettable: receiverSettable,
            title: receiverTitle, description: receiverDescription)
        let facts = OwnedDocumentReceiverReadFacts(registration: registration,
            documentBindingVerified: documentBindingVerified, documentBinding: documentBinding,
            provenance: finishedProvenance, nowMS: unixMilliseconds(), ownedScopeReadComplete: treeComplete,
            noModalOrTransient: !transientFound, application: applicationToken,
            applicationPID: applicationPID, systemFocusedApplication: focusedApplicationBefore,
            systemFocusedApplicationPID: focusedApplicationBeforePID,
            applicationFocusedWindowBefore: focusedWindowBefore,
            applicationFocusedWindowAfter: focusedWindowAfter,
            systemFocusedReceiverBefore: systemReceiverBefore,
            systemFocusedReceiverAfter: systemReceiverAfter,
            applicationFocusedReceiverBefore: applicationReceiverBefore,
            applicationFocusedReceiverAfter: applicationReceiverAfter,
            systemFocusedReceiverObjectRef: registry.uniqueObjectRef(for: systemReceiverBefore.value!.element),
            applicationFocusedReceiverObjectRef: registry.uniqueObjectRef(for: applicationReceiverBefore.value!.element),
            actualWindows: windowsBefore, window: windowRead, receiver: receiverRead,
            ancestorRelations: ancestorRelations, ancestorChainComplete: ancestorChainComplete,
            ancestorChainTruncated: false, processBefore: processBefore, processAfter: processAfter,
            observedExecutablePath: observedExecutablePath, observedBundleID: observedBundleID,
            markedRangeBefore: markedBefore, markedRangeAfter: markedAfter,
            observer: OwnedDocumentObserverScopeRead(sameWatch: observerAvailableBefore && observerAvailableAfter
                    && watchGenerationBefore == watchGenerationAfter,
                observerAvailableBefore: observerAvailableBefore, observerAvailableAfter: observerAvailableAfter,
                generationBefore: generationBefore, generationAfter: generationAfter,
                revisionBefore: revisionBefore, revisionAfter: revisionAfter,
                registrations: ownedObserverRegistrations))
        let gateSummary = ownedDocumentProjectionGateSummary(facts)
        let projectedEvidence = projectOwnedDocumentReceiver(facts)
        let projectionGate = ownedDocumentProjectionGate(projectedEvidence)
        if privateAXDiagnosticCount < 8 {
            privateAXDiagnosticCount += 1
            writeBoundedAXDiagnostic(OwnedDocumentProjectionGateDiagnostic(
                sequence: scope.sourceSequence, result: projectionGate, evidence: projectedEvidence,
                gateSummary: gateSummary),
                maximumBytes: 768)
        }
        guard projectionGate == .accepted, var evidence = projectedEvidence else {
            return fail("owned scope projection gate: \(projectionGate.rawValue)")
        }
        // AXValue is read only after the existing source-owned profile gate
        // proves this exact receiver is an eligible plain-text setter.
        if evidence.profile_eligible && uptimeNs() < readDeadline {
            guard receiverToken.matches(receiverAX),
                  registry.uniqueObjectRef(for: receiverToken.element) == receiverID else {
                return fail("owned receiver identity changed before AXValue readback")
            }
            let valueRead = ax.boundedValue(receiverAX)
            let valueReadMS = unixMilliseconds()
            let valueReadback = projectOwnedDocumentValueReadback(
                valueRead,
                receiverObjectRef: receiverID,
                receiverSameCFAsActualObjectRef: receiverToken.matches(receiverAX),
                observedMS: valueReadMS,
                validUntilMS: evidence.provenance.validUntilMS)

            // Recheck the owned scope after the read. A digest from a receiver
            // that moved, changed document, process, focus or observer lifetime
            // is discarded with the rest of this evidence.
            let documentAfterValueRead = ax.documentURL(windowAX)
            let documentAfterValueReadMS = unixMilliseconds()
            let documentAfterValueReadMatches = documentPathMatch(documentAfterValueRead)
            let windowRoleAfterValueRead = ax.string(windowAX, attribute: kAXRoleAttribute)
            let windowSubroleAfterValueRead = ax.string(windowAX, attribute: kAXSubroleAttribute)
            let windowModalAfterValueRead = ax.boolean(windowAX, attribute: kAXModalAttribute)
            let windowFrameAfterValueRead = ax.frame(windowAX)
            let receiverFrameAfterValueRead = ax.frame(receiverAX)
            let receiverRoleAfterValueRead = ax.string(receiverAX, attribute: kAXRoleAttribute)
            let receiverSubroleAfterValueRead = ax.string(receiverAX, attribute: kAXSubroleAttribute)
            let receiverFocusedAfterValueRead = ax.boolean(receiverAX, attribute: kAXFocusedAttribute)
            let receiverEnabledAfterValueRead = ax.boolean(receiverAX, attribute: kAXEnabledAttribute)
            let receiverSettableAfterValueRead = ax.valueIsSettable(receiverAX)
            let markedRangeAfterValueRead = ax.markedRange(receiverAX)
            let markedRangeAfterValueReadMS = unixMilliseconds()
            let focusedApplicationAfterValueRead = ax.axElement(system, attribute: kAXFocusedApplicationAttribute)
            let focusedWindowAfterValueRead = ax.axElement(application, attribute: kAXFocusedWindowAttribute)
            let systemReceiverAfterValueRead = ax.axElement(system, attribute: kAXFocusedUIElementAttribute)
            let applicationReceiverAfterValueRead = ax.axElement(application, attribute: kAXFocusedUIElementAttribute)
            let windowsAfterValueRead = ax.elements(application, attribute: kAXWindowsAttribute,
                                                     maximum: request.nodeLimit)
            let cgWindowsAfterValueRead = ownedDocumentTargetWindows(pid: app.pid)
            _ = CFRunLoopRunInMode(.defaultMode, 0, true)
            let processAfterValueRead = ProcessStamp.read(pid: app.pid)
            let applicationAfterValueRead = NSRunningApplication(processIdentifier: pid_t(app.pid))
            let executableAfterValueRead = executablePath(app.pid)
            let bundleAfterValueRead = applicationAfterValueRead?.bundleIdentifier
            let windowFrameValueAfterRead = windowFrameAfterValueRead.value
            let cgWindowAfterValueRead = cgWindowsAfterValueRead.flatMap {
                matchAXWindow(windowFrameValueAfterRead ?? windowFrameValue, windows: $0)
            }
            let readbackFinishedMS = unixMilliseconds()
            let identityBoundaryAfterValueRead = registry.ownedScopeIdentityBoundary(complete: treeComplete)
            let provenanceAfterValueRead = identityBoundaryAfterValueRead.flatMap {
                scope.provenance(identityBoundary: $0,
                    readStartedMS: wallStarted, readFinishedMS: readbackFinishedMS)
            }
            let receiverRangeBeforeValueRead = evidence.marked_range_before.observation.value
            let receiverRangeAfterValueRead = markedRangeAfterValueRead.value
            let markedRangeStillUnchanged = markedRangeAfterValueRead.observation.status == .value
                && markedRangeAfterValueRead.timely
                && receiverToken.matches(receiverAX)
                && receiverRangeBeforeValueRead?.length == 0
                && receiverRangeAfterValueRead == receiverRangeBeforeValueRead
                && markedRangeAfterValueReadMS >= valueReadMS
                && markedRangeAfterValueReadMS < evidence.provenance.validUntilMS
            let receiverStillEnabled = receiverEnabledAfterValueRead.timely &&
                ((receiverEnabledAfterValueRead.observation.status == .value &&
                  receiverEnabledAfterValueRead.value == true) ||
                 (receiverEnabledAfterValueRead.observation.status == .unsupported &&
                  receiverEnabledAfterValueRead.observation.code == AXError.attributeUnsupported.rawValue))

            guard uptimeNs() < readDeadline,
                  receiverToken.matches(receiverAX),
                  documentAfterValueReadMatches,
                  documentAfterValueRead.value?.isFileURL == true,
                  documentAfterValueReadMS >= valueReadMS,
                  documentAfterValueReadMS < evidence.provenance.validUntilMS,
                  processAfterValueRead == registration.process,
                  applicationAfterValueRead?.isTerminated == false,
                  bundleAfterValueRead == registration.bundleID,
                  executableAfterValueRead == registration.executablePath,
                  windowRoleAfterValueRead.observation.status == .value,
                  windowRoleAfterValueRead.timely, windowRoleAfterValueRead.value == windowRoleValue,
                  windowSubroleAfterValueRead.observation.status == .value,
                  windowSubroleAfterValueRead.timely, windowSubroleAfterValueRead.value == windowSubroleValue,
                  windowModalAfterValueRead.observation.status == .value,
                  windowModalAfterValueRead.timely, windowModalAfterValueRead.value == false,
                  windowFrameAfterValueRead.timely,
                  windowFrameValueAfterRead == windowFrameValue,
                  receiverFrameAfterValueRead.timely,
                  receiverFrameAfterValueRead.value == receiverFrameAfter.value,
                  receiverRoleAfterValueRead.observation.status == .value,
                  receiverRoleAfterValueRead.timely, receiverRoleAfterValueRead.value == kAXTextAreaRole,
                  receiverSubroleAfterValueRead.timely,
                  ownedTextSubroleIsKnownPlain(receiverSubroleAfterValueRead, isCurrentReceiver: true),
                  receiverFocusedAfterValueRead.observation.status == .value,
                  receiverFocusedAfterValueRead.timely, receiverFocusedAfterValueRead.value == true,
                  receiverStillEnabled,
                  receiverSettableAfterValueRead.observation.status == .value,
                  receiverSettableAfterValueRead.timely, receiverSettableAfterValueRead.value == true,
                  markedRangeStillUnchanged,
                  focusedApplicationAfterValueRead.value?.matches(applicationToken.element) == true,
                  focusedApplicationAfterValueRead.timely,
                  focusedWindowAfterValueRead.value?.matches(windowToken.element) == true,
                  focusedWindowAfterValueRead.timely,
                  systemReceiverAfterValueRead.value?.matches(receiverToken.element) == true,
                  systemReceiverAfterValueRead.timely,
                  applicationReceiverAfterValueRead.value?.matches(receiverToken.element) == true,
                  applicationReceiverAfterValueRead.timely,
                  windowsAfterValueRead.complete, windowsAfterValueRead.elements.count == 1,
                  windowsAfterValueRead.elements[0].matches(windowToken.element),
                  cgWindowAfterValueRead?.id == cgWindowBefore.id,
                  cgWindowAfterValueRead?.pid == cgWindowBefore.pid,
                  cgWindowAfterValueRead?.frame == cgWindowBefore.frame,
                  registry.uniqueObjectRef(for: windowToken.element) == rootID,
                  registry.uniqueObjectRef(for: receiverToken.element) == receiverID,
                  registry.generation == generationAfter,
                  identityBoundaryAfterValueRead == scopeBoundary,
                  provenanceAfterValueRead == evidence.provenance,
                  observerRevision == revisionAfter,
                  observerWatchGeneration == watchGenerationAfter,
                  observer != nil, applicationObserved, !registrationFailed, !dirty else {
                return fail("owned scope changed after AXValue readback")
            }
            evidence.value_readback = valueReadback
        }
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        guard observerRevision == revisionAfter, registry.generation == generationAfter,
              observerWatchGeneration == watchGenerationAfter,
              observer != nil, applicationObserved, !registrationFailed, !dirty else {
            return fail("owned scope observer or registry changed before return")
        }
        return finish(evidence: evidence, observerAvailable: true, observerReason: nil)
    }


    func read(frontmostPID: UInt32?, ownedDocumentScope: OwnedDocumentReadScope? = nil,
              ownedUntitledDocumentScope: OwnedUntitledDocumentReadScope? = nil,
              ownedFirstSaveScope: OwnedFirstSaveScope? = nil,
              ownedFirstSaveStage: OwnedFirstSaveStage? = nil,
              ownedFirstSaveSourceSessionID: String? = nil,
              ownedFirstSaveAdmissionWindowID: String? = nil,
              ownedFirstSaveAdmissionIdentityBoundary: SourceIdentityBoundary? = nil,
              ownedFirstSaveSavedDocument: Bool = false,
              backgroundAXOnly: Bool = false) -> AXSessionRead {
        let retryBaseline = scopedWindowCreatedRetryBaseline(
            hasScopedTableRequest: request.table_scope != nil && request.row_popup_scope == nil,
            selectedRoot: previousSelectedRoot, rootProof: previousRootProof)
        let first = readOnce(frontmostPID: frontmostPID, ownedDocumentScope: ownedDocumentScope,
                             ownedUntitledDocumentScope: ownedUntitledDocumentScope,
                             ownedFirstSaveScope: ownedFirstSaveScope,
                             ownedFirstSaveStage: ownedFirstSaveStage,
                             ownedFirstSaveSourceSessionID: ownedFirstSaveSourceSessionID,
                             ownedFirstSaveAdmissionWindowID: ownedFirstSaveAdmissionWindowID,
                             ownedFirstSaveAdmissionIdentityBoundary: ownedFirstSaveAdmissionIdentityBoundary,
                             ownedFirstSaveSavedDocument: ownedFirstSaveSavedDocument,
                             backgroundAXOnly: backgroundAXOnly)
        let retry = shouldRetryScopedWindowCreatedRead(
            hasScopedTableRequest: request.table_scope != nil && request.row_popup_scope == nil,
            hasRetainedSelectedRoot: retryBaseline != nil,
            windowCreatedPending: scopedWindowCreatedRetryRequested,
            alreadyRetried: false,
            rejection: first.read.privacyRejection)
        scopedWindowCreatedRetryRequested = false
        guard retry, let retryBaseline else { return first }
        scopedWindowCreatedExpectedBaseline = retryBaseline
        scopedWindowCreatedRevalidationInProgress = true
        defer {
            scopedWindowCreatedExpectedBaseline = nil
            scopedWindowCreatedRevalidationInProgress = false
            scopedWindowCreatedRetryRequested = false
        }
        let fresh = readOnce(frontmostPID: frontmostPID, ownedDocumentScope: ownedDocumentScope,
                             ownedUntitledDocumentScope: ownedUntitledDocumentScope,
                             ownedFirstSaveScope: ownedFirstSaveScope,
                             ownedFirstSaveStage: ownedFirstSaveStage,
                             ownedFirstSaveSourceSessionID: ownedFirstSaveSourceSessionID,
                             ownedFirstSaveAdmissionWindowID: ownedFirstSaveAdmissionWindowID,
                             ownedFirstSaveAdmissionIdentityBoundary: ownedFirstSaveAdmissionIdentityBoundary,
                             ownedFirstSaveSavedDocument: ownedFirstSaveSavedDocument,
                             backgroundAXOnly: backgroundAXOnly)
        return fresh
    }

    private func readOnce(frontmostPID: UInt32?, ownedDocumentScope: OwnedDocumentReadScope?,
                          ownedUntitledDocumentScope: OwnedUntitledDocumentReadScope?,
                          ownedFirstSaveScope: OwnedFirstSaveScope?,
                          ownedFirstSaveStage: OwnedFirstSaveStage?,
                          ownedFirstSaveSourceSessionID: String?,
                          ownedFirstSaveAdmissionWindowID: String?,
                          ownedFirstSaveAdmissionIdentityBoundary: SourceIdentityBoundary?,
                          ownedFirstSaveSavedDocument: Bool,
                          backgroundAXOnly: Bool) -> AXSessionRead {
        guard let startClock = boundedNativeClockPair() else {
            return closedRead(app: app, reason: "native Source clock pair could not be bounded before AX read")
        }
        let wallStarted = startClock.unixMs
        let start = startClock.uptimeNs
        readDeadline = start + UInt64(min(request.timeout / 2, 750)) * 1_000_000
        if backgroundAXOnly {
            return readBackgroundAXOnly(wallStarted: wallStarted, start: start)
        }
        if ownedFirstSaveSavedDocument {
            guard let ownedUntitledLaunchScope, ownedDocumentRegistration == nil,
                  let ownedUntitledDocumentScope, let ownedFirstSaveScope,
                  ownedFirstSaveStage == nil, let ownedFirstSaveSourceSessionID,
                  activeOwnedFirstSaveScope == ownedFirstSaveScope else {
                return unavailable(reason: "private first-save saved-document Source scope unavailable",
                    privacyRejection: .readUnavailable, wallStarted: wallStarted, start: start)
            }
            return readOwnedFirstSaveSavedDocumentOnly(scope: ownedUntitledDocumentScope,
                launchScope: ownedUntitledLaunchScope, firstSaveScope: ownedFirstSaveScope,
                sourceSessionID: ownedFirstSaveSourceSessionID,
                wallStarted: wallStarted, start: start)
        }
        if let ownedUntitledLaunchScope {
            guard ownedDocumentRegistration == nil, let ownedUntitledDocumentScope else {
                return unavailable(reason: "private untitled Source read scope unavailable",
                    privacyRejection: .readUnavailable, wallStarted: wallStarted, start: start)
            }
            if let stage = ownedFirstSaveStage,
               stage == .setDirectory || stage == .setFilename || stage == .commitSave {
                guard let ownedFirstSaveScope, let ownedFirstSaveSourceSessionID else {
                    return unavailable(reason: "private first-save panel stage Source scope unavailable",
                        privacyRejection: .readUnavailable, wallStarted: wallStarted, start: start)
                }
                return readOwnedFirstSavePanelStageOnly(scope: ownedUntitledDocumentScope,
                    launchScope: ownedUntitledLaunchScope, firstSaveScope: ownedFirstSaveScope,
                    stage: stage, sourceSessionID: ownedFirstSaveSourceSessionID,
                    frontmostPID: frontmostPID, wallStarted: wallStarted, start: start)
            }
            return readOwnedUntitledDocumentScopeOnly(scope: ownedUntitledDocumentScope,
                launchScope: ownedUntitledLaunchScope, frontmostPID: frontmostPID,
                firstSaveScope: ownedFirstSaveScope, firstSaveStage: ownedFirstSaveStage,
                firstSaveSourceSessionID: ownedFirstSaveSourceSessionID,
                firstSaveAdmissionWindowID: ownedFirstSaveAdmissionWindowID,
                firstSaveAdmissionIdentityBoundary: ownedFirstSaveAdmissionIdentityBoundary,
                wallStarted: wallStarted, start: start)
        }
        if ownedUntitledDocumentScope != nil {
            return unavailable(reason: "private untitled Source registration unavailable",
                privacyRejection: .readUnavailable, wallStarted: wallStarted, start: start)
        }
        if let ownedDocumentScope, let ownedDocumentRegistration {
            return readOwnedDocumentScopeOnly(scope: ownedDocumentScope,
                registration: ownedDocumentRegistration, frontmostPID: frontmostPID,
                wallStarted: wallStarted, start: start)
        }
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        guard let process = ProcessStamp.read(pid: app.pid) else {
            return unavailable(reason: "AX target process identity unavailable", menuReason: .processUnavailable,
                privacyRejection: .processUnavailable, wallStarted: wallStarted, start: start)
        }
        guard let boundProcess, process == boundProcess else {
            return unavailable(reason: "AX target process changed; a new session is required", menuReason: .processChanged,
                privacyRejection: .processUnavailable, wallStarted: wallStarted, start: start)
        }
        readInProgress = true
        defer { readInProgress = false }
        let windows = targetWindows(pid: app.pid).map { AXWindowContext(id: $0.id, frame: $0.frame, zIndex: $0.zIndex) }
        let windowInventoryChanged = previousWindows != nil && windows != previousWindows
        let frontmostChanged = previousWindows != nil && previousFrontmost != frontmostPID
        // Only global uncertainty resets the registry generation. Window
        // inventory and active-layer changes are local evidence.
        if dirty || registrationFailed || previousProcess != nil && !continuityVerified
            && (observer != nil || registry.count > 0) {
            invalidate()
        }
        previousProcess = process
        observerReason = nil
        registrationFailed = false
        registry.beginRead()
        ensureObserver()
        guard observerRootAvailable else {
            return unavailable(reason: observerReason ?? "AX application observer root unavailable",
                privacyRejection: .observerRootUnavailable, wallStarted: wallStarted, start: start)
        }
        let beforeNotifications = observerRevision
        let observerHealthyAtTraversalStart = observerRootAvailable
        let createdEventsForTraversal = takePendingWindowCreatedDiagnostics(through: beforeNotifications)
        localNotificationDuringRead = false
        globalNotificationDuringRead = false
        rowPopupExpectedNotificationsDuringRead = 0
        rowPopupSafeTransitionDuringRead = false
        traversalActive = true
        let windowBefore = windowReader.begin(app: app, request: request, process: process, deadline: readDeadline)
        let focusBefore = focusReader.begin(app: app, request: request, process: process, deadline: readDeadline)
        let reader = AXReader(app: app, request: request, identityProvider: { [self] in
            self.identityAssignment($0, role: $1, subrole: $2, frame: $3, window: $4,
                ownerWindowRoot: $5)
        }, deadline: readDeadline, menuRegistry: menuRegistry,
            rowPopupRegistry: rowPopupRegistry, modalRegistry: modalRegistry)
        var read = reader.read(frontmostPID: frontmostPID)
        let rawTraversalComplete = read.structure.complete
        // The initial focus sample is earlier than AXReader construction.
        read = StructureRead(structure: read.structure, started: start, finished: read.finished,
                             secureFrames: read.secureFrames, visiblePrivacy: read.visiblePrivacy,
                             privacyRejection: read.privacyRejection,
                             modalScopedReadEligible: read.modalScopedReadEligible)
        let otherWindowProofs = menuRegistry.prepareOtherWindowProofs(reader: reader, structure: read.structure, process: process)
        let focusContext = focusReader.project(before: focusBefore, reader: reader, structure: read.structure, process: process)
        let windowProjection = windowReader.project(before: windowBefore, reader: reader,
                                                     read: read, process: process)
        let windowContext = windowProjection?.context
        if var rowRevisit = read.structure.row_revisit {
            if let windowContext {
                // The dedicated row census is emitted only with this exact
                // read's independently verified normal-window/process stamp.
                rowRevisit.window = windowContext
                read.structure.row_revisit = rowRevisit
            } else {
                read.structure.row_revisit = nil
            }
        }
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        let finalProcess = ProcessStamp.read(pid: app.pid)
        let finalWindows = targetWindows(pid: app.pid).map {
            AXWindowContext(id: $0.id, frame: $0.frame, zIndex: $0.zIndex)
        }
        traversalActive = false
        if (scopedWindowCreatedRetryRequested || scopedWindowCreatedRevalidationInProgress),
           finalProcess == boundProcess {
            let selectedWindow: WindowInfo? = windowContext.flatMap { context in
                let matches = read.structure.windows.filter { $0.window_id == context.origin_window_id }
                return matches.count == 1 ? matches.first : nil
            }
            let scopedNativeInventoryAudited: Bool
            if let selectedWindow, let coverage = read.visiblePrivacy {
                scopedNativeInventoryAudited = coverage.processID == read.structure.app.pid
                    && coverage.windowID == selectedWindow.window_id
                    && coverage.windowFrame == selectedWindow.frame
                    && scopedNativeWindowInventoryMatchesAuditedAuxiliaries(
                        selectedWindowID: selectedWindow.window_id,
                        selectedWindowFrame: selectedWindow.frame,
                        processID: coverage.processID,
                        nativeWindows: finalWindows,
                        auditedAuxiliaries: coverage.auxiliaryWindows)
            } else {
                scopedNativeInventoryAudited = false
            }
            let sameReadScopedPrivacyEligible = request.table_scope != nil
                && request.row_popup_scope == nil
                && !read.structure.complete
                && read.structure.incomplete_reason == scopedTableRowsOmittedReason
                && localNotificationDuringRead == false
                && globalNotificationDuringRead == false
                && !dirty && observerRootAvailable && reader.rootIdentityVerified
                && observerRevision == beforeNotifications
                && selectedWindow.map({ captureReadPrivacyEligible(read, window: $0) }) == true
                && scopedNativeInventoryAudited
            let retryBaseline = scopedWindowCreatedExpectedBaseline
                ?? scopedWindowCreatedRetryBaseline(
                    hasScopedTableRequest: request.table_scope != nil && request.row_popup_scope == nil,
                    selectedRoot: previousSelectedRoot, rootProof: previousRootProof)
            guard scopedWindowCreatedRootRevalidationAccepts(
                      previous: retryBaseline,
                      currentRoot: windowProjection?.selectedRoot,
                      currentContext: windowContext,
                      sameReadScopedPrivacyEligible: sameReadScopedPrivacyEligible) else {
                return unavailable(reason: "AX target root inventory continuity could not be established",
                    privacyRejection: .rootContinuityChanged, wallStarted: wallStarted, start: start)
            }
        }
        guard axPostReadContextMatches(expectedProcess: boundProcess, actualProcess: finalProcess,
                                       before: windows, after: finalWindows) else {
            menuRegistry.rejectOtherWindowProofPostcheck(otherWindowProofs)
            recordWindowCreatedDiagnostics(
                createdEventsForTraversal,
                reader: reader,
                rawTraversalComplete: rawTraversalComplete,
                observerHealthyAtTraversalStart: observerHealthyAtTraversalStart,
                observerRevisionBefore: beforeNotifications,
                observerRevisionStable: beforeNotifications == observerRevision,
                observerAvailableAfterTraversal: observerRootAvailable,
                observerContinuityVerifiedAfterTraversal: false,
                currentVerifiedSelectedRoot: nil)
            let reason = finalProcess == boundProcess
                ? "AX target window identity or geometry changed during traversal"
                : "AX target process changed or became unavailable during traversal"
            let rejection: ReadPrivacyRejection = finalProcess == nil || finalProcess != boundProcess
                ? .processUnavailable : .scopeBoundaryChanged
            return unavailable(reason: reason,
                menuReason: finalProcess == boundProcess ? .traversalWindowsChanged : .processChanged,
                privacyRejection: rejection, wallStarted: wallStarted, start: start)
        }
        let observerAvailable = observerRootAvailable
        let expectedObserverRevision = beforeNotifications.addingReportingOverflow(
            rowPopupExpectedNotificationsDuringRead)
        let observerStableDuringRead = !expectedObserverRevision.overflow
            && expectedObserverRevision.partialValue == observerRevision
        guard observerAvailable, reader.rootIdentityVerified, !dirty,
              !globalNotificationDuringRead else {
            menuRegistry.rejectOtherWindowProofPostcheck(otherWindowProofs)
            recordWindowCreatedDiagnostics(
                createdEventsForTraversal, reader: reader,
                rawTraversalComplete: rawTraversalComplete,
                observerHealthyAtTraversalStart: observerHealthyAtTraversalStart,
                observerRevisionBefore: beforeNotifications,
                observerRevisionStable: observerStableDuringRead,
                observerAvailableAfterTraversal: observerAvailable,
                observerContinuityVerifiedAfterTraversal: false,
                currentVerifiedSelectedRoot: nil)
            let reason = !observerAvailable
                ? observerReason ?? "AX application observer root became unavailable"
                : "AX target root inventory continuity could not be established"
            let rejection: ReadPrivacyRejection = !observerAvailable
                ? .observerRootUnavailable
                : globalNotificationDuringRead ? .notificationDuringRead : .rootContinuityChanged
            return unavailable(reason: reason, privacyRejection: rejection, wallStarted: wallStarted, start: start)
        }
        let tree = zip(read.structure.objects, reader.observedElements).map {
            TreeContext($0.0, observed: $0.1)
        }
        let content = read.structure.objects.map(ContentContext.init)
        let treeStable = unchangedAXTreeBaseline(previous: previousTree, previousLayer: previousLayer,
                                                 current: tree, currentLayer: read.structure.active_layer)
        let contentStable = previousContent == nil || previousContent == content
        let localEventDuringRead = localNotificationDuringRead || !observerStableDuringRead
        if localEventDuringRead {
            read.visiblePrivacy = nil
            read.privacyRejection = .notificationDuringRead
            read.structure.complete = false
            read.structure.incomplete_reason = read.structure.incomplete_reason
                ?? "a mapped AX object changed during traversal"
            read.structure.objects.removeAll(keepingCapacity: false)
            read.structure.table_viewports.removeAll(keepingCapacity: false)
            read.structure.row_popup_edit = nil
            read.structure.row_revisit = nil
            read.structure.modal_context = nil
            read.structure.modal_completion_context = nil
            read.structure.modal_parent_activation_context = nil
            modalRegistry?.invalidate()
            if !rowPopupSafeTransitionDuringRead { rowPopupRegistry?.invalidate() }
            read.structure.menu_anchors = []; read.structure.menu_context = nil
            read.structure.focus_context = nil; read.structure.window_context = nil
        }
        if let modalScope = request.modal_scope {
            let expectedWatch = request.watchScope
            let expectedProcess = KernelProcessIdentity(pid: app.pid,
                start_seconds: boundProcess.seconds, start_micros: boundProcess.micros)
            let context = read.structure.modal_context
            let completion = read.structure.modal_completion_context
            let activation = read.structure.modal_parent_activation_context
            let contextMatches = context.map {
                $0.allowed_scope == modalScope && $0.source_session_id == expectedWatch?.watchID
                    && $0.session_epoch == expectedWatch?.sessionEpoch
                    && $0.process == expectedProcess
            } ?? false
            let completionMatches = completion.map {
                $0.allowed_scope == modalScope && $0.source_session_id == expectedWatch?.watchID
                    && $0.session_epoch == expectedWatch?.sessionEpoch
                    && $0.process == expectedProcess
            } ?? false
            let activationMatches = activation.map {
                $0.allowed_scope == modalScope && $0.source_session_id == expectedWatch?.watchID
                    && $0.session_epoch == expectedWatch?.sessionEpoch
                    && $0.process == expectedProcess
            } ?? false
            let stableScopedRead = read.modalScopedReadEligible && !localEventDuringRead
                && !globalNotificationDuringRead && !dirty && observerAvailable
                && reader.rootIdentityVerified && finalProcess == boundProcess
                && expectedWatch != nil
                && read.structure.complete == false
                && read.structure.window_context == nil && read.structure.focus_context == nil
                && read.structure.background_window_context == nil
                && read.structure.menu_context == nil && read.structure.menu_anchors.isEmpty
                && read.structure.table_scope_search == nil && read.structure.table_viewports.isEmpty
                && read.structure.row_popup_edit == nil
                && read.structure.owned_document_evidence == nil
            let foregroundModalRead = stableScopedRead && frontmostPID == app.pid
                && activation == nil && (contextMatches || completionMatches)
            let activationObjectsAreStructuralOnly: Bool = {
                guard let activation,
                      read.structure.active_layer == nil,
                      read.structure.objects.count == 2,
                      let parent = read.structure.objects.first(where: {
                          $0.instance_ref == activation.parent.instance_ref
                      }),
                      let sheet = read.structure.objects.first(where: {
                          $0.instance_ref == activation.sheet.instance_ref
                      }) else { return false }
                return parent.role == kAXWindowRole
                    && parent.subrole == kAXStandardWindowSubrole
                    && parent.parent == nil
                    && parent.window_id == activation.parent.window_id
                    && parent.frame == activation.parent.frame
                    && parent.in_view && !parent.focused && !parent.secure
                    && !parent.enabled
                    && parent.title == nil && parent.description == nil
                    && parent.value == nil && parent.actions.isEmpty
                    && parent.ax_action_names == nil && parent.group == nil
                    && sheet.role == kAXSheetRole
                    && sheet.parent == activation.parent.instance_ref
                    && sheet.window_id == activation.sheet.window_id
                    && sheet.frame == activation.sheet.frame
                    && sheet.in_view && !sheet.focused && !sheet.secure
                    && !sheet.enabled
                    && sheet.title == nil && sheet.description == nil
                    && sheet.value == nil && sheet.actions.isEmpty
                    && sheet.ax_action_names == nil && sheet.group == nil
                    && read.structure.objects.allSatisfy {
                        !$0.secure && $0.value == nil && $0.actions.isEmpty
                            && $0.ax_action_names == nil && $0.group == nil
                    }
            }()
            let externalFocusMatches: Bool = {
                guard let frontmostPID, frontmostPID != app.pid,
                      case .known(let focusedApp) = read.structure.global_focus.app,
                      focusedApp.pid == frontmostPID,
                      focusedApp.pid != app.pid,
                      focusedApp.bundle_id != app.bundle_id else { return false }
                return true
            }()
            let inactiveActivationRead = stableScopedRead && externalFocusMatches
                && activationMatches && context == nil && completion == nil
                && activationObjectsAreStructuralOnly
            if !foregroundModalRead && !inactiveActivationRead {
                read.structure.modal_context = nil
                read.structure.modal_completion_context = nil
                read.structure.modal_parent_activation_context = nil
                read.modalScopedReadEligible = false
                modalRegistry?.invalidate()
            } else if inactiveActivationRead {
                // An inactive certificate has no action authority. Retire
                // menu/sheet continuity so only a later active same-watch
                // read can establish an input proof or completion baseline.
                modalRegistry?.invalidate()
                read.structure.window_context = nil
                read.structure.focus_context = nil
                read.structure.background_window_context = nil
                read.structure.menu_context = nil
                read.structure.menu_anchors = []
            } else {
                // A modal proof is independent of generic window/focus/menu
                // contexts. Keep the admitted sheet projection and suppress
                // any incidental generic projection from the same read.
                read.structure.window_context = nil
                read.structure.focus_context = nil
                read.structure.background_window_context = nil
                read.structure.menu_context = nil
                read.structure.menu_anchors = []
            }
        }
        if !read.structure.complete {
            menuRegistry.rejectOtherWindowProofPostcheck(otherWindowProofs)
            read.structure.menu_anchors = []; read.structure.menu_context = nil
            read.structure.focus_context = nil; read.structure.window_context = nil
            if request.modal_scope == nil, let windowContext,
               let window = read.structure.windows.first(where: { $0.window_id == windowContext.origin_window_id }),
               captureReadPrivacyEligible(read, window: window) {
                read.structure.window_context = windowContext
                if let selectedRoot = windowProjection?.selectedRoot {
                    // This is private capture-root continuity only. A partial
                    // structure can seed it because its same-read visible
                    // privacy certificate binds the selected main AX window;
                    // generic structure completeness remains false.
                    previousRootProof = AXRootWindowProof(windowContext)
                    previousSelectedRoot = selectedRoot
                }
            }
        } else {
            if previousTree != nil && (!treeStable || !contentStable || windowInventoryChanged || frontmostChanged) {
                treeRevision += 1
            }
            previousTree = tree
            previousContent = content
            previousLayer = read.structure.active_layer
            previousWindows = windows
            previousFrontmost = frontmostPID
            registry.prune(to: reader.observedElements.map(\.element))
            contentDirty = false
            read.structure.focus_context = focusContext
            read.structure.window_context = windowContext
            menuRegistry.retainCompleteReadDiagnostics(reader: reader, structure: read.structure)
            menuRegistry.commitOtherWindowProofs(otherWindowProofs, reader: reader, structure: read.structure)
            previousRootProof = AXRootWindowProof(windowContext)
            previousSelectedRoot = windowProjection?.selectedRoot
        }
        continuityVerified = true
        read.structure.observer_coverage = ObserverCoverage.project(
            objects: read.structure.objects, rootAvailable: observerAvailable,
            failures: observerCoverageFailures(for: reader, objects: read.structure.objects))
        recordWindowCreatedDiagnostics(
            createdEventsForTraversal,
            reader: reader,
            rawTraversalComplete: rawTraversalComplete,
            observerHealthyAtTraversalStart: observerHealthyAtTraversalStart,
            observerRevisionBefore: beforeNotifications,
            observerRevisionStable: observerStableDuringRead,
            observerAvailableAfterTraversal: observerAvailable,
            observerContinuityVerifiedAfterTraversal: continuityVerified,
            currentVerifiedSelectedRoot: request.modal_scope == nil
                && read.structure.window_context != nil
                ? windowProjection?.selectedRoot : nil)
        guard let finishClock = boundedNativeClockPair(),
              finishClock.uptimeNs >= start, finishClock.unixMs >= wallStarted else {
            return unavailable(reason: "native Source clock pair could not be bounded after AX read",
                privacyRejection: .readUnavailable, wallStarted: wallStarted, start: start)
        }
        let finishedNs = finishClock.uptimeNs
        let wallFinished = finishClock.unixMs
        let identityBoundary = registry.identityBoundary(globalRootVerified: continuityVerified)
        let captureRootContinuous = observeCaptureRootContinuity(
            selectedRoot: windowProjection?.selectedRoot,
            qualifies: read.structure.window_context != nil,
            baseline: &captureRootBaseline,
            replacementLatched: &captureRootReplacementLatched)
        read = finishAXSessionStructureRead(read, finishedNs: finishedNs)
        return AXSessionRead(read: read, tree_revision: treeRevision, observer_revision: observerRevision,
                             observer_available: observerAvailable, observer_reason: observerReason,
                             started_unix_ms: wallStarted, finished_unix_ms: wallFinished,
                             identity_boundary: identityBoundary,
                             owned_document_evidence: nil,
                             captureRootContinuous: captureRootContinuous)
    }

    private func readBackgroundAXOnly(wallStarted: UInt64, start: UInt64) -> AXSessionRead {
        guard request.background_target != nil, ownedDocumentRegistration == nil,
              ownedUntitledLaunchScope == nil else {
            return unavailable(reason: "background AX-only scope is unavailable",
                privacyRejection: .readUnavailable, wallStarted: wallStarted, start: start)
        }
        _ = CFRunLoopRunInMode(.defaultMode, 0, true)
        guard let process = ProcessStamp.read(pid: app.pid) else {
            return unavailable(reason: "background AX target process identity unavailable",
                menuReason: .processUnavailable, privacyRejection: .processUnavailable,
                wallStarted: wallStarted, start: start)
        }
        guard let boundProcess, process == boundProcess else {
            return unavailable(reason: "background AX target process changed; a new watch is required",
                menuReason: .processChanged, privacyRejection: .processUnavailable,
                wallStarted: wallStarted, start: start)
        }
        guard let targetReader = backgroundWindowReader else {
            return unavailable(reason: "background AX target process/window registration is invalid",
                privacyRejection: .scopeBoundaryChanged, wallStarted: wallStarted, start: start)
        }
        let targetBefore = targetReader.read(deadline: readDeadline)
        guard targetBefore.status == .visible, let beforeContext = targetBefore.context else {
            return unavailable(reason: "background AX target context unavailable: \(targetBefore.failure?.rawValue ?? targetBefore.status.rawValue)",
                privacyRejection: .scopeBoundaryChanged, wallStarted: wallStarted, start: start)
        }
        if dirty || registrationFailed || previousProcess != nil && !continuityVerified
            && (observer != nil || registry.count > 0) {
            invalidate()
        }
        previousProcess = process
        observerReason = nil
        registrationFailed = false
        registry.beginRead()
        ensureObserver()
        guard observerRootAvailable else {
            return unavailable(reason: observerReason ?? "background AX application observer root unavailable",
                privacyRejection: .observerRootUnavailable, wallStarted: wallStarted, start: start)
        }
        let beforeNotifications = observerRevision
        localNotificationDuringRead = false
        globalNotificationDuringRead = false
        traversalActive = true
        let reader = AXReader(app: app, request: request, identityProvider: { [self] in
            self.identityAssignment($0, role: $1, subrole: $2, frame: $3, window: $4,
                ownerWindowRoot: $5)
        }, deadline: readDeadline, menuRegistry: menuRegistry)
        var read = reader.read(frontmostPID: nil)
        read = StructureRead(structure: read.structure, started: start, finished: read.finished,
            secureFrames: read.secureFrames, visiblePrivacy: read.visiblePrivacy,
            privacyRejection: read.privacyRejection)
        let actionNamesComplete = captureActualAXActionNames(reader: reader, structure: &read.structure)
        let targetAfter = targetReader.read(deadline: readDeadline)
        let finalProcess = ProcessStamp.read(pid: app.pid)
        traversalActive = false
        let notificationsStable = beforeNotifications == observerRevision
        let observerAvailable = observerRootAvailable
        guard finalProcess == boundProcess,
              targetAfter.status == .visible, let afterContext = targetAfter.context,
              beforeContext == afterContext,
              reader.actualAXWindowRoots.count == 1,
              targetReader.matchesRetainedRoot(reader.actualAXWindowRoots[0].element),
              reader.rootIdentityVerified,
              observerAvailable, !dirty, !globalNotificationDuringRead,
              !localNotificationDuringRead, notificationsStable,
              uptimeNs() < readDeadline else {
            let reason = finalProcess != boundProcess
                ? "background AX target process changed during traversal"
                : targetAfter.failure.map { "background AX target changed during traversal: \($0.rawValue)" }
                    ?? "background AX root, observer or read boundary changed during traversal"
            return unavailable(reason: reason, privacyRejection: .scopeBoundaryChanged,
                wallStarted: wallStarted, start: start)
        }
        guard !reader.modalFound, !reader.unsupportedModalFound,
              !reader.transientMenuFound, read.structure.menu_context == nil,
              read.structure.menu_anchors.isEmpty,
              read.secureFrames.isEmpty,
              !read.structure.objects.contains(where: { $0.secure }) else {
            return unavailable(reason: "background AX tree contains a modal, menu or sensitive boundary",
                privacyRejection: .modalOrMenuUnresolved, wallStarted: wallStarted, start: start)
        }
        guard actionNamesComplete else {
            return unavailable(reason: "background AX action-name inventory is incomplete",
                privacyRejection: .scopeBoundaryChanged, wallStarted: wallStarted, start: start)
        }
        let targetWindowMatches = read.structure.windows.count == 1
            && read.structure.windows[0].window_id == beforeContext.window_id
            && read.structure.windows[0].frame == beforeContext.frame
            && read.structure.windows[0].kind == "window"
            && !read.structure.windows[0].modal
            && read.structure.windows[0].owner_bundle_id == app.bundle_id
        let targetContext = read.structure.complete && targetWindowMatches
            && read.structure.active_layer == nil ? afterContext : nil
        if targetContext == nil {
            read.structure.complete = false
            read.structure.incomplete_reason = read.structure.incomplete_reason
                ?? "background AX target window did not match the complete tree"
            read.structure.active_layer = nil
        }
        let tree = zip(read.structure.objects, reader.observedElements).map {
            TreeContext($0.0, observed: $0.1)
        }
        let content = read.structure.objects.map(ContentContext.init)
        let treeStable = unchangedAXTreeBaseline(previous: previousTree, previousLayer: nil,
            current: tree, currentLayer: nil)
        let contentStable = previousContent == nil || previousContent == content
        if read.structure.complete {
            if previousTree != nil && (!treeStable || !contentStable) { treeRevision += 1 }
            previousTree = tree
            previousContent = content
            previousLayer = nil
            registry.prune(to: reader.observedElements.map(\.element))
            contentDirty = false
        }
        continuityVerified = true
        read.structure.observer_coverage = ObserverCoverage.project(objects: read.structure.objects,
            rootAvailable: observerAvailable,
            failures: observerCoverageFailures(for: reader, objects: read.structure.objects))
        guard let finishClock = boundedNativeClockPair(),
              finishClock.uptimeNs >= start, finishClock.unixMs >= wallStarted else {
            return unavailable(reason: "native Source clock pair could not be bounded after background AX read",
                wallStarted: wallStarted, start: start)
        }
        let finishedNs = finishClock.uptimeNs
        let finishedWall = finishClock.unixMs
        let identityBoundary = registry.identityBoundary(globalRootVerified: true)
        read = finishAXSessionStructureRead(read, finishedNs: finishedNs)
        return AXSessionRead(read: read, tree_revision: treeRevision,
            observer_revision: observerRevision, observer_available: observerAvailable,
            observer_reason: observerReason, started_unix_ms: wallStarted,
            finished_unix_ms: finishedWall, identity_boundary: identityBoundary,
            backgroundWindowContext: targetContext)
    }

    private func captureActualAXActionNames(reader: AXReader, structure: inout Structure) -> Bool {
        guard reader.observedElements.count == structure.objects.count else { return false }
        for index in reader.observedElements.indices {
            let element = reader.observedElements[index].element
            guard uptimeNs() < readDeadline, reader.beforeQuery(element),
                  uptimeNs() < readDeadline else { return false }
            var rawNames: CFArray?
            let result = AXUIElementCopyActionNames(element, &rawNames)
            guard uptimeNs() < readDeadline, result == .success, let rawNames,
                  CFGetTypeID(rawNames) == CFArrayGetTypeID(),
                  let names = rawNames as? [String], validBackgroundAXActionNames(names) else { return false }
            structure.objects[index].ax_action_names = names
        }
        return uptimeNs() < readDeadline
    }

    func unavailable(reason: String, menuReason: MenuAnchorDiagnosticCondition = .readUnavailable,
                     privacyRejection: ReadPrivacyRejection = .readUnavailable,
                     wallStarted: UInt64, start: UInt64) -> AXSessionRead {
        menuRegistry.invalidateAll(reason: menuReason)
        rowPopupRegistry?.invalidate()
        invalidate()
        continuityVerified = false
        var structure = Structure(app: app)
        structure.incomplete_reason = reason
        let clock = boundedNativeClockPair().flatMap {
            $0.uptimeNs >= start && $0.unixMs >= wallStarted ? $0 : nil
        }
        return AXSessionRead(read: StructureRead(structure: structure, started: start,
                                                finished: clock?.uptimeNs ?? start, secureFrames: [],
                                                privacyRejection: privacyRejection),
                             tree_revision: treeRevision, observer_revision: observerRevision,
                             observer_available: false, observer_reason: reason,
                             started_unix_ms: wallStarted,
                             finished_unix_ms: clock?.unixMs ?? wallStarted,
                             clock_pair_valid: clock != nil)
    }

    func close() {
        menuRegistry.invalidateAll(reason: .sessionClosed)
        rowPopupRegistry?.invalidate()
        modalRegistry?.invalidate()
        disposeObserver()
        registry.invalidate()
        previousSelectedRoot = nil
        scopedWindowCreatedExpectedBaseline = nil
        scopedWindowCreatedRetryRequested = false
        scopedWindowCreatedRevalidationInProgress = false
        captureRootBaseline = nil
        captureRootReplacementLatched = false
        pendingWindowCreatedDiagnostics.removeAll(keepingCapacity: false)
    }
}
