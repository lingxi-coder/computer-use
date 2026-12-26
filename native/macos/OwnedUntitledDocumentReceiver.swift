import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import os

enum OwnedUntitledDocumentReceiverProfile: String, Encodable, Sendable {
    case ownedUntitledTextEditReceiverV1 = "owned_untitled_text_edit_receiver_v1"
}

/// The wire enum intentionally has no value case, so a document URL can never
/// be bound or serialized by this path.
enum OwnedUntitledDocumentAXDocumentStatus: Encodable, Sendable, Equatable {
    case noValue(code: Int32)
    case unsupported(code: Int32)

    private enum CodingKeys: String, CodingKey { case status, code }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .noValue(let code):
            try values.encode("no_value", forKey: .status)
            try values.encode(code, forKey: .code)
        case .unsupported(let code):
            try values.encode("unsupported", forKey: .status)
            try values.encode(code, forKey: .code)
        }
    }
}

struct OwnedUntitledDocumentAXDocumentRead: Encodable, Sendable, Equatable {
    let status: OwnedUntitledDocumentAXDocumentStatus
    let observed_ms: UInt64
    let timely: Bool
}

struct OwnedUntitledDocumentAXDocumentEvidence: Encodable, Sendable {
    let before: OwnedUntitledDocumentAXDocumentRead
    let after: OwnedUntitledDocumentAXDocumentRead
}

struct OwnedUntitledDocumentReadScope: Sendable, Equatable {
    let snapshotID: String
    let sourceSequence: UInt64
    let observedMS: UInt64
    let validUntilMS: UInt64
    let clockDomain: String

    func provenance(identityBoundary: SourceIdentityBoundary?, readStartedMS: UInt64,
                    readFinishedMS: UInt64) -> OwnedDocumentReceiverProvenance? {
        let (twoSecondBound, boundOverflow) = observedMS.addingReportingOverflow(2_000)
        guard let identityBoundary,
              ownedUntitledValidReference(snapshotID), sourceSequence > 0,
              observedMS > 0, observedMS <= readStartedMS,
              readStartedMS <= readFinishedMS, readFinishedMS < validUntilMS,
              !boundOverflow, validUntilMS <= twoSecondBound,
              ownedUntitledValidReference(clockDomain), clockDomain.utf8.count <= 128 else {
            return nil
        }
        return OwnedDocumentReceiverProvenance(identityBoundary: identityBoundary,
            snapshotID: snapshotID, sourceSequence: sourceSequence, observedMS: observedMS,
            validUntilMS: validUntilMS, clockDomain: clockDomain)
    }
}

/// A value-only witness for the current, still-unsaved TextEdit document.
/// This schema is deliberately separate from file-backed receiver evidence.
struct OwnedUntitledDocumentReceiverEvidence: Encodable, Sendable {
    let registration_id: String
    let task_id: String
    let profile: OwnedUntitledDocumentReceiverProfile
    let provenance: OwnedDocumentReceiverProvenance
    let process: OwnedDocumentProcessIdentity
    let window_id: String
    let window_object_ref: String
    let window_frame: Rect
    let actual_object_ref: String
    let receiver_frame: Rect
    let application_focused_object_ref: String
    let system_focused_object_ref: String
    let ancestry: [OwnedDocumentReceiverAncestryNode]
    let owned_window_count: UInt32
    let eligible_receiver_count: UInt32
    let scope_complete: Bool
    let profile_eligible: Bool
    let marked_range_stable_unmarked: Bool
    let observer_state: OwnedDocumentObserverState
    let secure: Bool
    let ax_document: OwnedUntitledDocumentAXDocumentEvidence
    let role: OwnedDocumentProperty<String>
    let subrole: OwnedDocumentProperty<String>
    let enabled: OwnedDocumentProperty<Bool>
    let focused: OwnedDocumentProperty<Bool>
    let value_settable: OwnedDocumentProperty<Bool>
    let marked_range_before: OwnedDocumentMarkedRangeEvidence
    let marked_range_after: OwnedDocumentMarkedRangeEvidence
}

struct OwnedUntitledDocumentCensusNode {
    let element: MenuRetainedToken
    let parent: MenuRetainedToken?
    let role: OwnedDocumentAXRead<String>
    let subrole: OwnedDocumentAXRead<String>
    let modal: OwnedDocumentAXRead<Bool>
    let pid: UInt32?
    let children: OwnedDocumentAXElementArrayRead
    let enabled: OwnedDocumentAXRead<Bool>?
    let valueSettable: OwnedDocumentAXRead<Bool>?
}

func ownedUntitledAXDocumentRead(_ read: OwnedDocumentAXRead<Bool>, observedMS: UInt64)
    -> OwnedUntitledDocumentAXDocumentRead? {
    guard observedMS > 0, read.timely, read.cfTypeID == nil else { return nil }
    switch read.observation.status {
    case .noValue where read.observation.code == AXError.noValue.rawValue:
        return OwnedUntitledDocumentAXDocumentRead(
            status: .noValue(code: AXError.noValue.rawValue), observed_ms: observedMS, timely: true)
    case .unsupported where read.observation.code == AXError.attributeUnsupported.rawValue:
        return OwnedUntitledDocumentAXDocumentRead(
            status: .unsupported(code: AXError.attributeUnsupported.rawValue),
            observed_ms: observedMS, timely: true)
    default:
        // In particular, API success is not decoded: an AXDocument URL is
        // positive evidence that this is no longer an untitled document.
        return nil
    }
}

func ownedUntitledReceiverCandidate(
    role: OwnedDocumentAXRead<String>,
    subrole: OwnedDocumentAXRead<String>,
    enabled: OwnedDocumentAXRead<Bool>,
    valueSettable: OwnedDocumentAXRead<Bool>
) -> Bool? {
    guard role.timely, role.observation.status == .value, let roleValue = role.value,
          subrole.timely, enabled.timely, valueSettable.timely else { return nil }
    guard roleValue == kAXTextAreaRole else { return false }
    let subroleIsPlain: Bool
    switch subrole.observation.status {
    case .value: subroleIsPlain = subrole.value == ""
    case .unsupported: subroleIsPlain = subrole.observation.code == AXError.attributeUnsupported.rawValue
    default: return nil
    }
    let enabledIsEligible: Bool
    switch enabled.observation.status {
    case .value: enabledIsEligible = enabled.value == true
    case .unsupported: enabledIsEligible = enabled.observation.code == AXError.attributeUnsupported.rawValue
    default: return nil
    }
    switch valueSettable.observation.status {
    case .value: return subroleIsPlain && enabledIsEligible && valueSettable.value == true
    case .unsupported, .noValue: return false
    default: return nil
    }
}

func ownedUntitledValidReference(_ value: String) -> Bool {
    !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && value.utf8.count <= 256
        && !value.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
}

func ownedUntitledBoundedFrame(_ frame: Rect) -> Bool {
    frame.valid && frame.width > 0 && frame.height > 0
        && [frame.x, frame.y, frame.width, frame.height].allSatisfy { abs($0) <= 100_000 }
}

func ownedUntitledPartialStructure(app: AppIdentity) -> Structure {
    var structure = Structure(app: app)
    structure.global_focus = GlobalFocusObservation()
    structure.identity_boundary = nil
    structure.windows = []
    structure.active_layer = nil
    structure.complete = false
    structure.incomplete_reason = "generic AX Structure was not observed in untitled-document mode"
    structure.objects = []
    structure.observer_coverage = .unavailable
    structure.table_viewports = []
    structure.table_scope_search = nil
    structure.row_popup_edit = nil
    structure.row_revisit = nil
    structure.modal_context = nil
    structure.modal_completion_context = nil
    structure.modal_parent_activation_context = nil
    structure.menu_anchors = []
    structure.menu_context = nil
    structure.focus_context = nil
    structure.window_context = nil
    structure.background_window_context = nil
    structure.owned_document_evidence = nil
    structure.owned_untitled_document_evidence = nil
    return structure
}

func runOwnedUntitledDocumentReceiverTests() throws -> [String] {
    func read(error: AXError) -> OwnedDocumentAXRead<Bool> {
        projectOwnedDocumentAttribute(errorCode: error.rawValue, actualCFTypeID: nil,
            expectedCFTypeID: CFURLGetTypeID(), decodedValue: Optional<Bool>.none,
            attempted: true, returnedLate: false)
    }

    let absent = ownedUntitledAXDocumentRead(read(error: .noValue), observedMS: 105)
    let unsupported = ownedUntitledAXDocumentRead(read(error: .attributeUnsupported), observedMS: 106)
    try requireTest(absent?.observed_ms == 105 && absent?.timely == true,
                    "untitled AXDocument records timely explicit no-value")
    try requireTest(unsupported?.observed_ms == 106 && unsupported?.timely == true,
                    "untitled AXDocument accepts only explicit unsupported")
    let documentPresent = projectOwnedDocumentAttribute(errorCode: AXError.success.rawValue,
        actualCFTypeID: CFURLGetTypeID(), expectedCFTypeID: CFURLGetTypeID(),
        decodedValue: Optional<Bool>.none, attempted: true, returnedLate: false)
    let contradictoryAbsence = projectOwnedDocumentAttribute(errorCode: AXError.noValue.rawValue,
        actualCFTypeID: CFURLGetTypeID(), expectedCFTypeID: CFURLGetTypeID(),
        decodedValue: Optional<Bool>.none, attempted: true, returnedLate: false)
    try requireTest(ownedUntitledAXDocumentRead(documentPresent, observedMS: 107) == nil,
                    "untitled AXDocument never accepts or decodes a present URL")
    try requireTest(ownedUntitledAXDocumentRead(contradictoryAbsence, observedMS: 108) == nil,
                    "untitled AXDocument rejects absence status with a contradictory CF value")
    try requireTest(ownedUntitledAXDocumentRead(read(error: .noValue), observedMS: 0) == nil
                    && ownedUntitledAXDocumentRead(read(error: .noValue).withLateReturn(), observedMS: 108) == nil,
                    "untitled AXDocument rejects untimed observations")

    func stringRead(_ value: String) -> OwnedDocumentAXRead<String> {
        projectOwnedDocumentAttribute(errorCode: AXError.success.rawValue,
            actualCFTypeID: CFStringGetTypeID(), expectedCFTypeID: CFStringGetTypeID(),
            decodedValue: Optional(value), attempted: true, returnedLate: false)
    }
    func boolRead(_ value: Bool) -> OwnedDocumentAXRead<Bool> {
        projectOwnedDocumentAttribute(errorCode: AXError.success.rawValue,
            actualCFTypeID: CFBooleanGetTypeID(), expectedCFTypeID: CFBooleanGetTypeID(),
            decodedValue: Optional(value), attempted: true, returnedLate: false)
    }
    let eligibleTextArea = ownedUntitledReceiverCandidate(role: stringRead(kAXTextAreaRole),
        subrole: stringRead(""), enabled: boolRead(true), valueSettable: boolRead(true))
    let disabledTextArea = ownedUntitledReceiverCandidate(role: stringRead(kAXTextAreaRole),
        subrole: stringRead(""), enabled: boolRead(false), valueSettable: boolRead(true))
    let nonReceiver = ownedUntitledReceiverCandidate(role: stringRead(kAXTextFieldRole),
        subrole: stringRead(""), enabled: boolRead(true), valueSettable: boolRead(true))
    try requireTest(eligibleTextArea == true && disabledTextArea == false && nonReceiver == false,
                    "untitled candidate count uses actual role, subrole, enabled and settable facts")
    try requireTest(ownedUntitledBoundedFrame(Rect(CGRect(x: -1200, y: 40, width: 800, height: 600)))
                    && !ownedUntitledBoundedFrame(Rect(CGRect(x: 0, y: 0, width: 200_000, height: 600))),
                    "untitled window geometry matches the bounded Source contract")
    let partialStructure = ownedUntitledPartialStructure(
        app: AppIdentity(bundle_id: "com.apple.TextEdit", name: "TextEdit", pid: 42))
    let globalFocusUnavailable: Bool
    if case .unavailable = partialStructure.global_focus.app,
       case .unavailable = partialStructure.global_focus.window_id {
        globalFocusUnavailable = true
    } else {
        globalFocusUnavailable = false
    }
    let structureIsPartial: Bool = !partialStructure.complete
        && partialStructure.identity_boundary == nil
        && partialStructure.incomplete_reason != nil
    let genericTreeIsEmpty: Bool = partialStructure.windows.isEmpty
        && partialStructure.active_layer == nil
        && partialStructure.objects.isEmpty
        && partialStructure.observer_coverage.state == .unavailable
        && partialStructure.table_viewports.isEmpty
    let scopedContextsAreAbsent: Bool = partialStructure.table_scope_search == nil
        && partialStructure.row_popup_edit == nil
        && partialStructure.row_revisit == nil
        && partialStructure.modal_context == nil
        && partialStructure.modal_completion_context == nil
        && partialStructure.modal_parent_activation_context == nil
        && partialStructure.menu_anchors.isEmpty
        && partialStructure.menu_context == nil
    let focusAndOwnedEvidenceAreAbsent: Bool = partialStructure.focus_context == nil
        && partialStructure.window_context == nil
        && partialStructure.background_window_context == nil
        && partialStructure.owned_document_evidence == nil
        && partialStructure.owned_untitled_document_evidence == nil
        && globalFocusUnavailable
    try requireTest(structureIsPartial && genericTreeIsEmpty && scopedContextsAreAbsent
                    && focusAndOwnedEvidenceAreAbsent,
                    "untitled output remains a generic-focus-free partial structure")

    let scope = OwnedUntitledDocumentReadScope(snapshotID: "snapshot-untitled-1",
        sourceSequence: 1, observedMS: 100, validUntilMS: 2_100, clockDomain: "native_unix_ms")
    let boundary = SourceIdentityBoundary(namespace: "6e653e8d-fdb1-4205-8ef7-df890c83879b", generation: 1)
    let provenance = scope.provenance(identityBoundary: boundary, readStartedMS: 101, readFinishedMS: 150)
    try requireTest(provenance?.snapshotID == scope.snapshotID
                    && provenance?.identityBoundary == boundary,
                    "untitled Source provenance binds one bounded read and identity boundary")
    try requireTest(scope.provenance(identityBoundary: nil, readStartedMS: 101, readFinishedMS: 150) == nil
                    && scope.provenance(identityBoundary: boundary, readStartedMS: 101, readFinishedMS: 2_100) == nil,
                    "untitled Source provenance requires a boundary and pre-expiry completion")

    let evidence = sampleOwnedUntitledEvidence(provenance: provenance!,
        axDocument: OwnedUntitledDocumentAXDocumentEvidence(before: absent!, after: unsupported!))
    let encoded = try JSONEncoder().encode(evidence)
    let object = try JSONSerialization.jsonObject(with: encoded) as! [String: Any]
    let expectedKeys: Set<String> = [
        "registration_id", "task_id", "profile", "provenance", "process", "window_id",
        "window_object_ref", "window_frame", "actual_object_ref", "receiver_frame",
        "application_focused_object_ref", "system_focused_object_ref", "ancestry",
        "owned_window_count", "eligible_receiver_count", "scope_complete", "profile_eligible",
        "marked_range_stable_unmarked", "observer_state", "secure", "ax_document", "role",
        "subrole", "enabled", "focused", "value_settable", "marked_range_before",
        "marked_range_after",
    ]
    try requireTest(Set(object.keys) == expectedKeys,
                    "untitled evidence emits only the frozen value-only DTO fields")
    let axDocument = object["ax_document"] as? [String: Any]
    let before = axDocument?["before"] as? [String: Any]
    let after = axDocument?["after"] as? [String: Any]
    let actualAXDocumentKeys: Set<String> = axDocument.map { Set($0.keys) } ?? []
    let actualBeforeKeys: Set<String> = before.map { Set($0.keys) } ?? []
    let actualAfterKeys: Set<String> = after.map { Set($0.keys) } ?? []
    let beforeStatus = before?["status"] as? [String: Any]
    let afterStatus = after?["status"] as? [String: Any]
    let actualBeforeStatusKeys: Set<String> = beforeStatus.map { Set($0.keys) } ?? []
    let actualAfterStatusKeys: Set<String> = afterStatus.map { Set($0.keys) } ?? []
    let expectedAXDocumentKeys: Set<String> = ["before", "after"]
    let expectedReadKeys: Set<String> = ["status", "observed_ms", "timely"]
    let expectedStatusKeys: Set<String> = ["status", "code"]
    try requireTest(object["profile"] as? String == "owned_untitled_text_edit_receiver_v1"
                    && actualAXDocumentKeys == expectedAXDocumentKeys
                    && actualBeforeKeys == expectedReadKeys
                    && actualAfterKeys == expectedReadKeys
                    && actualBeforeStatusKeys == expectedStatusKeys
                    && actualAfterStatusKeys == expectedStatusKeys
                    && (beforeStatus?["status"] as? String) == "no_value"
                    && (beforeStatus?["code"] as? NSNumber)?.int32Value == AXError.noValue.rawValue
                    && (afterStatus?["status"] as? String) == "unsupported"
                    && (afterStatus?["code"] as? NSNumber)?.int32Value == AXError.attributeUnsupported.rawValue
                    && (before?["timely"] as? Bool) == true
                    && (after?["timely"] as? Bool) == true,
                    "untitled AXDocument emits only the two supported status-only reads")
    let forbiddenEvidenceKeys: Set<String> = [
        "document_path", "document_name", "document_url", "document_sha256",
        "document_dev", "document_ino", "value_readback", "title", "description",
        "label", "contents", "document_contents", "document_value", "path", "sha256",
    ]
    func containsForbiddenEvidenceKey(_ value: Any) -> Bool {
        if let object = value as? [String: Any] {
            return object.contains { entry in
                forbiddenEvidenceKeys.contains(entry.key)
                    || containsForbiddenEvidenceKey(entry.value)
            }
        }
        if let array = value as? [Any] {
            return array.contains(where: { containsForbiddenEvidenceKey($0) })
        }
        return false
    }
    try requireTest(!containsForbiddenEvidenceKey(object),
                    "untitled evidence contains no file identity, labels, or document contents")
    return [
        "owned_untitled_ax_document_absence_only",
        "owned_untitled_geometry_is_bounded",
        "owned_untitled_structure_has_no_generic_focus_or_context",
        "owned_untitled_source_provenance_is_fresh_and_scoped",
        "owned_untitled_evidence_is_value_only_and_has_exact_wire_fields",
    ]
}

private func sampleOwnedUntitledEvidence(provenance: OwnedDocumentReceiverProvenance,
    axDocument: OwnedUntitledDocumentAXDocumentEvidence) -> OwnedUntitledDocumentReceiverEvidence {
    let receiver = "ax-test-receiver"
    let window = "ax-test-window"
    let range = OwnedDocumentTextRange(location: 0, length: 0)
    func property<Value: Encodable & Sendable>(_ value: Value) -> OwnedDocumentProperty<Value> {
        OwnedDocumentProperty(status: .value, value: value, code: nil,
            actualCFTypeID: nil, reason: nil)
    }
    func marked(_ observedMS: UInt64) -> OwnedDocumentMarkedRangeEvidence {
        OwnedDocumentMarkedRangeEvidence(receiver_object_ref: receiver,
            receiver_same_cf_as_actual_object_ref: true, observed_ms: observedMS,
            observation: property(range))
    }
    return OwnedUntitledDocumentReceiverEvidence(
        registration_id: "6e653e8d-fdb1-4205-8ef7-df890c83879b", task_id: "TEXTEDIT-01",
        profile: .ownedUntitledTextEditReceiverV1, provenance: provenance,
        process: OwnedDocumentProcessIdentity(pid: 42, startSeconds: 1_700_000_000, startMicros: 100),
        window_id: "window-7", window_object_ref: window,
        window_frame: Rect(CGRect(x: 0, y: 0, width: 800, height: 600)), actual_object_ref: receiver,
        receiver_frame: Rect(CGRect(x: 10, y: 10, width: 780, height: 500)),
        application_focused_object_ref: receiver, system_focused_object_ref: receiver,
        ancestry: [OwnedDocumentReceiverAncestryNode(object_ref: window, role: kAXWindowRole)],
        owned_window_count: 1, eligible_receiver_count: 1, scope_complete: true,
        profile_eligible: true, marked_range_stable_unmarked: true,
        observer_state: .continuous, secure: false, ax_document: axDocument,
        role: property(kAXTextAreaRole), subrole: property(""), enabled: property(true),
        focused: property(true), value_settable: property(true),
        marked_range_before: marked(105), marked_range_after: marked(125))
}

private extension OwnedDocumentAXRead where Value == Bool {
    func withLateReturn() -> OwnedDocumentAXRead<Bool> {
        OwnedDocumentAXRead(value: value, observation: observation, cfTypeID: cfTypeID,
            returnedLate: true, timely: false)
    }
}

private final class OwnedUntitledDocumentCancellation: Sendable {
    private let flag = OSAllocatedUnfairLock(initialState: false)

    var cancelled: Bool { flag.withLock { $0 } }
    func cancel() { flag.withLock { $0 = true } }
}

private struct OwnedUntitledDocumentReadDiagnostic: Encodable {
    let kind = "owned_untitled_document_read"
    let sequence: UInt64
    let observer_available: Bool
    let evidence_present: Bool
    let profile_eligible: Bool
    let scope_complete: Bool
    let target_absent_verified: Bool
}

@MainActor
func observeUntitledDocument(bootstrap: OwnedDocumentUntitledBootstrap,
                             request: NativeRequest) async throws {
    guard ["observe", "watch"].contains(request.command),
          request.bundle_id == bootstrap.bundle_id, request.pid == bootstrap.pid,
          request.text_policy == nil, request.table_scope == nil,
          request.row_popup_scope == nil, request.row_revisit_scope == nil,
          request.modal_scope == nil, request.modal_parent_window_id == nil,
          request.background_target == nil else {
        throw NativeFailure("private untitled document request does not match its registration")
    }
    let launchScope = try bootstrap.verifiedLaunchScope()
    let permissions = SourceMain.preflight()
    guard permissions.accessibility else {
        throw NativeFailure("Accessibility permission unavailable")
    }
    let app = AppIdentity(bundle_id: launchScope.bundleID, name: "TextEdit", pid: launchScope.pid)
    if request.owned_first_save_scope != nil {
        try await observeOwnedFirstSaveDocument(bootstrap: bootstrap,
            launchScope: launchScope, request: request, app: app)
        return
    }
    let session = AXSession(app: app, request: request,
        ownedUntitledLaunchScope: launchScope)
    let streamID = UUID().uuidString.lowercased()
    let controlReader: WatchControlReader?
    if request.command == "watch" {
        guard let sessionEpoch = request.session_epoch, sessionEpoch > 0,
              sessionEpoch <= maxNativeControlSafeInteger else {
            await session.close()
            throw NativeFailure("private untitled watch has no admitted session epoch")
        }
        let internalControlScope = NativeWatchScope(watchID: streamID,
            sessionEpoch: sessionEpoch,
            surface: SurfaceRef(id: "main", epoch: sessionEpoch))
        do {
            controlReader = try WatchControlReader(scope: internalControlScope,
                allowFirstSaveInstall: true, firstSaveOnly: true)
        } catch {
            await session.close()
            throw error
        }
    } else {
        controlReader = nil
    }
    defer { controlReader?.stop() }
    var sequence: UInt64 = 0
    var activeFirstSaveScope: OwnedFirstSaveScope?
    var completedFirstSaveStage: OwnedFirstSaveStage?
    var latestUntitledPin: OwnedUntitledDocumentReceiverEvidence?
    var diagnosticCount = 0
    let cancellation = OwnedUntitledDocumentCancellation()
    let signals: [any DispatchSourceSignal] = [SIGTERM, SIGINT, SIGHUP].map { number in
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number,
            queue: DispatchQueue(label: "cu.source.untitled-stop-\(number)"))
        source.setEventHandler { @Sendable in cancellation.cancel() }
        source.resume()
        return source
    }
    defer { for source in signals { source.cancel() } }

    func consumeFirstSaveControl(_ control: OwnedFirstSaveWatchRequest) async throws {
        guard let controlReader, let currentClock = boundedNativeClockPair(),
              !controlReader.mailbox.isFirstSaveCancelled(control),
              let latestUntitledPin,
              latestUntitledPin.provenance.observedMS <= currentClock.unixMs,
              currentClock.unixMs < latestUntitledPin.provenance.validUntilMS else {
            throw NativeFailure("first-save stage has no current untitled Source pin")
        }
        if let activeFirstSaveScope {
            guard activeFirstSaveScope == control.scope else {
                throw NativeFailure("first-save control changed the admitted Root scope")
            }
        } else {
            guard control.stage == .editReceiver,
                  ownedFirstSaveScopeMatchesLaunch(control.scope,
                    launchScope: launchScope, sessionEpoch: request.session_epoch),
                  latestUntitledPin.window_id == control.scope.owner_window_id,
                  let identityBoundary = latestUntitledPin.provenance.identityBoundary,
                  identityBoundary.generation > 0,
                  UUID(uuidString: identityBoundary.namespace) != nil else {
                throw NativeFailure("first EditReceiver scope does not match the current untitled pin")
            }
        }
        if let stage = control.stage {
            let expectedIndex = completedFirstSaveStage.map { completed in
                OwnedFirstSaveStage.allCases.firstIndex(of: completed).map { $0 + 1 } ?? Int.max
            } ?? 0
            guard OwnedFirstSaveStage.allCases.indices.contains(expectedIndex),
                  OwnedFirstSaveStage.allCases[expectedIndex] == stage else {
                throw NativeFailure("first-save Source command is out of order")
            }
        } else {
            guard completedFirstSaveStage == .commitSave else {
                throw NativeFailure("saved-document Source read arrived before CommitSave")
            }
        }
        let read = try await readOwnedFirstSaveControl(control,
            bootstrap: bootstrap, launchScope: launchScope, request: request,
            session: session, streamID: streamID, sequence: sequence,
            initialPin: latestUntitledPin)
        guard !controlReader.mailbox.isFirstSaveCancelled(control) else { return }
        try emitOwnedFirstSaveControlRead(read.result, structure: read.structure,
            streamID: streamID, sequence: read.sequence)
        sequence = read.sequence
        if let stage = control.stage {
            completedFirstSaveStage = stage
            activeFirstSaveScope = control.scope
        }
        controlReader.mailbox.finish(control.controlID)
    }

    do {
        repeat {
            if cancellation.cancelled { break }
            guard ProcessStamp.read(pid: launchScope.pid) == launchScope.process,
                  NSRunningApplication(processIdentifier: pid_t(launchScope.pid))?.bundleIdentifier == launchScope.bundleID else {
                throw NativeFailure("private untitled TextEdit process identity changed")
            }
            if activeFirstSaveScope != nil {
                guard let controlReader else {
                    throw NativeFailure("first-save control channel is unavailable")
                }
                switch controlReader.mailbox.next() {
                case .ownedFirstSave(let control):
                    try await consumeFirstSaveControl(control)
                case .failed:
                    throw NativeFailure("first-save Source control channel failed")
                case .inputClosed:
                    cancellation.cancel()
                case .capture, .cancel, .rejected:
                    throw NativeFailure("private first-save watch received a generic control")
                case nil:
                    try await Task.sleep(for: .milliseconds(10))
                }
                continue
            }
            guard try bootstrap.verifiedLaunchScope() == launchScope,
                  let startClock = boundedNativeClockPair() else {
                throw NativeFailure("private untitled TextEdit identity or Source clock changed")
            }
            sequence += 1
            let startedMS = startClock.unixMs
            let (validUntilMS, deadlineOverflow) = startedMS.addingReportingOverflow(2_000)
            guard !deadlineOverflow else {
                throw NativeFailure("private untitled Source deadline overflow")
            }
            let scope = OwnedUntitledDocumentReadScope(
                snapshotID: "\(streamID)-tree-\(sequence)", sourceSequence: sequence,
                observedMS: startedMS, validUntilMS: validUntilMS, clockDomain: "native_unix_ms")
            let timer = SourceMain.watchdog(timeoutMS: request.timeout)
            let result = await session.read(
                frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) },
                ownedUntitledDocumentScope: scope)
            timer.cancel()
            if cancellation.cancelled { break }
            guard result.clock_pair_valid,
                  let responseClock = boundedNativeClockPair(),
                  try bootstrap.verifiedLaunchScope() == launchScope else {
                throw NativeFailure("private untitled Source read lost its process or absence proof")
            }

            // Build from a clean partial value rather than forwarding any generic AX projection.
            var structure = ownedUntitledPartialStructure(app: app)
            let now = responseClock.unixMs
            if let evidence = result.owned_untitled_document_evidence,
               evidence.profile_eligible, evidence.scope_complete,
               evidence.registration_id == launchScope.registrationID,
               evidence.task_id == launchScope.taskID,
               evidence.process.pid == launchScope.pid,
               evidence.process.startSeconds == launchScope.process.seconds,
               evidence.process.startMicros == launchScope.process.micros,
               evidence.provenance.sourceSequence == sequence,
               evidence.provenance.snapshotID == scope.snapshotID,
               evidence.provenance.clockDomain == scope.clockDomain,
               evidence.provenance.observedMS == scope.observedMS,
               result.started_unix_ms >= scope.observedMS,
               now >= result.finished_unix_ms,
               now < evidence.provenance.validUntilMS {
                structure.owned_untitled_document_evidence = evidence
                latestUntitledPin = evidence
            }
            if diagnosticCount < 8 {
                diagnosticCount += 1
                let diagnostic = OwnedUntitledDocumentReadDiagnostic(sequence: sequence,
                    observer_available: result.observer_available,
                    evidence_present: structure.owned_untitled_document_evidence != nil,
                    profile_eligible: result.owned_untitled_document_evidence?.profile_eligible ?? false,
                    scope_complete: result.owned_untitled_document_evidence?.scope_complete ?? false,
                    target_absent_verified: true)
                if var data = try? JSONEncoder().encode(diagnostic), data.count <= 1024 {
                    data.append(0x0a)
                    try? FileHandle.standardError.write(contentsOf: data)
                }
            }
            try SourceMain.emit(StreamObservationResponse(stream_id: streamID, sequence: sequence,
                received_uptime_ns: responseClock.uptimeNs, received_unix_ms: now,
                permissions: SourceMain.preflight(), structure: structure,
                structure_started_uptime_ns: result.read.started,
                structure_finished_uptime_ns: result.read.finished,
                structure_started_unix_ms: result.started_unix_ms,
                structure_finished_unix_ms: result.finished_unix_ms,
                frame_ref: nil, tree_revision: result.tree_revision,
                observer_revision: result.observer_revision, observer_available: false,
                observer_reason: "Generic AX observer coverage was not observed in private untitled mode.",
                ocr: Ocr(), errors: []), reconcileGenericFocus: false)
            if request.command != "watch" { break }
            guard let controlReader else {
                throw NativeFailure("private untitled watch control channel is unavailable")
            }
            switch controlReader.mailbox.next() {
            case .ownedFirstSave(let control):
                try await consumeFirstSaveControl(control)
            case .failed:
                throw NativeFailure("first-save Source control channel failed")
            case .inputClosed:
                cancellation.cancel()
            case .capture, .cancel, .rejected:
                throw NativeFailure("private untitled watch received a generic control")
            case nil:
                try await Task.sleep(for: .milliseconds(request.interval))
            }
        } while !cancellation.cancelled
        await session.close()
    } catch {
        await session.close()
        throw error
    }
}
