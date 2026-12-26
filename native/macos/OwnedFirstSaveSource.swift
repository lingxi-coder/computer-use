import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import Foundation
import Darwin
import os

private struct OwnedFirstSaveCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int? = nil
    init(_ value: String) { stringValue = value }
    init?(stringValue: String) { self.init(stringValue) }
    init?(intValue: Int) { return nil }
}

private func requireOwnedFirstSaveKeys(_ decoder: Decoder, _ expected: Set<String>) throws {
    let values = try decoder.container(keyedBy: OwnedFirstSaveCodingKey.self)
    guard Set(values.allKeys.map(\.stringValue)) == expected else {
        throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
            debugDescription: "owned first-save fields differ from the closed contract"))
    }
}

struct OwnedFirstSaveProcessIdentity: Codable, Sendable, Equatable {
    let pid: UInt32
    let start_seconds: UInt64
    let start_micros: UInt64

    private enum CodingKeys: String, CodingKey { case pid, start_seconds, start_micros }

    init(pid: UInt32, start_seconds: UInt64, start_micros: UInt64) {
        self.pid = pid
        self.start_seconds = start_seconds
        self.start_micros = start_micros
    }

    init(from decoder: Decoder) throws {
        try requireOwnedFirstSaveKeys(decoder, ["pid", "start_seconds", "start_micros"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        pid = try values.decode(UInt32.self, forKey: .pid)
        start_seconds = try values.decode(UInt64.self, forKey: .start_seconds)
        start_micros = try values.decode(UInt64.self, forKey: .start_micros)
    }

    var valid: Bool { pid > 0 && pid <= UInt32(Int32.max) && start_seconds > 0 && start_micros < 1_000_000 }

    func matches(_ value: OwnedDocumentProcessIdentity) -> Bool {
        pid == value.pid && start_seconds == value.startSeconds && start_micros == value.startMicros
    }
}

enum OwnedFirstSaveStage: String, Codable, Sendable, Equatable, CaseIterable {
    case editReceiver = "edit_receiver"
    case openSavePanel = "open_save_panel"
    case setDirectory = "set_directory"
    case setFilename = "set_filename"
    case commitSave = "commit_save"

    var targetRef: String {
        switch self {
        case .editReceiver: "owned-first-save:text-receiver"
        case .openSavePanel: "owned-first-save:save-as-menu-item"
        case .setDirectory: "owned-first-save:save-panel:directory"
        case .setFilename: "owned-first-save:save-panel:filename"
        case .commitSave: "owned-first-save:save-panel:save"
        }
    }
}

struct OwnedFirstSaveScope: Codable, Sendable, Equatable {
    let root_task_id: String
    let task_revision: UInt64
    let root_epoch: UInt64
    let attempt_id: String
    let session_epoch: UInt64
    let task_id: String
    let untitled_registration_id: String
    let owner_process: OwnedFirstSaveProcessIdentity
    let owner_window_id: String
    let target_path_sha256: String
    let target_directory_sha256: String
    let requested_content_sha256: String
    let requested_content_byte_count: UInt32

    private enum CodingKeys: String, CodingKey {
        case root_task_id, task_revision, root_epoch, attempt_id, session_epoch, task_id
        case untitled_registration_id, owner_process, owner_window_id, target_path_sha256
        case target_directory_sha256, requested_content_sha256, requested_content_byte_count
    }

    init(from decoder: Decoder) throws {
        try requireOwnedFirstSaveKeys(decoder, ["root_task_id", "task_revision", "root_epoch", "attempt_id",
            "session_epoch", "task_id", "untitled_registration_id", "owner_process", "owner_window_id",
            "target_path_sha256", "target_directory_sha256", "requested_content_sha256",
            "requested_content_byte_count"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        root_task_id = try values.decode(String.self, forKey: .root_task_id)
        task_revision = try values.decode(UInt64.self, forKey: .task_revision)
        root_epoch = try values.decode(UInt64.self, forKey: .root_epoch)
        attempt_id = try values.decode(String.self, forKey: .attempt_id)
        session_epoch = try values.decode(UInt64.self, forKey: .session_epoch)
        task_id = try values.decode(String.self, forKey: .task_id)
        untitled_registration_id = try values.decode(String.self, forKey: .untitled_registration_id)
        owner_process = try values.decode(OwnedFirstSaveProcessIdentity.self, forKey: .owner_process)
        owner_window_id = try values.decode(String.self, forKey: .owner_window_id)
        target_path_sha256 = try values.decode(String.self, forKey: .target_path_sha256)
        target_directory_sha256 = try values.decode(String.self, forKey: .target_directory_sha256)
        requested_content_sha256 = try values.decode(String.self, forKey: .requested_content_sha256)
        requested_content_byte_count = try values.decode(UInt32.self, forKey: .requested_content_byte_count)
        guard valid else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "owned first-save scope is invalid"))
        }
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(root_task_id, forKey: .root_task_id)
        try values.encode(task_revision, forKey: .task_revision)
        try values.encode(root_epoch, forKey: .root_epoch)
        try values.encode(attempt_id, forKey: .attempt_id)
        try values.encode(session_epoch, forKey: .session_epoch)
        try values.encode(task_id, forKey: .task_id)
        try values.encode(untitled_registration_id, forKey: .untitled_registration_id)
        try values.encode(owner_process, forKey: .owner_process)
        try values.encode(owner_window_id, forKey: .owner_window_id)
        try values.encode(target_path_sha256, forKey: .target_path_sha256)
        try values.encode(target_directory_sha256, forKey: .target_directory_sha256)
        try values.encode(requested_content_sha256, forKey: .requested_content_sha256)
        try values.encode(requested_content_byte_count, forKey: .requested_content_byte_count)
    }

    var valid: Bool {
        let frozenTask = (1...10).contains { task_id == String(format: "TEXTEDIT-%02d", $0) }
        return [root_task_id, attempt_id, untitled_registration_id, owner_window_id].allSatisfy(ownedFirstSaveValidID)
            && task_revision > 0 && root_epoch > 0 && session_epoch > 0 && frozenTask && owner_process.valid
            && ownedFirstSaveLowerHex(target_path_sha256, count: 64)
            && ownedFirstSaveLowerHex(target_directory_sha256, count: 64)
            && ownedFirstSaveLowerHex(requested_content_sha256, count: 64)
            && requested_content_byte_count > 0 && requested_content_byte_count <= 2_048
    }
}

enum OwnedFirstSaveDocumentFormat: String, Encodable, Sendable, Equatable {
    case plainText = "plain_text"
    case richText = "rich_text"
    case unknown
}

struct OwnedFirstSaveDocumentFormatEvidence: Encodable, Sendable, Equatable {
    let document_format: OwnedFirstSaveDocumentFormat
    let format_menu_census_complete: Bool
    let enabled_make_rich_text_item_count: UInt8
    let make_plain_text_item_count: UInt8

    var provesPlainText: Bool {
        document_format == .plainText && format_menu_census_complete
            && enabled_make_rich_text_item_count == 1 && make_plain_text_item_count == 0
    }
}

struct OwnedFirstSaveFormatMenuItemFact: Sendable, Equatable {
    let role: String
    let title: String
    let enabled: Bool
}

func ownedFirstSaveFormatEvidence(menuCensusComplete: Bool,
                                  items: [OwnedFirstSaveFormatMenuItemFact]) -> OwnedFirstSaveDocumentFormatEvidence {
    let rich = items.filter { $0.role == kAXMenuItemRole && $0.title == "Make Rich Text" }
    let plain = items.filter { $0.role == kAXMenuItemRole && $0.title == "Make Plain Text" }
    let enabledRichCount = rich.filter(\.enabled).count
    let complete = menuCensusComplete && items.count <= 64 && items.allSatisfy { $0.role == kAXMenuItemRole }
    let isPlain = complete && rich.count == 1 && enabledRichCount == 1 && plain.isEmpty
    return OwnedFirstSaveDocumentFormatEvidence(document_format: isPlain ? .plainText : .unknown,
        format_menu_census_complete: complete,
        enabled_make_rich_text_item_count: UInt8(min(enabledRichCount, 64)),
        make_plain_text_item_count: UInt8(min(plain.count, 64)))
}

struct OwnedFirstSaveReadIdentity: Encodable, Sendable {
    let source_session_id: String
    let session_epoch: UInt64
    let snapshot_id: String
    let clock_domain: String
    let identity_boundary: SourceIdentityBoundary
    let source_sequence: UInt64
    let observed_ms: UInt64
    let valid_until_ms: UInt64
}

enum OwnedFirstSaveActionTargetRole: String, Encodable, Sendable {
    case textReceiver = "text_receiver"
    case saveAsMenuItem = "save_as_menu_item"
    case savePanelDirectoryField = "save_panel_directory_field"
    case savePanelFilenameField = "save_panel_filename_field"
    case savePanelSaveButton = "save_panel_save_button"
}

struct OwnedFirstSaveTargetChild: Encodable, Sendable {
    let object_ref: String
    let role: String
    let identifier: String?
    let label: String?
    let frame: Rect
}

struct OwnedFirstSaveActionTargetEvidence: Encodable, Sendable {
    let object_ref: String
    let parent_object_ref: String
    let containing_window_id: String
    let parent_role: String
    let role: OwnedFirstSaveActionTargetRole
    let identifier: String?
    let label: String?
    let frame: Rect
    let parent_children: [OwnedFirstSaveTargetChild]
    let target_child_index: UInt8
    let parent_census_complete: Bool
    let enabled: Bool
    let secure: Bool
    let value_settable: Bool
    let press_action: Bool
}

struct OwnedFirstSaveLinkedPanelEvidence: Encodable, Sendable {
    let owner_process: OwnedFirstSaveProcessIdentity
    let owner_window_id: String
    let panel_process: OwnedFirstSaveProcessIdentity
    let panel_window_id: String
    let panel_parent_window_id: String
    let owner_sheet_window_ids: [String]
    let application_focused_window_id: String
    let system_focused_window_id: String
    let census_complete: Bool
    let plain_text: Bool
}

struct OwnedFirstSaveValueReadback: Encodable, Sendable {
    let receiver_object_ref: String
    let receiver_same_cf_as_actual_object_ref: Bool
    let value_sha256: String
    let value_byte_count: UInt32
    let observed_ms: UInt64
}

enum OwnedFirstSaveSourceFact: Encodable, Sendable {
    case untitledReceiver(receiver: OwnedUntitledDocumentReceiverEvidence, plainText: Bool)
    case editedReceiver(receiver: OwnedUntitledDocumentReceiverEvidence,
                        valueReadback: OwnedFirstSaveValueReadback, plainText: Bool)
    case savePanel(panel: OwnedFirstSaveLinkedPanelEvidence)
    case directorySelected(panel: OwnedFirstSaveLinkedPanelEvidence,
                           observedDirectorySHA256: String, plainText: Bool)
    case targetSelected(panel: OwnedFirstSaveLinkedPanelEvidence,
                        observedTargetPathSHA256: String, plainText: Bool)

    private enum CodingKeys: String, CodingKey {
        case kind, receiver, value_readback, plain_text, panel
        case observed_directory_sha256, observed_target_path_sha256
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .untitledReceiver(let receiver, let plainText):
            try values.encode("untitled_receiver", forKey: .kind)
            try values.encode(receiver, forKey: .receiver)
            try values.encode(plainText, forKey: .plain_text)
        case .editedReceiver(let receiver, let readback, let plainText):
            try values.encode("edited_receiver", forKey: .kind)
            try values.encode(receiver, forKey: .receiver)
            try values.encode(readback, forKey: .value_readback)
            try values.encode(plainText, forKey: .plain_text)
        case .savePanel(let panel):
            try values.encode("save_panel", forKey: .kind)
            try values.encode(panel, forKey: .panel)
        case .directorySelected(let panel, let digest, let plainText):
            try values.encode("directory_selected", forKey: .kind)
            try values.encode(panel, forKey: .panel)
            try values.encode(digest, forKey: .observed_directory_sha256)
            try values.encode(plainText, forKey: .plain_text)
        case .targetSelected(let panel, let digest, let plainText):
            try values.encode("target_selected", forKey: .kind)
            try values.encode(panel, forKey: .panel)
            try values.encode(digest, forKey: .observed_target_path_sha256)
            try values.encode(plainText, forKey: .plain_text)
        }
    }
}

struct OwnedFirstSaveSourceProof: Encodable, Sendable {
    let scope: OwnedFirstSaveScope
    let stage: OwnedFirstSaveStage
    let read: OwnedFirstSaveReadIdentity
    let target_ref: String
    let document_format: OwnedFirstSaveDocumentFormatEvidence
    let action_target: OwnedFirstSaveActionTargetEvidence
    let fact: OwnedFirstSaveSourceFact
}

struct OwnedFirstSaveSavedDocumentProof: Encodable, Sendable {
    let scope: OwnedFirstSaveScope
    let source_session_id: String
    let session_epoch: UInt64
    let snapshot_id: String
    let clock_domain: String
    let identity_boundary: SourceIdentityBoundary
    let source_sequence: UInt64
    let observed_ms: UInt64
    let valid_until_ms: UInt64
    let owner_process: OwnedFirstSaveProcessIdentity
    let owner_window_id: String
    let document_format: OwnedFirstSaveDocumentFormatEvidence
    let no_active_save_panel: Bool
    let receiver_object_ref: String
    let ax_document_path_sha256_before: String
    let ax_document_path_sha256_after: String
    let ax_document_read_before_ms: UInt64
    let ax_document_read_after_ms: UInt64
    let value_sha256: String
    let value_byte_count: UInt32
    let value_observed_ms: UInt64
    let application_focused_object_ref: String
    let system_focused_object_ref: String
    let scope_complete: Bool
    let observer_state: OwnedDocumentObserverState
    let secure: Bool
}

private let ownedFirstSaveTargetPathDomain = Data("computer-use-owned-first-save-target-v1\n".utf8)
private let ownedFirstSaveDirectoryDomain = Data("computer-use-owned-first-save-directory-v1\n".utf8)
let ownedFirstSaveNoGenericStructureReason =
    "generic AX Structure was not observed in owned first-save mode"

func ownedFirstSaveSHA256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func ownedFirstSaveTargetPathCommitment(_ path: String) -> String? {
    guard ownedFirstSaveCanonicalPath(path) else { return nil }
    return ownedFirstSaveSHA256(ownedFirstSaveTargetPathDomain + Data(path.utf8))
}

func ownedFirstSaveDirectoryCommitment(_ path: String) -> String? {
    guard ownedFirstSaveCanonicalPath(path) else { return nil }
    return ownedFirstSaveSHA256(ownedFirstSaveDirectoryDomain + Data(path.utf8))
}

func ownedFirstSaveTargetPath(directory: String, filename: String) -> String? {
    guard ownedFirstSaveCanonicalPath(directory), !filename.isEmpty,
          filename != ".", filename != "..", !filename.contains("/"),
          !filename.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
        return nil
    }
    let path = URL(fileURLWithPath: directory, isDirectory: true)
        .appendingPathComponent(filename).path
    return ownedFirstSaveCanonicalPath(path) ? path : nil
}

func ownedFirstSaveFormatEvidenceFromAX(_ ax: OwnedDocumentAXReader,
                                        application: AXUIElement)
    -> OwnedFirstSaveDocumentFormatEvidence? {
    let menuBarRead = ax.axElement(application, attribute: kAXMenuBarAttribute)
    guard menuBarRead.timely, let menuBarToken = menuBarRead.value else { return nil }
    let menuBar = unsafeDowncast(menuBarToken.element, to: AXUIElement.self)
    let barRole = ax.string(menuBar, attribute: kAXRoleAttribute)
    let menus = ax.elements(menuBar, attribute: kAXChildrenAttribute, maximum: 64)
    guard barRole.timely, barRole.value == kAXMenuBarRole, menus.complete,
          !menus.elements.isEmpty, menus.elements.count <= 64 else { return nil }
    var formats: [MenuRetainedToken] = []
    for menu in menus.elements {
        let element = unsafeDowncast(menu.element, to: AXUIElement.self)
        let role = ax.string(element, attribute: kAXRoleAttribute)
        let title = ax.string(element, attribute: kAXTitleAttribute)
        guard role.timely, role.value == kAXMenuItemRole,
              title.timely, let titleValue = title.value else { return nil }
        if titleValue == "Format" { formats.append(menu) }
    }
    guard formats.count == 1, let format = formats.first else { return nil }
    let formatElement = unsafeDowncast(format.element, to: AXUIElement.self)
    let children = ax.elements(formatElement, attribute: kAXChildrenAttribute, maximum: 64)
    guard children.complete, !children.elements.isEmpty, children.elements.count <= 64 else { return nil }
    let itemTokens: [MenuRetainedToken]
    if children.elements.count == 1 {
        let role = ax.string(unsafeDowncast(children.elements[0].element, to: AXUIElement.self),
            attribute: kAXRoleAttribute)
        if role.timely, role.value == kAXMenuRole {
            let items = ax.elements(unsafeDowncast(children.elements[0].element, to: AXUIElement.self),
                attribute: kAXChildrenAttribute, maximum: 64)
            guard items.complete, !items.elements.isEmpty, items.elements.count <= 64 else { return nil }
            itemTokens = items.elements
        } else { itemTokens = children.elements }
    } else { itemTokens = children.elements }
    var facts: [OwnedFirstSaveFormatMenuItemFact] = []
    for token in itemTokens {
        let item = unsafeDowncast(token.element, to: AXUIElement.self)
        let role = ax.string(item, attribute: kAXRoleAttribute)
        let title = ax.string(item, attribute: kAXTitleAttribute)
        let enabled = ax.boolean(item, attribute: kAXEnabledAttribute)
        guard role.timely, let roleValue = role.value, roleValue == kAXMenuItemRole,
              title.timely, let titleValue = title.value,
              enabled.timely, let enabledValue = enabled.value else { return nil }
        facts.append(OwnedFirstSaveFormatMenuItemFact(role: roleValue,
            title: titleValue, enabled: enabledValue))
    }
    return ownedFirstSaveFormatEvidence(menuCensusComplete: true, items: facts)
}

func ownedFirstSaveValueReadback(text: String, receiverObjectRef: String,
                                 actualObjectRef: String, observedMS: UInt64)
    -> OwnedFirstSaveValueReadback? {
    let bytes = Data(text.utf8)
    guard !bytes.isEmpty, bytes.count <= 2_048, !bytes.contains(0), observedMS > 0,
          receiverObjectRef == actualObjectRef, ownedFirstSaveValidID(receiverObjectRef),
          !text.unicodeScalars.contains(where: {
              CharacterSet.controlCharacters.contains($0) && !["\n", "\r", "\t"].contains(String($0))
          }) else { return nil }
    return OwnedFirstSaveValueReadback(receiver_object_ref: receiverObjectRef,
        receiver_same_cf_as_actual_object_ref: true, value_sha256: ownedFirstSaveSHA256(bytes),
        value_byte_count: UInt32(bytes.count), observed_ms: observedMS)
}

func ownedFirstSavePartialStructure(app: AppIdentity) -> Structure {
    var structure = ownedUntitledPartialStructure(app: app)
    structure.incomplete_reason = ownedFirstSaveNoGenericStructureReason
    structure.owned_untitled_document_evidence = nil
    structure.owned_first_save_source_proof = nil
    structure.owned_first_save_saved_document_proof = nil
    return structure
}

func runOwnedFirstSaveSourceTests() throws -> [String] {
    let normalMenu = [
        OwnedFirstSaveFormatMenuItemFact(role: kAXMenuItemRole, title: "Make Rich Text", enabled: true),
        OwnedFirstSaveFormatMenuItemFact(role: kAXMenuItemRole, title: "Font", enabled: true),
    ]
    let plain = ownedFirstSaveFormatEvidence(menuCensusComplete: true, items: normalMenu)
    let duplicateRich = ownedFirstSaveFormatEvidence(menuCensusComplete: true, items: normalMenu + [normalMenu[0]])
    let makePlainText = ownedFirstSaveFormatEvidence(menuCensusComplete: true, items: normalMenu + [
        OwnedFirstSaveFormatMenuItemFact(role: kAXMenuItemRole, title: "Make Plain Text", enabled: true),
    ])
    let incomplete = ownedFirstSaveFormatEvidence(menuCensusComplete: false, items: normalMenu)
    try requireTest(plain.provesPlainText && !duplicateRich.provesPlainText
        && !makePlainText.provesPlainText && !incomplete.provesPlainText,
        "first-save plain text requires a complete unique Format-menu witness")
    let targetPath = "/private/tmp/owned-first-save-01/cu-mvp-textedit-01.txt"
    let directory = "/private/tmp/owned-first-save-01"
    try requireTest(ownedFirstSaveTargetPathCommitment(targetPath) != nil
        && ownedFirstSaveDirectoryCommitment(directory) != nil
        && ownedFirstSaveTargetPathCommitment("/tmp/../tmp/file.txt") == nil,
        "first-save commitments accept only canonical absolute paths")
    let partial = ownedFirstSavePartialStructure(
        app: AppIdentity(bundle_id: "com.apple.TextEdit", name: "TextEdit", pid: 42))
    let globalFocusUnavailable: Bool
    if case .unavailable = partial.global_focus.app,
       case .unavailable = partial.global_focus.window_id { globalFocusUnavailable = true }
    else { globalFocusUnavailable = false }
    try requireTest(!partial.complete && partial.incomplete_reason == ownedFirstSaveNoGenericStructureReason
        && globalFocusUnavailable && partial.windows.isEmpty && partial.objects.isEmpty
        && partial.active_layer == nil && partial.owned_document_evidence == nil
        && partial.owned_untitled_document_evidence == nil,
        "first-save outer Structure remains closed and empty")
    return ["owned_first_save_format_requires_complete_unique_plain_text_menu_state",
            "owned_first_save_commitments_require_canonical_paths",
            "owned_first_save_generic_structure_is_closed_and_empty"]
}

private final class OwnedFirstSaveStop: Sendable {
    private let stopped = OSAllocatedUnfairLock(initialState: false)
    var isStopped: Bool { stopped.withLock { $0 } }
    func stop() { stopped.withLock { $0 = true } }
}

func ownedFirstSaveScopeMatchesLaunch(_ scope: OwnedFirstSaveScope,
                                      launchScope: OwnedDocumentUntitledLaunchScope,
                                      sessionEpoch: UInt64?) -> Bool {
    let targetPath = ownedFirstSaveTargetPath(directory: launchScope.outputDirectory,
        filename: launchScope.documentName)
    return scope.valid && sessionEpoch == scope.session_epoch
        && scope.task_id == launchScope.taskID
        && scope.untitled_registration_id == launchScope.registrationID
        && scope.owner_process.matches(OwnedDocumentProcessIdentity(pid: launchScope.pid,
            startSeconds: launchScope.process.seconds, startMicros: launchScope.process.micros))
        && targetPath.flatMap(ownedFirstSaveTargetPathCommitment) == scope.target_path_sha256
        && ownedFirstSaveDirectoryCommitment(launchScope.outputDirectory) == scope.target_directory_sha256
}

@MainActor
func readOwnedFirstSaveControl(_ control: OwnedFirstSaveWatchRequest,
                               bootstrap: OwnedDocumentUntitledBootstrap,
                               launchScope: OwnedDocumentUntitledLaunchScope,
                               request: NativeRequest,
                               session: AXSession,
                               streamID: String,
                               sequence: UInt64,
                               initialPin: OwnedUntitledDocumentReceiverEvidence?) async throws
    -> (sequence: UInt64, result: AXSessionRead, structure: Structure) {
    guard sequence < 9_007_199_254_740_991,
          request.command == "watch",
          ownedFirstSaveScopeMatchesLaunch(control.scope,
            launchScope: launchScope, sessionEpoch: request.session_epoch),
          let clock = boundedNativeClockPair() else {
        throw NativeFailure("owned first-save command does not match the current untitled watch")
    }
    if control.stage == nil {
        try launchScope.verifyCurrentDirectoryAndProcess()
    } else {
        guard try bootstrap.verifiedLaunchScope() == launchScope else {
            throw NativeFailure("pre-save TextEdit identity or absent destination changed")
        }
    }
    let nextSequence = sequence + 1
    let freshness = UInt64(min(2_000, max(1, request.timeout + 1_000)))
    let (validUntil, overflow) = clock.unixMs.addingReportingOverflow(freshness)
    guard !overflow else { throw NativeFailure("first-save Source deadline overflow") }
    let readScope = OwnedUntitledDocumentReadScope(snapshotID: "\(streamID)-tree-\(nextSequence)",
        sourceSequence: nextSequence, observedMS: clock.unixMs, validUntilMS: validUntil,
        clockDomain: "native_unix_ms")
    let admissionWindowID = control.stage == .editReceiver
        && request.owned_first_save_scope == nil ? initialPin?.window_id : nil
    let admissionBoundary = control.stage == .editReceiver
        && request.owned_first_save_scope == nil ? initialPin?.provenance.identityBoundary : nil
    if admissionWindowID != nil || admissionBoundary != nil {
        guard let initialPin,
              initialPin.profile_eligible, initialPin.scope_complete,
              initialPin.registration_id == control.scope.untitled_registration_id,
              initialPin.task_id == control.scope.task_id,
              initialPin.window_id == control.scope.owner_window_id,
              initialPin.process.pid == control.scope.owner_process.pid,
              initialPin.process.startSeconds == control.scope.owner_process.start_seconds,
              initialPin.process.startMicros == control.scope.owner_process.start_micros else {
            throw NativeFailure("first-save install does not match the existing untitled Source pin")
        }
    }

    let timer = SourceMain.watchdog(timeoutMS: request.timeout)
    let result: AXSessionRead
    if let stage = control.stage {
        result = await session.read(
            frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) },
            ownedUntitledDocumentScope: readScope,
            ownedFirstSaveScope: control.scope,
            ownedFirstSaveStage: stage,
            ownedFirstSaveSourceSessionID: streamID,
            ownedFirstSaveAdmissionWindowID: admissionWindowID,
            ownedFirstSaveAdmissionIdentityBoundary: admissionBoundary)
    } else {
        result = await session.read(
            frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) },
            ownedUntitledDocumentScope: readScope,
            ownedFirstSaveScope: control.scope,
            ownedFirstSaveSourceSessionID: streamID,
            ownedFirstSaveSavedDocument: true)
    }
    timer.cancel()
    try launchScope.verifyCurrentDirectoryAndProcess()
    guard result.clock_pair_valid,
          let finishedClock = boundedNativeClockPair(),
          finishedClock.uptimeNs >= result.read.finished,
          finishedClock.unixMs >= result.finished_unix_ms else {
        throw NativeFailure("first-save Source read lost its process or clock provenance")
    }
    var structure = result.read.structure
    structure.complete = false
    structure.incomplete_reason = ownedFirstSaveNoGenericStructureReason
    structure.owned_untitled_document_evidence = nil
    structure.owned_document_evidence = nil
    if let stage = control.stage {
        guard let proof = structure.owned_first_save_source_proof,
              proof.scope == control.scope, proof.stage == stage,
              case nil = structure.owned_first_save_saved_document_proof else {
            throw NativeFailure("fresh first-save stage proof was unavailable or mismatched")
        }
    } else {
        guard let proof = structure.owned_first_save_saved_document_proof,
              proof.scope == control.scope,
              case nil = structure.owned_first_save_source_proof else {
            throw NativeFailure("fresh saved-document proof was unavailable or mismatched")
        }
    }
    return (nextSequence, result, structure)
}

@MainActor
func emitOwnedFirstSaveControlRead(_ result: AXSessionRead, structure: Structure,
                                   streamID: String, sequence: UInt64) throws {
    guard result.clock_pair_valid, let clock = boundedNativeClockPair(),
          clock.uptimeNs >= result.read.finished,
          clock.unixMs >= result.finished_unix_ms else {
        throw NativeFailure("first-save Source observation clock pair is invalid")
    }
    var ocr = Ocr()
    ocr.complete = false
    ocr.reason = "not captured"
    try SourceMain.emit(StreamObservationResponse(stream_id: streamID, sequence: sequence,
        received_uptime_ns: clock.uptimeNs, received_unix_ms: clock.unixMs,
        permissions: SourceMain.preflight(), structure: structure,
        structure_started_uptime_ns: result.read.started,
        structure_finished_uptime_ns: result.read.finished,
        structure_started_unix_ms: result.started_unix_ms,
        structure_finished_unix_ms: result.finished_unix_ms,
        frame_ref: nil, tree_revision: result.tree_revision,
        observer_revision: result.observer_revision, observer_available: false,
        observer_reason: "Generic AX observer coverage was not observed in first-save mode.",
        ocr: ocr, errors: []), reconcileGenericFocus: false)
}

/// Resident first-save watch. It establishes one initial untitled Source pin,
/// then reads AX only for an explicit stage or saved-document command. Idle
/// time does not repeat the pre-save ENOENT check.
@MainActor
func observeOwnedFirstSaveDocument(bootstrap: OwnedDocumentUntitledBootstrap,
                                   launchScope: OwnedDocumentUntitledLaunchScope,
                                   request: NativeRequest,
                                   app: AppIdentity) async throws {
    guard request.command == "watch", request.validOwnedFirstSaveScope(),
          let scope = request.owned_first_save_scope,
          let watchScope = request.watchScope,
          scope.session_epoch == watchScope.sessionEpoch,
          scope.task_id == launchScope.taskID,
          scope.untitled_registration_id == launchScope.registrationID,
          scope.owner_process.matches(OwnedDocumentProcessIdentity(pid: launchScope.pid,
              startSeconds: launchScope.process.seconds, startMicros: launchScope.process.micros)),
          app.bundle_id == launchScope.bundleID, app.pid == launchScope.pid else {
        throw NativeFailure("first-save watch does not match the original untitled registration")
    }
    try launchScope.verifyCurrentIdentityAndAbsence()
    let session = AXSession(app: app, request: request, ownedUntitledLaunchScope: launchScope)
    let controlReader = try WatchControlReader(scope: watchScope, firstSaveScope: scope,
        firstSaveOnly: true)
    defer { controlReader.stop() }
    let stop = OwnedFirstSaveStop()
    let signals: [any DispatchSourceSignal] = [SIGTERM, SIGINT, SIGHUP].map { number in
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number,
            queue: DispatchQueue(label: "cu.source.first-save-stop-\(number)"))
        source.setEventHandler { @Sendable in stop.stop() }
        source.resume()
        return source
    }
    defer { for source in signals { source.cancel() } }

    var sequence: UInt64 = 0
    let streamID = watchScope.watchID

    func nextReadScope() throws -> OwnedUntitledDocumentReadScope {
        guard sequence < 9_007_199_254_740_991,
              let clock = boundedNativeClockPair() else {
            throw NativeFailure("first-save Source read clock is unavailable")
        }
        sequence += 1
        let freshness = UInt64(min(2_000, max(1, request.timeout + 1_000)))
        let (validUntil, overflow) = clock.unixMs.addingReportingOverflow(freshness)
        guard !overflow else { throw NativeFailure("first-save Source deadline overflow") }
        return OwnedUntitledDocumentReadScope(snapshotID: "\(streamID)-tree-\(sequence)",
            sourceSequence: sequence, observedMS: clock.unixMs, validUntilMS: validUntil,
            clockDomain: "native_unix_ms")
    }

    func emit(_ result: AXSessionRead, structure: Structure) throws {
        guard result.clock_pair_valid, let clock = boundedNativeClockPair(),
              clock.uptimeNs >= result.read.finished,
              clock.unixMs >= result.finished_unix_ms else {
            throw NativeFailure("first-save Source observation clock pair is invalid")
        }
        var ocr = Ocr()
        ocr.complete = false
        ocr.reason = "not captured"
        try SourceMain.emit(StreamObservationResponse(stream_id: streamID, sequence: sequence,
            received_uptime_ns: clock.uptimeNs, received_unix_ms: clock.unixMs,
            permissions: SourceMain.preflight(), structure: structure,
            structure_started_uptime_ns: result.read.started,
            structure_finished_uptime_ns: result.read.finished,
            structure_started_unix_ms: result.started_unix_ms,
            structure_finished_unix_ms: result.finished_unix_ms,
            frame_ref: nil, tree_revision: result.tree_revision,
            observer_revision: result.observer_revision, observer_available: false,
            observer_reason: "Generic AX observer coverage was not observed in first-save mode.",
            ocr: ocr, errors: []), reconcileGenericFocus: false)
    }

    do {
        let initialScope = try nextReadScope()
        let timer = SourceMain.watchdog(timeoutMS: request.timeout)
        let initial = await session.read(
            frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) },
            ownedUntitledDocumentScope: initialScope)
        timer.cancel()
        guard !stop.isStopped, try bootstrap.verifiedLaunchScope() == launchScope,
              let evidence = initial.owned_untitled_document_evidence,
              evidence.profile_eligible, evidence.scope_complete,
              evidence.registration_id == scope.untitled_registration_id,
              evidence.task_id == scope.task_id,
              evidence.process.pid == scope.owner_process.pid,
              evidence.process.startSeconds == scope.owner_process.start_seconds,
              evidence.process.startMicros == scope.owner_process.start_micros,
              evidence.window_id == scope.owner_window_id,
              evidence.provenance.snapshotID == initialScope.snapshotID,
              evidence.provenance.sourceSequence == initialScope.sourceSequence,
              evidence.provenance.clockDomain == initialScope.clockDomain else {
            throw NativeFailure("first-save watch could not establish its initial untitled receiver pin")
        }
        var initialStructure = ownedUntitledPartialStructure(app: app)
        initialStructure.owned_untitled_document_evidence = evidence
        try emit(initial, structure: initialStructure)

        while !stop.isStopped {
            guard ProcessStamp.read(pid: launchScope.pid) == launchScope.process,
                  NSRunningApplication(processIdentifier: pid_t(launchScope.pid))?.bundleIdentifier == launchScope.bundleID else {
                throw NativeFailure("first-save TextEdit process identity changed")
            }
            switch controlReader.mailbox.next() {
            case .ownedFirstSave(let control):
                guard !controlReader.mailbox.isFirstSaveCancelled(control),
                      control.scope == scope else { break }
                guard !controlReader.mailbox.isFirstSaveCancelled(control) else { break }
                let read = try await readOwnedFirstSaveControl(control,
                    bootstrap: bootstrap, launchScope: launchScope, request: request,
                    session: session, streamID: streamID, sequence: sequence,
                    initialPin: evidence)
                guard !controlReader.mailbox.isFirstSaveCancelled(control) else { break }
                sequence = read.sequence
                try emitOwnedFirstSaveControlRead(read.result, structure: read.structure,
                    streamID: streamID, sequence: sequence)
                controlReader.mailbox.finish(control.controlID)
            case .capture, .cancel, .rejected:
                throw NativeFailure("first-save watch received a non-first-save control")
            case .failed:
                throw NativeFailure("first-save watch control channel failed")
            case .inputClosed:
                await session.close()
                return
            case nil:
                try await Task.sleep(for: .milliseconds(10))
            }
        }
        await session.close()
    } catch {
        await session.close()
        throw error
    }
}


private func ownedFirstSaveValidID(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 256
        && !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
}

private func ownedFirstSaveLowerHex(_ value: String, count: Int) -> Bool {
    value.utf8.count == count && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private func ownedFirstSaveCanonicalPath(_ path: String) -> Bool {
    guard path.hasPrefix("/"), path.utf8.count <= 4_096,
          !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return false }
    let components = path.split(separator: "/", omittingEmptySubsequences: false)
    return components.count > 1 && components.dropFirst().allSatisfy {
        !$0.isEmpty && $0 != "." && $0 != ".."
    }
}
