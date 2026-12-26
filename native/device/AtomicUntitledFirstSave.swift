import AppKit
import ApplicationServices
import CryptoKit
import Darwin
import Foundation
import os

// First-save remains separate from the file-backed owned-value lane. Raw path
// and requested text live only in the private Main-to-Device authorization.
private enum NativeFirstSaveStage: String, CaseIterable {
    case editReceiver = "edit_receiver"
    case openSavePanel = "open_save_panel"
    case setDirectory = "set_directory"
    case setFilename = "set_filename"
    case commitSave = "commit_save"

    var action: String {
        switch self {
        case .editReceiver, .setDirectory, .setFilename: "ax_set_value"
        case .openSavePanel, .commitSave: "ax_press"
        }
    }
    var targetRef: String {
        switch self {
        case .editReceiver: "owned-first-save:text-receiver"
        case .openSavePanel: "owned-first-save:save-as-menu-item"
        case .setDirectory: "owned-first-save:save-panel:directory"
        case .setFilename: "owned-first-save:save-panel:filename"
        case .commitSave: "owned-first-save:save-panel:save"
        }
    }
    var targetRole: String {
        switch self {
        case .editReceiver: "AXTextArea"
        case .openSavePanel: "AXMenuItem"
        case .setDirectory, .setFilename: "AXTextField"
        case .commitSave: "AXButton"
        }
    }
    var targetRoleTag: String {
        switch self {
        case .editReceiver: "text_receiver"
        case .openSavePanel: "save_as_menu_item"
        case .setDirectory: "save_panel_directory_field"
        case .setFilename: "save_panel_filename_field"
        case .commitSave: "save_panel_save_button"
        }
    }
    var isPanelStage: Bool {
        self == .setDirectory || self == .setFilename || self == .commitSave
    }
    var requiresOwnerDocumentAbsence: Bool {
        switch self {
        case .editReceiver, .openSavePanel, .setDirectory, .setFilename, .commitSave: true
        }
    }
}

private let nativeFirstSaveSheetsAttribute = "AXSheets"

private struct NativeFirstSaveProcess: Equatable {
    let pid: UInt32
    let startSeconds: UInt64
    let startMicros: UInt64
    static func parse(_ value: Any?) -> NativeFirstSaveProcess? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveExactKeys(raw, ["pid", "start_seconds", "start_micros"]),
              let pid = nativeFirstSaveUInt32(raw["pid"]),
              let seconds = nativeFirstSaveUInt64(raw["start_seconds"]),
              let micros = nativeFirstSaveUInt64(raw["start_micros"]),
              pid > 0, pid <= UInt32(Int32.max), seconds > 0, micros < 1_000_000 else { return nil }
        return NativeFirstSaveProcess(pid: pid, startSeconds: seconds, startMicros: micros)
    }
    var deviceStamp: DeviceProcessStamp { DeviceProcessStamp(seconds: startSeconds, micros: startMicros) }
}

private struct NativeFirstSaveScope: Equatable {
    let rootTaskID: String
    let taskRevision: UInt64
    let rootEpoch: UInt64
    let attemptID: String
    let sessionEpoch: UInt64
    let taskID: String
    let registrationID: String
    let ownerProcess: NativeFirstSaveProcess
    let ownerWindowID: String
    let targetPathSHA256: String
    let targetDirectorySHA256: String
    let requestedContentSHA256: String
    let requestedContentByteCount: UInt32
    static let keys: Set<String> = ["root_task_id", "task_revision", "root_epoch", "attempt_id",
        "session_epoch", "task_id", "untitled_registration_id", "owner_process", "owner_window_id",
        "target_path_sha256", "target_directory_sha256", "requested_content_sha256",
        "requested_content_byte_count"]
    static func parse(_ value: Any?) -> NativeFirstSaveScope? {
        guard let raw = value as? [String: Any], nativeFirstSaveExactKeys(raw, keys),
              let rootTaskID = nativeFirstSaveString(raw["root_task_id"], max: 256),
              let taskRevision = nativeFirstSaveUInt64(raw["task_revision"]),
              let rootEpoch = nativeFirstSaveUInt64(raw["root_epoch"]),
              let attemptID = nativeFirstSaveString(raw["attempt_id"], max: 256),
              let sessionEpoch = nativeFirstSaveUInt64(raw["session_epoch"]),
              let taskID = nativeFirstSaveString(raw["task_id"], max: 32),
              let registrationID = nativeFirstSaveString(raw["untitled_registration_id"], max: 256),
              let process = NativeFirstSaveProcess.parse(raw["owner_process"]),
              let windowID = nativeFirstSaveWindowID(raw["owner_window_id"]),
              let pathHash = nativeFirstSaveDigest(raw["target_path_sha256"]),
              let directoryHash = nativeFirstSaveDigest(raw["target_directory_sha256"]),
              let contentHash = nativeFirstSaveDigest(raw["requested_content_sha256"]),
              let contentBytes = nativeFirstSaveUInt32(raw["requested_content_byte_count"]),
              taskRevision > 0, rootEpoch > 0, sessionEpoch > 0,
              contentBytes > 0, contentBytes <= 2_048,
              nativeFirstSaveValidID(rootTaskID), nativeFirstSaveValidID(attemptID),
              nativeFirstSaveValidID(registrationID), nativeFirstSaveFrozenTask(taskID) else { return nil }
        return NativeFirstSaveScope(rootTaskID: rootTaskID, taskRevision: taskRevision,
            rootEpoch: rootEpoch, attemptID: attemptID, sessionEpoch: sessionEpoch, taskID: taskID,
            registrationID: registrationID, ownerProcess: process, ownerWindowID: windowID,
            targetPathSHA256: pathHash, targetDirectorySHA256: directoryHash,
            requestedContentSHA256: contentHash, requestedContentByteCount: contentBytes)
    }
}

private struct NativeFirstSaveRegistration {
    let registrationID: String
    let taskID: String
    let process: NativeFirstSaveProcess
    let executablePath: String
    let bundleID: String
    let outputDirectory: String
    let documentName: String
    let directoryDev: UInt64
    let directoryIno: UInt64
    let issuedUnixMS: UInt64
    static let keys: Set<String> = ["kind", "version", "registration_id", "task_id", "pid",
        "start_seconds", "start_micros", "executable_path", "bundle_id", "output_directory",
        "document_name", "directory_dev", "directory_ino", "target_file_absent", "issued_unix_ms"]
    static func parse(_ value: Any?, nowUnixMS: UInt64) -> NativeFirstSaveRegistration? {
        guard let raw = value as? [String: Any], nativeFirstSaveExactKeys(raw, keys),
              raw["kind"] as? String == "untitled_textedit_v1",
              nativeFirstSaveUInt16(raw["version"]) == 1,
              let registrationID = nativeFirstSaveString(raw["registration_id"], max: 256),
              nativeFirstSaveUUID(registrationID),
              let taskID = nativeFirstSaveString(raw["task_id"], max: 32),
              nativeFirstSaveFrozenTask(taskID),
              let pid = nativeFirstSaveUInt32(raw["pid"]),
              let seconds = nativeFirstSaveUInt64(raw["start_seconds"]),
              let micros = nativeFirstSaveUInt64(raw["start_micros"]),
              let executable = raw["executable_path"] as? String,
              executable == "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
              let bundle = raw["bundle_id"] as? String, bundle == "com.apple.TextEdit",
              let directory = nativeFirstSaveString(raw["output_directory"], max: 4_096),
              nativeFirstSaveCanonicalLexicalPath(directory),
              let name = nativeFirstSaveString(raw["document_name"], max: 128),
              name == nativeFirstSaveFilename(taskID),
              let directoryDev = nativeFirstSaveUInt64(raw["directory_dev"]),
              let directoryIno = nativeFirstSaveUInt64(raw["directory_ino"]), directoryIno > 0,
              raw["target_file_absent"] as? Bool == true,
              let issued = nativeFirstSaveUInt64(raw["issued_unix_ms"]), issued > 0,
              [directoryDev, directoryIno, issued].allSatisfy({ $0 <= 9_007_199_254_740_991 }),
              pid > 0, pid <= UInt32(Int32.max), seconds > 0, micros < 1_000_000,
              nowUnixMS <= UInt64.max - 1_000, issued <= nowUnixMS + 1_000 else { return nil }
        return NativeFirstSaveRegistration(registrationID: registrationID, taskID: taskID,
            process: NativeFirstSaveProcess(pid: pid, startSeconds: seconds, startMicros: micros),
            executablePath: executable, bundleID: bundle, outputDirectory: directory,
            documentName: name, directoryDev: directoryDev, directoryIno: directoryIno,
            issuedUnixMS: issued)
    }
    var targetPath: String { outputDirectory + "/" + documentName }
    func matches(_ scope: NativeFirstSaveScope) -> Bool {
        taskID == scope.taskID && registrationID == scope.registrationID && process == scope.ownerProcess
    }
}

private struct NativeFirstSaveFrame: Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
    static func parse(_ value: Any?) -> NativeFirstSaveFrame? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveExactKeys(raw, ["x", "y", "width", "height"]),
              let x = nativeFirstSaveDouble(raw["x"]), let y = nativeFirstSaveDouble(raw["y"]),
              let width = nativeFirstSaveDouble(raw["width"]), let height = nativeFirstSaveDouble(raw["height"]),
              [x, y, width, height].allSatisfy({ $0.isFinite && abs($0) <= 100_000 }),
              width > 0, height > 0 else { return nil }
        return NativeFirstSaveFrame(x: x, y: y, width: width, height: height)
    }
    init(_ rect: CGRect) {
        x = Double(rect.origin.x); y = Double(rect.origin.y)
        width = Double(rect.size.width); height = Double(rect.size.height)
    }
    func matches(_ other: NativeFirstSaveFrame) -> Bool {
        abs(x - other.x) <= 0.01 && abs(y - other.y) <= 0.01
            && abs(width - other.width) <= 0.01 && abs(height - other.height) <= 0.01
    }
    var center: (Double, Double) { (x + width / 2, y + height / 2) }
}

private struct NativeFirstSaveChild: Equatable {
    let objectRef: String
    let role: String
    let identifier: String?
    let label: String?
    let frame: NativeFirstSaveFrame
    static func parse(_ value: Any?) -> NativeFirstSaveChild? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveAllowedKeys(raw, required: ["object_ref", "role", "frame"],
                  optional: ["identifier", "label"]),
              let objectRef = nativeFirstSaveString(raw["object_ref"], max: 256),
              let role = nativeFirstSaveString(raw["role"], max: 128),
              let identifier = nativeFirstSaveOptionalString(raw["identifier"], max: 256),
              let label = nativeFirstSaveOptionalString(raw["label"], max: 256),
              let frame = NativeFirstSaveFrame.parse(raw["frame"]),
              nativeFirstSaveValidID(objectRef) else { return nil }
        return NativeFirstSaveChild(objectRef: objectRef, role: role,
            identifier: identifier, label: label, frame: frame)
    }
    func matchesNative(_ evidence: NativeFirstSaveChild, stage: NativeFirstSaveStage,
                       isTarget: Bool) -> Bool {
        guard role == evidence.role, frame.matches(evidence.frame) else { return false }
        switch stage {
        case .editReceiver:
            return true
        case .openSavePanel:
            return !isTarget || label == evidence.label
        case .setDirectory, .setFilename, .commitSave:
            return identifier == evidence.identifier && (!isTarget || label == evidence.label)
        }
    }
}

private func nativeFirstSaveTargetLabel(description: String?, title: String?,
                                        stage: NativeFirstSaveStage) -> String? {
    switch stage {
    case .editReceiver: nil
    case .openSavePanel: title
    case .setDirectory, .setFilename, .commitSave: description ?? title
    }
}

private func nativeFirstSavePanelFieldSelectorMatches(identifier: String?, label: String?,
                                                       stage: NativeFirstSaveStage) -> Bool {
    let selector = ((identifier ?? "") + " " + (label ?? "")).lowercased()
    switch stage {
    case .setDirectory:
        return ["where", "location", "directory", "save in"].contains(where: {
            selector.contains($0)
        })
    case .setFilename:
        return ["filename", "file name", "save as", "name"].contains(where: {
            selector.contains($0)
        })
    case .editReceiver, .openSavePanel, .commitSave:
        return false
    }
}

private func nativeFirstSaveProofTargetSelectorMatches(_ child: NativeFirstSaveChild,
                                                       identifier: String?, label: String?,
                                                       stage: NativeFirstSaveStage) -> Bool {
    switch stage {
    case .editReceiver:
        true
    case .openSavePanel:
        child.label == label
    case .setDirectory, .setFilename, .commitSave:
        child.identifier == identifier && child.label == label
    }
}

private func nativeFirstSaveContentMatches(_ value: String,
                                           scope: NativeFirstSaveScope) -> Bool {
    let bytes = Data(value.utf8)
    return bytes.count == Int(scope.requestedContentByteCount)
        && nativeFirstSaveSHA256(bytes) == scope.requestedContentSHA256
}

private func nativeFirstSaveAXDocumentProvesAbsence(_ error: AXError) -> Bool {
    error == .noValue
}

private struct NativeFirstSaveTarget: Equatable {
    let objectRef: String
    let parentObjectRef: String
    let windowID: String
    let parentRole: String
    let roleTag: String
    let identifier: String?
    let label: String?
    let frame: NativeFirstSaveFrame
    let children: [NativeFirstSaveChild]
    let targetIndex: Int
    let enabled: Bool
    let secure: Bool
    let valueSettable: Bool
    let pressAction: Bool
    static func parse(_ value: Any?, stage: NativeFirstSaveStage) -> NativeFirstSaveTarget? {
        let required: Set<String> = ["object_ref", "parent_object_ref", "containing_window_id",
            "parent_role", "role", "frame", "parent_children", "target_child_index",
            "parent_census_complete", "enabled", "secure", "value_settable", "press_action"]
        guard let raw = value as? [String: Any],
              nativeFirstSaveAllowedKeys(raw, required: required, optional: ["identifier", "label"]),
              let objectRef = nativeFirstSaveString(raw["object_ref"], max: 256),
              let parentRef = nativeFirstSaveString(raw["parent_object_ref"], max: 256),
              let windowID = nativeFirstSaveWindowID(raw["containing_window_id"]),
              let parentRole = nativeFirstSaveString(raw["parent_role"], max: 128),
              let roleTag = raw["role"] as? String, roleTag == stage.targetRoleTag,
              let identifier = nativeFirstSaveOptionalString(raw["identifier"], max: 256),
              let label = nativeFirstSaveOptionalString(raw["label"], max: 256),
              let frame = NativeFirstSaveFrame.parse(raw["frame"]),
              let childValues = raw["parent_children"] as? [Any],
              !childValues.isEmpty, childValues.count <= 128,
              let children = nativeFirstSaveMap(childValues, NativeFirstSaveChild.parse),
              let index = nativeFirstSaveUInt8(raw["target_child_index"]), Int(index) < children.count,
              raw["parent_census_complete"] as? Bool == true,
              raw["enabled"] as? Bool == true, raw["secure"] as? Bool == false,
              let settable = raw["value_settable"] as? Bool,
              let press = raw["press_action"] as? Bool,
              children[Int(index)].objectRef == objectRef,
              children[Int(index)].role == stage.targetRole,
              children[Int(index)].frame == frame,
              nativeFirstSaveProofTargetSelectorMatches(children[Int(index)],
                  identifier: identifier, label: label, stage: stage),
              children.filter({ $0.role == stage.targetRole && $0.frame == frame
                  && nativeFirstSaveProofTargetSelectorMatches($0,
                      identifier: identifier, label: label, stage: stage) }).count == 1,
              nativeFirstSaveValidID(objectRef), nativeFirstSaveValidID(parentRef),
              settable == (stage.action == "ax_set_value"),
              press == (stage.action == "ax_press"),
              stage == .editReceiver || identifier != nil || label != nil else { return nil }
        return NativeFirstSaveTarget(objectRef: objectRef, parentObjectRef: parentRef,
            windowID: windowID, parentRole: parentRole, roleTag: roleTag,
            identifier: identifier, label: label, frame: frame, children: children,
            targetIndex: Int(index), enabled: true, secure: false,
            valueSettable: settable, pressAction: press)
    }
}

private struct NativeFirstSaveRead: Equatable {
    let sourceSessionID: String
    let sessionEpoch: UInt64
    let snapshotID: String
    let clockDomain: String
    let identityNamespace: String
    let identityGeneration: UInt64
    let sequence: UInt64
    let observedMS: UInt64
    let validUntilMS: UInt64
    static func parse(_ value: Any?) -> NativeFirstSaveRead? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveExactKeys(raw, ["source_session_id", "session_epoch", "snapshot_id",
                  "clock_domain", "identity_boundary", "source_sequence", "observed_ms", "valid_until_ms"]),
              let source = nativeFirstSaveString(raw["source_session_id"], max: 256),
              let epoch = nativeFirstSaveUInt64(raw["session_epoch"]),
              let snapshot = nativeFirstSaveString(raw["snapshot_id"], max: 256),
              let domain = nativeFirstSaveString(raw["clock_domain"], max: 128),
              let boundary = raw["identity_boundary"] as? [String: Any],
              nativeFirstSaveExactKeys(boundary, ["namespace", "generation"]),
              let namespace = nativeFirstSaveString(boundary["namespace"], max: 36),
              nativeFirstSaveUUID(namespace),
              let generation = nativeFirstSaveUInt64(boundary["generation"]), generation > 0,
              let sequence = nativeFirstSaveUInt64(raw["source_sequence"]), sequence > 0,
              let observed = nativeFirstSaveUInt64(raw["observed_ms"]), observed > 0,
              let validUntil = nativeFirstSaveUInt64(raw["valid_until_ms"]), validUntil > observed,
              epoch > 0 else { return nil }
        return NativeFirstSaveRead(sourceSessionID: source, sessionEpoch: epoch,
            snapshotID: snapshot, clockDomain: domain, identityNamespace: namespace,
            identityGeneration: generation, sequence: sequence, observedMS: observed,
            validUntilMS: validUntil)
    }
}

private struct NativeFirstSaveLinkedPanel: Equatable {
    let ownerProcess: NativeFirstSaveProcess
    let ownerWindowID: String
    let panelProcess: NativeFirstSaveProcess
    let panelWindowID: String
    let parentWindowID: String
    let ownerSheetWindowIDs: [String]
    let appFocusedWindowID: String
    let systemFocusedWindowID: String
    let censusComplete: Bool
    let plainText: Bool
    static func parse(_ value: Any?) -> NativeFirstSaveLinkedPanel? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveExactKeys(raw, ["owner_process", "owner_window_id", "panel_process",
                  "panel_window_id", "panel_parent_window_id", "owner_sheet_window_ids",
                  "application_focused_window_id", "system_focused_window_id", "census_complete", "plain_text"]),
              let owner = NativeFirstSaveProcess.parse(raw["owner_process"]),
              let ownerWindow = nativeFirstSaveWindowID(raw["owner_window_id"]),
              let panel = NativeFirstSaveProcess.parse(raw["panel_process"]),
              let panelWindow = nativeFirstSaveWindowID(raw["panel_window_id"]),
              let parent = nativeFirstSaveWindowID(raw["panel_parent_window_id"]),
              let sheetsRaw = raw["owner_sheet_window_ids"] as? [Any], sheetsRaw.count == 1,
              let sheets = nativeFirstSaveMap(sheetsRaw, nativeFirstSaveWindowID),
              let appFocused = nativeFirstSaveWindowID(raw["application_focused_window_id"]),
              let systemFocused = nativeFirstSaveWindowID(raw["system_focused_window_id"]),
              raw["census_complete"] as? Bool == true, raw["plain_text"] as? Bool == true,
              panelWindow != ownerWindow, sheets == [panelWindow], parent == ownerWindow,
              appFocused == panelWindow, systemFocused == panelWindow else { return nil }
        return NativeFirstSaveLinkedPanel(ownerProcess: owner, ownerWindowID: ownerWindow,
            panelProcess: panel, panelWindowID: panelWindow, parentWindowID: parent,
            ownerSheetWindowIDs: sheets, appFocusedWindowID: appFocused,
            systemFocusedWindowID: systemFocused, censusComplete: true, plainText: true)
    }
}

private enum NativeFirstSaveFact: Equatable {
    case untitled(receiverObjectRef: String, parentObjectRef: String, parentRole: String,
                  windowID: String, receiverFrame: NativeFirstSaveFrame, latestObservedMS: UInt64)
    case edited(receiverObjectRef: String, parentObjectRef: String, parentRole: String,
                windowID: String, receiverFrame: NativeFirstSaveFrame,
                valueSHA256: String, valueByteCount: UInt32, latestObservedMS: UInt64)
    case panel(NativeFirstSaveLinkedPanel)
    case directory(NativeFirstSaveLinkedPanel, String)
    case target(NativeFirstSaveLinkedPanel, String)
}

private struct NativeFirstSaveProof: Equatable {
    let scope: NativeFirstSaveScope
    let stage: NativeFirstSaveStage
    let read: NativeFirstSaveRead
    let targetRef: String
    let target: NativeFirstSaveTarget
    let fact: NativeFirstSaveFact
    static func parse(_ value: Any?, nowSourceMS: UInt64) -> NativeFirstSaveProof? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveExactKeys(raw, ["scope", "stage", "read", "target_ref",
                  "document_format", "action_target", "fact"]),
              let scope = NativeFirstSaveScope.parse(raw["scope"]),
              let stageRaw = raw["stage"] as? String, let stage = NativeFirstSaveStage(rawValue: stageRaw),
              let read = NativeFirstSaveRead.parse(raw["read"]), read.sessionEpoch == scope.sessionEpoch,
              nowSourceMS >= read.observedMS, nowSourceMS < read.validUntilMS,
              raw["target_ref"] as? String == stage.targetRef,
              let format = raw["document_format"] as? [String: Any],
              nativeFirstSaveExactKeys(format, ["document_format", "format_menu_census_complete",
                  "enabled_make_rich_text_item_count", "make_plain_text_item_count"]),
              format["document_format"] as? String == "plain_text",
              format["format_menu_census_complete"] as? Bool == true,
              nativeFirstSaveUInt8(format["enabled_make_rich_text_item_count"]) == 1,
              nativeFirstSaveUInt8(format["make_plain_text_item_count"]) == 0,
              let target = NativeFirstSaveTarget.parse(raw["action_target"], stage: stage),
              let fact = nativeFirstSaveFact(raw["fact"], stage: stage, scope: scope, read: read) else { return nil }
        let panelID: String?
        switch fact {
        case .untitled(let receiver, let parent, _, let window, let frame, _):
            guard stage == .editReceiver, receiver == target.objectRef,
                  parent == target.parentObjectRef, window == scope.ownerWindowID,
                  frame == target.frame, target.windowID == scope.ownerWindowID else { return nil }
            panelID = nil
        case .edited(let receiver, let parent, let parentRole, let window, _, let digest, let bytes, _):
            guard stage == .openSavePanel, nativeFirstSaveValidID(receiver),
                  nativeFirstSaveValidID(parent), !parentRole.isEmpty,
                  window == scope.ownerWindowID, digest == scope.requestedContentSHA256,
                  bytes == scope.requestedContentByteCount, target.windowID == scope.ownerWindowID else { return nil }
            panelID = nil
        case .panel(let panel):
            guard stage == .setDirectory, panel.ownerProcess == scope.ownerProcess,
                  panel.ownerWindowID == scope.ownerWindowID, target.windowID == panel.panelWindowID else { return nil }
            panelID = panel.panelWindowID
        case .directory(let panel, let digest):
            guard stage == .setFilename, panel.ownerProcess == scope.ownerProcess,
                  panel.ownerWindowID == scope.ownerWindowID, digest == scope.targetDirectorySHA256,
                  target.windowID == panel.panelWindowID else { return nil }
            panelID = panel.panelWindowID
        case .target(let panel, let digest):
            guard stage == .commitSave, panel.ownerProcess == scope.ownerProcess,
                  panel.ownerWindowID == scope.ownerWindowID, digest == scope.targetPathSHA256,
                  target.windowID == panel.panelWindowID else { return nil }
            panelID = panel.panelWindowID
        }
        guard (panelID != nil) == stage.isPanelStage else { return nil }
        return NativeFirstSaveProof(scope: scope, stage: stage, read: read,
            targetRef: stage.targetRef, target: target, fact: fact)
    }
    var panelFact: NativeFirstSaveLinkedPanel? {
        switch fact {
        case .panel(let panel), .directory(let panel, _), .target(let panel, _): panel
        default: nil
        }
    }
    var expectedPanelWindowID: String? { panelFact?.panelWindowID }
    var latestObservedMS: UInt64 {
        switch fact {
        case .untitled(_, _, _, _, _, let observed),
             .edited(_, _, _, _, _, _, _, let observed):
            observed
        case .panel, .directory, .target:
            read.observedMS
        }
    }
    var receiverFacts: (String, String, NativeFirstSaveFrame, String)? {
        switch fact {
        case .untitled(_, let parent, let role, _, let frame, _),
             .edited(_, let parent, let role, _, let frame, _, _, _):
            if case .untitled(let receiver, _, _, _, _, _) = fact { return (receiver, parent, frame, role) }
            if case .edited(let receiver, _, _, _, _, _, _, _) = fact { return (receiver, parent, frame, role) }
            return nil
        default: return nil
        }
    }
}

private struct NativeFirstSaveGrant: Equatable {
    let id: String
    let intentID: String
    let issuedMS: UInt64
    let expiresMS: UInt64
    let scope: NativeFirstSaveScope
    let stage: NativeFirstSaveStage
    let proof: NativeFirstSaveProof
    static func parse(_ value: Any?, nowSourceMS: UInt64) -> NativeFirstSaveGrant? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveExactKeys(raw, ["scope", "stage", "grant_id", "intent_id",
                  "source_proof", "issued_ms", "expires_ms"]),
              let scope = NativeFirstSaveScope.parse(raw["scope"]),
              let stageRaw = raw["stage"] as? String, let stage = NativeFirstSaveStage(rawValue: stageRaw),
              let id = nativeFirstSaveString(raw["grant_id"], max: 256), nativeFirstSaveValidID(id),
              let intent = nativeFirstSaveString(raw["intent_id"], max: 256), nativeFirstSaveValidID(intent),
              let proof = NativeFirstSaveProof.parse(raw["source_proof"], nowSourceMS: nowSourceMS),
              let issued = nativeFirstSaveUInt64(raw["issued_ms"]),
              let expires = nativeFirstSaveUInt64(raw["expires_ms"]),
              proof.scope == scope, proof.stage == stage, issued >= proof.latestObservedMS,
              expires > issued, expires - issued <= 1_500, expires <= proof.read.validUntilMS,
              nowSourceMS >= issued, nowSourceMS < expires else { return nil }
        return NativeFirstSaveGrant(id: id, intentID: intent, issuedMS: issued,
            expiresMS: expires, scope: scope, stage: stage, proof: proof)
    }
}

final class NativeOwnedUntitledRegistration: @unchecked Sendable {
    static let maximumBytes = 8 * 1024
    fileprivate let value: NativeFirstSaveRegistration
    fileprivate let directoryDescriptor: Int32
    init?(raw: Any?, nowUnixMS: UInt64) {
        guard let value = NativeFirstSaveRegistration.parse(raw, nowUnixMS: nowUnixMS),
              let descriptor = nativeFirstSaveOpenVerifiedDirectory(value) else { return nil }
        self.value = value
        directoryDescriptor = descriptor
    }
    deinit { _ = close(directoryDescriptor) }
    func verifyTargetAbsent() -> Bool {
        var target = stat()
        let result = value.documentName.withCString {
            fstatat(directoryDescriptor, $0, &target, AT_SYMLINK_NOFOLLOW)
        }
        if result == 0 { return false }
        return errno == ENOENT && nativeFirstSaveDirectoryIdentity(directoryDescriptor, value)
    }
    func verifyIdentityAndTargetAbsent() -> Bool {
        nativeFirstSaveProcessIdentityIsCurrent(value)
            && nativeFirstSaveDirectoryPathIdentity(value) && verifyTargetAbsent()
    }
    func matchesExecutionScope(pid: Int32, bundle: String, window: String?) -> Bool {
        pid > 0 && UInt32(pid) == value.process.pid && bundle == value.bundleID && window == nil
    }
}

struct NativeOwnedFirstSaveAuthorization: CustomDebugStringConvertible, @unchecked Sendable {
    fileprivate let grant: NativeFirstSaveGrant
    fileprivate let registration: NativeOwnedUntitledRegistration
    fileprivate let targetPath: String
    fileprivate let requestedContents: String?
    var debugDescription: String { "NativeOwnedFirstSaveAuthorization([redacted])" }

    func isBound(to candidate: NativeOwnedUntitledRegistration) -> Bool {
        registration === candidate
    }
    func matchesExactly(as other: NativeOwnedFirstSaveAuthorization) -> Bool {
        grant == other.grant && registration === other.registration
            && targetPath == other.targetPath && requestedContents == other.requestedContents
    }
    func registrationIsCurrent() -> Bool {
        registration.verifyIdentityAndTargetAbsent()
    }
    func matchesStartupScope(_ scope: NativeExecutionScope?) -> Bool {
        guard let scope else { return false }
        return registration.matchesExecutionScope(pid: scope.pid, bundle: scope.bundle, window: scope.window)
    }
    fileprivate func matches(_ request: NativeOwnedFirstSaveRequest, sessionEpoch: UInt64) -> Bool {
        let scope = grant.scope
        let action = request.actionIntent
        guard request.authorization.matchesExactly(as: self),
              action.executionDomain == "foreground_native",
              action.intentID == grant.intentID,
              action.attemptID == scope.attemptID,
              nativeFirstSaveTaskIdentityMatches(intentTaskID: action.taskID,
                  registrationTaskID: registration.value.taskID, scope: scope),
              nativeFirstSaveSessionEpochMatches(scope: scope, current: sessionEpoch),
              action.taskRevision == scope.taskRevision, action.rootEpoch == scope.rootEpoch,
              action.sessionEpoch == sessionEpoch,
              action.targetRef == grant.proof.targetRef,
              action.evidenceID == grant.proof.read.snapshotID,
              action.latestStartMS >= grant.issuedMS,
              action.latestStartMS <= UInt64.max - action.durationMS,
              action.latestStartMS + action.durationMS <= grant.expiresMS,
              action.latestStartMS + action.durationMS <= grant.proof.read.validUntilMS,
              action.bindingProofAbsent, action.ownedDocumentProofAbsent,
              action.coordinateSpace == "display_points",
              action.stepOffsetMS == 0,
              action.action == grant.stage.action,
              registration.value.matches(scope), registration.verifyIdentityAndTargetAbsent(),
              request.surface.epoch == sessionEpoch,
              request.clockDomain == grant.proof.read.clockDomain,
              request.dependencies.count == ownedFirstSaveDependencyNames.count,
              Set(request.dependencies.keys) == ownedFirstSaveDependencyNames,
              request.dependencies.values.allSatisfy({ $0 > 0 }) else { return false }
        return action.value == nativeFirstSaveActionValue(stage: grant.stage,
            registration: registration.value, contents: requestedContents)
    }
}

struct NativeOwnedFirstSaveActionIntent {
    let intentID: String
    let attemptID: String
    let taskID: String
    let taskRevision: UInt64
    let rootEpoch: UInt64
    let sessionEpoch: UInt64
    let executionDomain: String
    let permit: NativePermit
    let surface: NativeSurface
    let targetRef: String
    let evidenceID: String
    let latestStartMS: UInt64
    let durationMS: UInt64
    let coordinateSpace: String
    let action: String
    let value: String?
    let stepOffsetMS: UInt64
    let bindingProofAbsent: Bool
    let ownedDocumentProofAbsent: Bool

    fileprivate static func parse(_ value: Any?, stage: NativeFirstSaveStage,
                                  registration: NativeFirstSaveRegistration,
                                  requestedContents: String?, grant: NativeFirstSaveGrant,
                                  expectedSurface: NativeSurface) -> NativeOwnedFirstSaveActionIntent? {
        guard let raw = value as? [String: Any],
              nativeFirstSaveAllowedKeys(raw, required: [
                  "intent_id", "attempt_id", "task_id", "task_revision", "root_epoch",
                  "session_epoch", "execution_domain", "permit", "surface", "target_ref",
                  "binding_fingerprint", "binding_proof", "coordinate_space", "dependencies",
                  "evidence_id", "latest_start_ms", "duration_ms", "steps",
              ], optional: ["owned_document_proof"]),
              let intentID = nativeFirstSaveString(raw["intent_id"], max: 256), nativeFirstSaveValidID(intentID),
              let attemptID = nativeFirstSaveString(raw["attempt_id"], max: 256), nativeFirstSaveValidID(attemptID),
              let taskID = nativeFirstSaveString(raw["task_id"], max: 256), nativeFirstSaveValidID(taskID),
              let taskRevision = nativeFirstSaveUInt64(raw["task_revision"]), taskRevision > 0,
              let rootEpoch = nativeFirstSaveUInt64(raw["root_epoch"]), rootEpoch > 0,
              let sessionEpoch = nativeFirstSaveUInt64(raw["session_epoch"]), sessionEpoch > 0,
              raw["execution_domain"] as? String == "foreground_native",
              let permitRaw = raw["permit"] as? [String: Any], nativeFirstSaveExactKeys(permitRaw, ["id", "generation"]),
              let permitID = nativeFirstSaveString(permitRaw["id"], max: 256), nativeFirstSaveValidID(permitID),
              let permitGeneration = nativeFirstSaveUInt64(permitRaw["generation"]), permitGeneration > 0,
              let surfaceRaw = raw["surface"] as? [String: Any], nativeFirstSaveExactKeys(surfaceRaw, ["id", "epoch"]),
              let surfaceID = nativeFirstSaveString(surfaceRaw["id"], max: 256), nativeFirstSaveValidID(surfaceID),
              let surfaceEpoch = nativeFirstSaveUInt64(surfaceRaw["epoch"]),
              let targetRef = nativeFirstSaveString(raw["target_ref"], max: 256),
              let evidenceID = nativeFirstSaveString(raw["evidence_id"], max: 256),
              let latestStart = nativeFirstSaveUInt64(raw["latest_start_ms"]),
              let duration = nativeFirstSaveUInt64(raw["duration_ms"]), duration > 0,
              raw["coordinate_space"] as? String == "display_points",
              raw["binding_fingerprint"] is NSNull, raw["binding_proof"] is NSNull,
              raw["owned_document_proof"] == nil || raw["owned_document_proof"] is NSNull,
              let intentDependencies = raw["dependencies"] as? [String: Any],
              !intentDependencies.isEmpty, intentDependencies.count <= 16,
              intentDependencies.allSatisfy({ nativeID($0.key) && (nativeFirstSaveUInt64($0.value) ?? 0) > 0 }),
              let steps = raw["steps"] as? [Any], steps.count == 1,
              let step = steps[0] as? [String: Any], nativeFirstSaveExactKeys(step, ["offset_ms", "primitive"]),
              let offset = nativeFirstSaveUInt64(step["offset_ms"]), offset == 0,
              let actionResult = nativeFirstSavePrimitive(step["primitive"], stage: stage,
                  registration: registration, contents: requestedContents),
              actionResult.action == stage.action,
              targetRef == stage.targetRef,
              evidenceID == grant.proof.read.snapshotID,
              expectedSurface.epoch == sessionEpoch,
              surfaceEpoch == expectedSurface.epoch, surfaceID == expectedSurface.id,
              sessionEpoch == grant.scope.sessionEpoch,
              intentID == grant.intentID,
              attemptID == grant.scope.attemptID,
              taskID == grant.scope.rootTaskID,
              taskRevision == grant.scope.taskRevision,
              rootEpoch == grant.scope.rootEpoch,
              nativeFirstSaveUInt64(raw["latest_start_ms"]) == latestStart,
              latestStart >= grant.issuedMS,
              latestStart <= UInt64.max - duration,
              latestStart + duration <= grant.expiresMS,
              latestStart + duration <= grant.proof.read.validUntilMS,
              permitGeneration > 0 else { return nil }
        return NativeOwnedFirstSaveActionIntent(intentID: intentID, attemptID: attemptID,
            taskID: taskID, taskRevision: taskRevision, rootEpoch: rootEpoch,
            sessionEpoch: sessionEpoch, executionDomain: "foreground_native",
            permit: NativePermit(id: permitID, generation: permitGeneration),
            surface: NativeSurface(id: surfaceID, epoch: surfaceEpoch), targetRef: targetRef,
            evidenceID: evidenceID, latestStartMS: latestStart, durationMS: duration,
            coordinateSpace: "display_points", action: actionResult.action,
            value: actionResult.value, stepOffsetMS: offset, bindingProofAbsent: true,
            ownedDocumentProofAbsent: true)
    }
}

private func nativeFirstSavePrimitive(_ value: Any?, stage: NativeFirstSaveStage,
                                      registration: NativeFirstSaveRegistration,
                                      contents: String?) -> (action: String, value: String?)? {
    guard let primitive = value as? [String: Any], nativeFirstSaveExactKeys(primitive, ["type", "payload"]),
          primitive["type"] as? String == "ax_action",
          let payload = primitive["payload"] as? [String: Any], nativeFirstSaveExactKeys(payload, ["action"]),
          let action = payload["action"] as? [String: Any] else { return nil }
    if stage == .openSavePanel || stage == .commitSave {
        guard nativeFirstSaveExactKeys(action, ["kind"]), action["kind"] as? String == "press" else { return nil }
        return ("ax_press", nil)
    }
    guard nativeFirstSaveExactKeys(action, ["kind", "value"]), action["kind"] as? String == "set_value",
          let value = action["value"] as? String,
          value == nativeFirstSaveActionValue(stage: stage, registration: registration, contents: contents) else { return nil }
    return ("ax_set_value", value)
}

struct NativeOwnedFirstSaveRequest: @unchecked Sendable {
    let authorization: NativeOwnedFirstSaveAuthorization
    let actionIntent: NativeOwnedFirstSaveActionIntent
    let requestID: String
    let stopSequence: UInt64
    let guardRevision: UInt64
    let clockDomain: String
    let surface: NativeSurface
    let dependencies: [String: UInt64]
    let authorityRequest: NativeOwnedFirstSaveAuthorityRequest

    static func decode(_ data: Data, registration: NativeOwnedUntitledRegistration,
                       expectedSessionEpoch: UInt64, nowSourceMS: UInt64,
                       nowUnixMS: UInt64) -> NativeOwnedFirstSaveRequest? {
        guard !data.isEmpty, data.count <= 32 * 1024, ownedJSONHasNoDuplicateKeys(data),
              let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              nativeFirstSaveExactKeys(raw, ["grant", "action_intent", "stop_seq", "guard_revision",
                  "clock_domain", "surface", "dependencies"]),
              let grantRaw = raw["grant"] as? [String: Any],
              let grantScopeRaw = grantRaw["scope"] as? [String: Any],
              let scopeData = try? JSONSerialization.data(withJSONObject: grantScopeRaw,
                  options: [.sortedKeys, .withoutEscapingSlashes]),
              let clockDomain = nativeFirstSaveString(raw["clock_domain"], max: 128),
              let surfaceRaw = raw["surface"] as? [String: Any],
              nativeFirstSaveExactKeys(surfaceRaw, ["id", "epoch"]),
              let surfaceID = nativeFirstSaveString(surfaceRaw["id"], max: 256),
              let surfaceEpoch = nativeFirstSaveUInt64(surfaceRaw["epoch"]),
              surfaceEpoch == expectedSessionEpoch,
              let dependenciesRaw = raw["dependencies"] as? [String: Any],
              Set(dependenciesRaw.keys) == ownedFirstSaveDependencyNames,
              let dependencies = nativeFirstSaveRevisionMap(dependenciesRaw),
              let stopSequence = nativeFirstSaveUInt64(raw["stop_seq"]), stopSequence > 0,
              let guardRevision = nativeFirstSaveUInt64(raw["guard_revision"]), guardRevision > 0,
              let grant = NativeFirstSaveGrant.parse(grantRaw, nowSourceMS: nowSourceMS),
              grant.scope.sessionEpoch == expectedSessionEpoch,
              grant.proof.read.clockDomain == clockDomain,
              registration.value.matches(grant.scope),
              registration.verifyIdentityAndTargetAbsent(),
              nativeFirstSaveCanonicalLexicalPath(registration.value.targetPath),
              nativeFirstSavePathCommitment(registration.value.targetPath) == grant.scope.targetPathSHA256,
              nativeFirstSaveDirectoryCommitment(registration.value.outputDirectory) == grant.scope.targetDirectorySHA256 else { return nil }
        let requestedValue = nativeFirstSaveActionValueFromIntent(raw["action_intent"], stage: grant.stage)
        guard let requestedContents = nativeFirstSaveRequestedContents(requestedValue,
                  stage: grant.stage, scope: grant.scope),
              grant.stage != .editReceiver || requestedContents != nil,
              let actionIntent = NativeOwnedFirstSaveActionIntent.parse(raw["action_intent"],
                  stage: grant.stage, registration: registration.value,
                  requestedContents: requestedContents, grant: grant,
                  expectedSurface: NativeSurface(id: surfaceID, epoch: surfaceEpoch)) else { return nil }
        let authorization = NativeOwnedFirstSaveAuthorization(grant: grant, registration: registration,
            targetPath: registration.value.targetPath, requestedContents: requestedContents)
        let scopeDigest = nativeFirstSaveSHA256(scopeData)
        let authorityRequest = NativeOwnedFirstSaveAuthorityRequest(
            requestID: actionIntent.intentID,
            grantID: grant.id,
            intentID: actionIntent.intentID,
            attemptID: actionIntent.attemptID,
            rootTaskID: actionIntent.taskID,
            taskRevision: actionIntent.taskRevision,
            rootEpoch: actionIntent.rootEpoch,
            sessionEpoch: actionIntent.sessionEpoch,
            taskID: grant.scope.taskID,
            registrationID: grant.scope.registrationID,
            scopeDigest: scopeDigest,
            permit: actionIntent.permit,
            stopSequence: stopSequence,
            guardRevision: guardRevision,
            clockDomain: clockDomain,
            surface: NativeSurface(id: surfaceID, epoch: surfaceEpoch),
            evidenceID: actionIntent.evidenceID,
            sourceSequence: grant.proof.read.sequence,
            observedMS: grant.proof.read.observedMS,
            issuedMS: grant.issuedMS,
            validUntilMS: grant.expiresMS,
            latestStartMS: actionIntent.latestStartMS,
            durationMS: actionIntent.durationMS,
            dependencies: dependencies,
            stage: grant.stage.rawValue,
            action: grant.stage.action)
        let request = NativeOwnedFirstSaveRequest(authorization: authorization,
            actionIntent: actionIntent, requestID: actionIntent.intentID,
            stopSequence: stopSequence, guardRevision: guardRevision,
            clockDomain: clockDomain, surface: NativeSurface(id: surfaceID, epoch: surfaceEpoch),
            dependencies: dependencies, authorityRequest: authorityRequest)
        guard actionIntent.surface == request.surface,
              authorization.matches(request, sessionEpoch: expectedSessionEpoch) else { return nil }
        _ = nowUnixMS // Startup registration was already OS-identity verified.
        return request
    }
}

private func nativeFirstSaveRevisionMap(_ raw: [String: Any]) -> [String: UInt64]? {
    var result: [String: UInt64] = [:]
    for (name, value) in raw {
        guard nativeID(name), let revision = nativeFirstSaveUInt64(value), revision > 0 else { return nil }
        result[name] = revision
    }
    return result
}

private func nativeFirstSaveActionValueFromIntent(_ value: Any?, stage: NativeFirstSaveStage) -> Any? {
    guard stage == .editReceiver,
          let raw = value as? [String: Any],
          let steps = raw["steps"] as? [[String: Any]], steps.count == 1,
          let primitive = steps[0]["primitive"] as? [String: Any],
          let payload = primitive["payload"] as? [String: Any],
          let action = payload["action"] as? [String: Any] else { return nil }
    return action["value"]
}

struct NativeOwnedFirstSaveTicket: @unchecked Sendable {
    let request: NativeOwnedFirstSaveRequest
    let deadline: UInt64
}

struct NativeOwnedFirstSaveSubmitResponse: Encodable, Sendable {
    let protocol_version = 1
    let kind = "owned_first_save_submit"
    let session_epoch: UInt64
    let request_id: String
    let intent_id: String
    let grant_id: String
    var outcome: String
    var reason: String
    var submitted = false
    var committed_ms: UInt64? = nil
    var returned_ms: UInt64? = nil

    init(sessionEpoch: UInt64, requestID: String, intentID: String, grantID: String,
         outcome: String = "rejected", reason: String) {
        session_epoch = sessionEpoch
        request_id = requestID
        intent_id = intentID
        grant_id = grantID
        self.outcome = outcome
        self.reason = reason
    }
}

private func nativeFirstSaveTaskIdentityMatches(intentTaskID: String,
                                               registrationTaskID: String,
                                               scope: NativeFirstSaveScope) -> Bool {
    intentTaskID == scope.rootTaskID
        && registrationTaskID == scope.taskID
        && nativeFirstSaveFrozenTask(scope.taskID)
}

private func nativeFirstSaveSnapshotsMatch(original: String, current: String,
                                           authorized: String) -> Bool {
    !authorized.isEmpty && original == authorized && current == authorized
}

private func nativeFirstSaveEvidenceMatches(evidenceID: String, intentEvidenceID: String,
                                            authorizedSnapshot: String) -> Bool {
    !authorizedSnapshot.isEmpty
        && evidenceID == authorizedSnapshot
        && intentEvidenceID == authorizedSnapshot
}

private func nativeFirstSaveSessionEpochMatches(scope: NativeFirstSaveScope,
                                                current: UInt64) -> Bool {
    scope.sessionEpoch == current
}

private struct NativeFirstSaveGrantClaim: Hashable, Sendable {
    let grantID: String
    let intentID: String
    let rootTaskID: String
    let taskRevision: UInt64
    let rootEpoch: UInt64
    let attemptID: String
    let sessionEpoch: UInt64
    let taskID: String
    let registrationID: String
}
private struct NativeFirstSaveLedgerState: Sendable {
    var grants = Set<String>()
    var intents = Set<String>()
    var claims = Set<NativeFirstSaveGrantClaim>()
}

/// DeviceMain must retain one ledger for its authority-process lifetime. The
/// bounded ledger is explicit so callers cannot silently recreate it per call.
final class NativeOwnedFirstSaveGrantLedger: @unchecked Sendable {
    private let state = OSAllocatedUnfairLock(initialState: NativeFirstSaveLedgerState())
    private let maximumClaims = 128
    fileprivate func consume(_ grant: NativeFirstSaveGrant) -> Bool {
        let scope = grant.scope
        let claim = NativeFirstSaveGrantClaim(grantID: grant.id, intentID: grant.intentID,
            rootTaskID: scope.rootTaskID, taskRevision: scope.taskRevision, rootEpoch: scope.rootEpoch,
            attemptID: scope.attemptID, sessionEpoch: scope.sessionEpoch, taskID: scope.taskID,
            registrationID: scope.registrationID)
        return state.withLock { value in
            guard value.claims.count < maximumClaims,
                  !value.grants.contains(grant.id), !value.intents.contains(grant.intentID) else { return false }
            value.grants.insert(grant.id)
            value.intents.insert(grant.intentID)
            value.claims.insert(claim)
            return true
        }
    }
}

private func nativeFirstSaveFact(_ value: Any?, stage: NativeFirstSaveStage,
                                 scope: NativeFirstSaveScope,
                                 read: NativeFirstSaveRead) -> NativeFirstSaveFact? {
    guard let raw = value as? [String: Any], let kind = raw["kind"] as? String else { return nil }
    switch (stage, kind) {
    case (.editReceiver, "untitled_receiver"), (.openSavePanel, "edited_receiver"):
        let edited = kind == "edited_receiver"
        let expected: Set<String> = edited
            ? ["kind", "receiver", "value_readback", "plain_text"]
            : ["kind", "receiver", "plain_text"]
        guard nativeFirstSaveExactKeys(raw, expected), raw["plain_text"] as? Bool == true,
              let receiver = nativeFirstSaveReceiver(raw["receiver"], scope: scope, read: read) else { return nil }
        if edited {
            guard let valueReadback = raw["value_readback"] as? [String: Any],
                  nativeFirstSaveExactKeys(valueReadback, ["receiver_object_ref",
                      "receiver_same_cf_as_actual_object_ref", "value_sha256", "value_byte_count", "observed_ms"]),
                  valueReadback["receiver_object_ref"] as? String == receiver.actualObjectRef,
                  valueReadback["receiver_same_cf_as_actual_object_ref"] as? Bool == true,
                  nativeFirstSaveDigest(valueReadback["value_sha256"]) == scope.requestedContentSHA256,
                  nativeFirstSaveUInt32(valueReadback["value_byte_count"]) == scope.requestedContentByteCount,
                  let observed = nativeFirstSaveUInt64(valueReadback["observed_ms"]),
                  observed >= read.observedMS, observed < read.validUntilMS else { return nil }
            return .edited(receiverObjectRef: receiver.actualObjectRef,
                parentObjectRef: receiver.parentObjectRef, parentRole: receiver.parentRole,
                windowID: receiver.windowID, receiverFrame: receiver.frame,
                valueSHA256: scope.requestedContentSHA256,
                valueByteCount: scope.requestedContentByteCount,
                latestObservedMS: max(receiver.latestObservedMS, observed))
        }
        return .untitled(receiverObjectRef: receiver.actualObjectRef,
            parentObjectRef: receiver.parentObjectRef, parentRole: receiver.parentRole,
            windowID: receiver.windowID, receiverFrame: receiver.frame,
            latestObservedMS: receiver.latestObservedMS)
    case (.setDirectory, "save_panel"):
        guard nativeFirstSaveExactKeys(raw, ["kind", "panel"]),
              let panel = NativeFirstSaveLinkedPanel.parse(raw["panel"]) else { return nil }
        return .panel(panel)
    case (.setFilename, "directory_selected"):
        guard nativeFirstSaveExactKeys(raw,
              ["kind", "panel", "observed_directory_sha256", "plain_text"]),
              raw["plain_text"] as? Bool == true,
              let panel = NativeFirstSaveLinkedPanel.parse(raw["panel"]),
              let digest = nativeFirstSaveDigest(raw["observed_directory_sha256"]),
              digest == scope.targetDirectorySHA256 else { return nil }
        return .directory(panel, digest)
    case (.commitSave, "target_selected"):
        guard nativeFirstSaveExactKeys(raw,
              ["kind", "panel", "observed_target_path_sha256", "plain_text"]),
              raw["plain_text"] as? Bool == true,
              let panel = NativeFirstSaveLinkedPanel.parse(raw["panel"]),
              let digest = nativeFirstSaveDigest(raw["observed_target_path_sha256"]),
              digest == scope.targetPathSHA256 else { return nil }
        return .target(panel, digest)
    default:
        return nil
    }
}

private struct NativeFirstSaveReceiver {
    let registrationID: String
    let taskID: String
    let process: NativeFirstSaveProcess
    let windowID: String
    let actualObjectRef: String
    let parentObjectRef: String
    let parentRole: String
    let frame: NativeFirstSaveFrame
    let latestObservedMS: UInt64
}

private func nativeFirstSaveReceiver(_ value: Any?, scope: NativeFirstSaveScope,
                                     read: NativeFirstSaveRead) -> NativeFirstSaveReceiver? {
    let keys: Set<String> = ["registration_id", "task_id", "profile", "provenance", "process",
        "window_id", "window_object_ref", "window_frame", "actual_object_ref", "receiver_frame",
        "application_focused_object_ref", "system_focused_object_ref", "ancestry", "owned_window_count",
        "eligible_receiver_count", "scope_complete", "profile_eligible", "marked_range_stable_unmarked",
        "observer_state", "secure", "ax_document", "role", "subrole", "enabled", "focused",
        "value_settable", "marked_range_before", "marked_range_after"]
    guard let raw = value as? [String: Any], nativeFirstSaveExactKeys(raw, keys),
          let registration = nativeFirstSaveString(raw["registration_id"], max: 256),
          let task = nativeFirstSaveString(raw["task_id"], max: 32),
          raw["profile"] as? String == "owned_untitled_text_edit_receiver_v1",
          let provenance = raw["provenance"] as? [String: Any],
          nativeFirstSaveExactKeys(provenance, ["identity_boundary", "snapshot_id", "source_sequence",
              "observed_ms", "valid_until_ms", "clock_domain"]),
          let boundary = provenance["identity_boundary"] as? [String: Any],
          nativeFirstSaveExactKeys(boundary, ["namespace", "generation"]),
          boundary["namespace"] as? String == read.identityNamespace,
          nativeFirstSaveUInt64(boundary["generation"]) == read.identityGeneration,
          provenance["snapshot_id"] as? String == read.snapshotID,
          nativeFirstSaveUInt64(provenance["source_sequence"]) == read.sequence,
          nativeFirstSaveUInt64(provenance["observed_ms"]) == read.observedMS,
          nativeFirstSaveUInt64(provenance["valid_until_ms"]) == read.validUntilMS,
          provenance["clock_domain"] as? String == read.clockDomain,
          NativeFirstSaveProcess.parse(raw["process"]) == scope.ownerProcess,
          let window = nativeFirstSaveWindowID(raw["window_id"]),
          let windowRef = nativeFirstSaveString(raw["window_object_ref"], max: 256),
          let windowFrame = NativeFirstSaveFrame.parse(raw["window_frame"]),
          let actual = nativeFirstSaveString(raw["actual_object_ref"], max: 256),
          let receiverFrame = NativeFirstSaveFrame.parse(raw["receiver_frame"]),
          raw["application_focused_object_ref"] as? String == actual,
          raw["system_focused_object_ref"] as? String == actual,
          let ancestry = raw["ancestry"] as? [[String: Any]], !ancestry.isEmpty, ancestry.count <= 8,
          nativeFirstSaveExactKeys(ancestry[0], ["object_ref", "role"]),
          let parent = nativeFirstSaveString(ancestry[0]["object_ref"], max: 256),
          let parentRole = nativeFirstSaveString(ancestry[0]["role"], max: 128),
          nativeFirstSaveUInt32(raw["owned_window_count"]) == 1,
          nativeFirstSaveUInt32(raw["eligible_receiver_count"]) == 1,
          raw["scope_complete"] as? Bool == true, raw["profile_eligible"] as? Bool == true,
          raw["marked_range_stable_unmarked"] as? Bool == true,
          raw["observer_state"] as? String == "continuous", raw["secure"] as? Bool == false,
          registration == scope.registrationID, task == scope.taskID,
          window == scope.ownerWindowID, nativeFirstSaveValidID(windowRef),
          nativeFirstSaveValidID(actual), nativeFirstSaveValidID(parent),
          receiverFrameIsInside(receiverFrame, windowFrame),
          nativeFirstSaveReceiverPropertiesAreValid(raw),
          let documentReads = raw["ax_document"] as? [String: Any],
          nativeFirstSaveExactKeys(documentReads, ["before", "after"]),
          let beforeRead = nativeFirstSaveUntitledPathRead(documentReads["before"]),
          let afterRead = nativeFirstSaveUntitledPathRead(documentReads["after"]),
          beforeRead.observedMS >= read.observedMS,
          afterRead.observedMS >= beforeRead.observedMS,
          afterRead.observedMS < read.validUntilMS,
          let beforeMarked = nativeFirstSaveMarkedRange(raw["marked_range_before"], receiverRef: actual),
          let afterMarked = nativeFirstSaveMarkedRange(raw["marked_range_after"], receiverRef: actual),
          beforeMarked.0 >= read.observedMS, afterMarked.0 >= beforeMarked.0,
          afterMarked.0 < read.validUntilMS else { return nil }
    return NativeFirstSaveReceiver(registrationID: registration, taskID: task,
        process: scope.ownerProcess, windowID: window, actualObjectRef: actual,
        parentObjectRef: parent, parentRole: parentRole, frame: receiverFrame,
        latestObservedMS: max(afterRead.observedMS, afterMarked.0))
}

private func nativeFirstSaveReceiverPropertiesAreValid(_ raw: [String: Any]) -> Bool {
    guard let role = raw["role"] as? [String: Any],
          nativeFirstSaveExactKeys(role, ["status", "value"]),
          role["status"] as? String == "value", role["value"] as? String == "AXTextArea",
          let enabled = raw["enabled"] as? [String: Any],
          nativeFirstSaveExactKeys(enabled, ["status", "value"]),
          enabled["status"] as? String == "value", enabled["value"] as? Bool == true,
          let focused = raw["focused"] as? [String: Any],
          nativeFirstSaveExactKeys(focused, ["status", "value"]),
          focused["status"] as? String == "value", focused["value"] as? Bool == true,
          let settable = raw["value_settable"] as? [String: Any],
          nativeFirstSaveExactKeys(settable, ["status", "value"]),
          settable["status"] as? String == "value", settable["value"] as? Bool == true else { return false }
    return true
}

private struct NativeFirstSaveTimedRead { let observedMS: UInt64 }
private func nativeFirstSaveUntitledPathRead(_ value: Any?) -> NativeFirstSaveTimedRead? {
    guard let raw = value as? [String: Any],
          nativeFirstSaveExactKeys(raw, ["status", "observed_ms", "timely"]),
          let status = raw["status"] as? [String: Any],
          nativeFirstSaveAllowedKeys(status, required: ["status", "code"], optional: []),
          let tag = status["status"] as? String, let code = nativeFirstSaveInt32(status["code"]),
          (tag == "no_value" && code == -25212) || (tag == "unsupported" && code == -25205),
          let observed = nativeFirstSaveUInt64(raw["observed_ms"]), observed > 0,
          raw["timely"] as? Bool == true else { return nil }
    return NativeFirstSaveTimedRead(observedMS: observed)
}

private func nativeFirstSaveMarkedRange(_ value: Any?, receiverRef: String) -> (UInt64, Bool)? {
    guard let raw = value as? [String: Any],
          nativeFirstSaveExactKeys(raw, ["receiver_object_ref", "receiver_same_cf_as_actual_object_ref",
              "observed_ms", "observation"]),
          raw["receiver_object_ref"] as? String == receiverRef,
          raw["receiver_same_cf_as_actual_object_ref"] as? Bool == true,
          let observed = nativeFirstSaveUInt64(raw["observed_ms"]),
          let observation = raw["observation"] as? [String: Any],
          nativeFirstSaveExactKeys(observation, ["status", "value"]),
          observation["status"] as? String == "value",
          let range = observation["value"] as? [String: Any],
          nativeFirstSaveExactKeys(range, ["location", "length"]),
          let location = nativeFirstSaveInt64(range["location"]), location >= 0,
          nativeFirstSaveInt64(range["length"]) == 0 else { return nil }
    return (observed, true)
}

private func receiverFrameIsInside(_ inner: NativeFirstSaveFrame, _ outer: NativeFirstSaveFrame) -> Bool {
    inner.x >= outer.x && inner.y >= outer.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height
}

private func nativeFirstSaveActionValue(stage: NativeFirstSaveStage,
                                        registration: NativeFirstSaveRegistration,
                                        contents: String?) -> String? {
    switch stage {
    case .editReceiver: contents
    case .setDirectory: registration.outputDirectory
    case .setFilename: registration.documentName
    case .openSavePanel, .commitSave: nil
    }
}

private func nativeFirstSaveAuthorizationDeadline(grant: NativeFirstSaveGrant,
                                                  sourceOrigin: UInt64,
                                                  monotonicNow: UInt64) -> UInt64 {
    guard grant.expiresMS > sourceOrigin else { return monotonicNow }
    let (deadline, overflow) = monotonicNow.addingReportingOverflow(grant.expiresMS - sourceOrigin)
    return overflow ? monotonicNow : deadline
}

private func nativeFirstSavePathCommitment(_ path: String) -> String? {
    guard nativeFirstSaveCanonicalLexicalPath(path) else { return nil }
    return nativeFirstSaveSHA256(Data("computer-use-owned-first-save-target-v1\n".utf8) + Data(path.utf8))
}
private func nativeFirstSaveDirectoryCommitment(_ path: String) -> String? {
    nativeFirstSaveDomainCommitment("computer-use-owned-first-save-directory-v1\n", path)
}
private func nativeFirstSaveDomainCommitment(_ domain: String, _ value: String) -> String? {
    guard nativeFirstSaveCanonicalAbsolutePath(value) else { return nil }
    return nativeFirstSaveSHA256(Data(domain.utf8) + Data(value.utf8))
}
private func nativeFirstSaveSHA256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func nativeFirstSaveRequestedContents(_ value: Any?, stage: NativeFirstSaveStage,
                                              scope: NativeFirstSaveScope) -> String?? {
    if stage != .editReceiver { return value == nil ? .some(nil) : nil }
    guard let contents = value as? String, !contents.isEmpty, !contents.contains("\0"),
          contents.utf8.count <= 2_048, UInt32(contents.utf8.count) == scope.requestedContentByteCount,
          !contents.unicodeScalars.contains(where: {
              CharacterSet.controlCharacters.contains($0) && !["\n", "\r", "\t"].contains(String($0))
          }), nativeFirstSaveSHA256(Data(contents.utf8)) == scope.requestedContentSHA256 else { return nil }
    return .some(contents)
}

private func nativeFirstSaveOpenVerifiedDirectory(_ registration: NativeFirstSaveRegistration) -> Int32? {
    guard nativeFirstSaveCanonicalAbsolutePath(registration.outputDirectory),
          let temporary = nativeFirstSaveRealPath(NSTemporaryDirectory()),
          registration.outputDirectory.hasPrefix(temporary.hasSuffix("/") ? temporary : temporary + "/") else { return nil }
    let fd = open(registration.outputDirectory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0, nativeFirstSaveDirectoryIdentity(fd, registration),
          nativeFirstSaveDirectoryPathIdentity(registration) else {
        if fd >= 0 { _ = close(fd) }
        return nil
    }
    return fd
}

private func nativeFirstSaveDirectoryIdentity(_ fd: Int32,
                                              _ registration: NativeFirstSaveRegistration) -> Bool {
    var info = stat()
    return fstat(fd, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
        && info.st_uid == getuid() && (info.st_mode & 0o777) == 0o700
        && info.st_dev >= 0 && info.st_ino >= 0
        && UInt64(info.st_dev) == registration.directoryDev
        && UInt64(info.st_ino) == registration.directoryIno
}
private func nativeFirstSaveDirectoryPathIdentity(_ registration: NativeFirstSaveRegistration) -> Bool {
    guard nativeFirstSaveCanonicalAbsolutePath(registration.outputDirectory) else { return false }
    var info = stat()
    return lstat(registration.outputDirectory, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
        && info.st_uid == getuid() && (info.st_mode & 0o777) == 0o700
        && info.st_dev >= 0 && info.st_ino >= 0
        && UInt64(info.st_dev) == registration.directoryDev
        && UInt64(info.st_ino) == registration.directoryIno
}
private func nativeFirstSaveProcessIdentityIsCurrent(_ registration: NativeFirstSaveRegistration) -> Bool {
    let pid = Int32(registration.process.pid)
    guard DeviceProcessStamp.read(pid) == registration.process.deviceStamp,
          let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
          app.bundleIdentifier == registration.bundleID,
          nativeFirstSaveExecutablePath(registration.process.pid) == registration.executablePath else { return false }
    return true
}
private func nativeFirstSaveExecutablePath(_ pid: UInt32) -> String? {
    guard pid > 0, pid <= UInt32(Int32.max) else { return nil }
    var buffer = [CChar](repeating: 0, count: 4_096)
    let count = buffer.withUnsafeMutableBufferPointer { proc_pidpath(pid_t(pid), $0.baseAddress, UInt32($0.count)) }
    guard count > 0 else { return nil }
    let end = buffer.firstIndex(of: 0) ?? buffer.endIndex
    return String(bytes: buffer[..<end].map { UInt8(bitPattern: $0) }, encoding: .utf8)
}
private func nativeFirstSaveWindowIDFor(pid: pid_t, frame: CGRect) -> String? {
    guard let windows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements],
            kCGNullWindowID) as? [[String: Any]] else { return nil }
    let matches = windows.compactMap { info -> String? in
        guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              let number = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value, number > 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              NativeFirstSaveFrame(rect).matches(NativeFirstSaveFrame(frame)) else { return nil }
        return "window-\(number)"
    }
    return matches.count == 1 ? matches[0] : nil
}
private func nativeFirstSaveCanonicalLexicalPath(_ path: String) -> Bool {
    guard path.hasPrefix("/"), path.utf8.count <= 4_096,
          !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return false }
    let components = path.split(separator: "/", omittingEmptySubsequences: false)
    return components.count > 1 && components.dropFirst().allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
}
private func nativeFirstSaveCanonicalAbsolutePath(_ path: String) -> Bool {
    nativeFirstSaveCanonicalLexicalPath(path) && nativeFirstSaveRealPath(path) == path
}
private func nativeFirstSaveRealPath(_ path: String) -> String? {
    guard let resolved = path.withCString({ realpath($0, nil) }) else { return nil }
    defer { free(resolved) }
    return String(cString: resolved)
}
private func nativeFirstSaveFilename(_ taskID: String) -> String? {
    guard nativeFirstSaveFrozenTask(taskID) else { return nil }
    return "cu-mvp-textedit-\(String(taskID.suffix(2))).txt"
}
private func nativeFirstSaveFrozenTask(_ taskID: String) -> Bool {
    (1...10).contains { taskID == String(format: "TEXTEDIT-%02d", $0) }
}
private func nativeFirstSaveWindowID(_ value: Any?) -> String? {
    guard let string = nativeFirstSaveString(value, max: 64), string.hasPrefix("window-"),
          let number = UInt32(string.dropFirst("window-".count)), number > 0,
          string == "window-\(number)" else { return nil }
    return string
}
private func nativeFirstSaveUUID(_ value: String) -> Bool {
    UUID(uuidString: value)?.uuidString.lowercased() == value
}
private func nativeFirstSaveValidID(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 256
        && value.unicodeScalars.allSatisfy { !CharacterSet.controlCharacters.contains($0) }
}
private func nativeFirstSaveDigest(_ value: Any?) -> String? {
    guard let string = value as? String, string.utf8.count == 64,
          string.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }) else { return nil }
    return string
}
private func nativeFirstSaveString(_ value: Any?, max: Int) -> String? {
    guard let string = value as? String, !string.isEmpty, string.utf8.count <= max,
          !string.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return nil }
    return string
}
private func nativeFirstSaveOptionalString(_ value: Any?, max: Int) -> String?? {
    guard let value else { return .some(nil) }
    guard let string = value as? String, !string.isEmpty, string.utf8.count <= max,
          !string.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return nil }
    return .some(string)
}
private func nativeFirstSaveUInt64(_ value: Any?) -> UInt64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite, number.doubleValue >= 0,
          number.doubleValue.rounded(.towardZero) == number.doubleValue,
          number.doubleValue <= Double(UInt64.max) else { return nil }
    return number.uint64Value
}
private func nativeFirstSaveUInt32(_ value: Any?) -> UInt32? {
    guard let value = nativeFirstSaveUInt64(value), value <= UInt64(UInt32.max) else { return nil }
    return UInt32(value)
}
private func nativeFirstSaveUInt16(_ value: Any?) -> UInt16? {
    guard let value = nativeFirstSaveUInt64(value), value <= UInt64(UInt16.max) else { return nil }
    return UInt16(value)
}
private func nativeFirstSaveUInt8(_ value: Any?) -> UInt8? {
    guard let value = nativeFirstSaveUInt64(value), value <= UInt64(UInt8.max) else { return nil }
    return UInt8(value)
}
private func nativeFirstSaveInt32(_ value: Any?) -> Int32? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite, number.doubleValue.rounded(.towardZero) == number.doubleValue,
          number.doubleValue >= Double(Int32.min), number.doubleValue <= Double(Int32.max) else { return nil }
    return number.int32Value
}
private func nativeFirstSaveInt64(_ value: Any?) -> Int64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite, number.doubleValue.rounded(.towardZero) == number.doubleValue,
          number.doubleValue >= Double(Int64.min), number.doubleValue <= Double(Int64.max) else { return nil }
    return number.int64Value
}
private func nativeFirstSaveDouble(_ value: Any?) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite else { return nil }
    return number.doubleValue
}
private func nativeFirstSaveExactKeys(_ raw: [String: Any], _ expected: Set<String>) -> Bool {
    Set(raw.keys) == expected
}
private func nativeFirstSaveExactKeys(_ raw: [String: Any], _ expected: [String]) -> Bool {
    Set(raw.keys) == Set(expected)
}
private func nativeFirstSaveAllowedKeys(_ raw: [String: Any], required: Set<String>,
                                        optional: Set<String>) -> Bool {
    let keys = Set(raw.keys)
    return required.isSubset(of: keys) && keys.isSubset(of: required.union(optional))
}
private func nativeFirstSaveMap<T>(_ values: [Any], _ transform: (Any?) -> T?) -> [T]? {
    var result: [T] = []
    result.reserveCapacity(values.count)
    for value in values {
        guard let parsed = transform(value) else { return nil }
        result.append(parsed)
    }
    return result
}

private struct NativeFirstSaveSnapshot {
    let processStamp: DeviceProcessStamp
    let ownerWindowID: String
    let panelWindowID: String?
    let parent: AXUIElement
    let target: AXUIElement
    let children: [AXUIElement]
    let receiverValueSHA256: String?
    let formatPlain: Bool
    func sameGraph(as other: NativeFirstSaveSnapshot) -> Bool {
        processStamp == other.processStamp && ownerWindowID == other.ownerWindowID
            && panelWindowID == other.panelWindowID && CFEqual(parent, other.parent)
            && CFEqual(target, other.target) && children.count == other.children.count
            && zip(children, other.children).allSatisfy { CFEqual($0.0, $0.1) }
            && receiverValueSHA256 == other.receiverValueSHA256 && formatPlain == other.formatPlain
    }
}

private struct NativeFirstSaveRawRead {
    let error: AXError
    let value: CFTypeRef?
}
private enum NativeFirstSaveReadError: Error {
    case unavailable
    case noValue
    case unsupported
}

private let nativeFirstSaveLeafRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSecureTextField", "AXMenuItem",
    "AXStaticText", "AXImage", "AXCheckBox", "AXRadioButton", "AXSlider",
    "AXProgressIndicator", "AXScrollBar", "AXSplitter",
]

private final class NativeOwnedFirstSaveReader {
    private let authorization: NativeOwnedFirstSaveAuthorization
    private let deadlineMS: UInt64
    private let ownerPID: pid_t
    private let processStamp: DeviceProcessStamp

    init?(authorization: NativeOwnedFirstSaveAuthorization, deadlineMS: UInt64) {
        let registration = authorization.registration.value
        ownerPID = pid_t(registration.process.pid)
        processStamp = registration.process.deviceStamp
        self.authorization = authorization
        self.deadlineMS = deadlineMS
        guard beforeDeadline(), DeviceProcessStamp.read(ownerPID) == processStamp,
              let app = NSRunningApplication(processIdentifier: ownerPID), !app.isTerminated,
              app.bundleIdentifier == registration.bundleID,
              nativeFirstSaveExecutablePath(registration.process.pid) == registration.executablePath else { return nil }
    }

    func read() -> NativeFirstSaveSnapshot? {
        do {
            guard beforeDeadline(), AXIsProcessTrusted(),
                  authorization.registration.verifyIdentityAndTargetAbsent(),
                  let app = application(ownerPID),
                  let (ownerWindowID, ownerWindow) = uniqueOwnerWindow(app),
                  ownerWindowID == authorization.grant.scope.ownerWindowID,
                  let formatPlain = plainTextFormatIsCurrent(app), formatPlain,
                  DeviceProcessStamp.read(ownerPID) == processStamp else { return nil }
            let panel: (AXUIElement, String, pid_t, DeviceProcessStamp)?
            if authorization.grant.stage.isPanelStage {
                guard let panelEvidence = authorization.grant.proof.panelFact,
                      let linked = linkedPanel(ownerApp: app, ownerWindow: ownerWindow,
                          evidence: panelEvidence) else { return nil }
                panel = linked
            } else {
                guard noSavePanel(ownerWindow: ownerWindow) else { return nil }
                panel = nil
            }
            let evidence = authorization.grant.proof.target
            let searchRoot: AXUIElement
            if authorization.grant.stage == .openSavePanel {
                guard let menu = fileMenu(app) else { return nil }
                searchRoot = menu
            } else if let panel {
                searchRoot = panel.0
            } else {
                searchRoot = ownerWindow
            }
            guard let found = uniqueTarget(stage: authorization.grant.stage,
                    parentRole: evidence.parentRole,
                    root: searchRoot, evidence: evidence),
                  validateStageFacts(app: app, ownerWindow: ownerWindow,
                      panel: panel, target: found.target),
                  beforeDeadline(), DeviceProcessStamp.read(ownerPID) == processStamp else { return nil }
            let receiverHash: String?
            if authorization.grant.stage == .openSavePanel {
                guard let receiverFacts = authorization.grant.proof.receiverFacts,
                      let receiver = findUniqueReceiver(ownerWindow,
                          parentRole: receiverFacts.3, frame: receiverFacts.2),
                      let current = try? string(receiver, kAXValueAttribute) else { return nil }
                receiverHash = nativeFirstSaveSHA256(Data(current.utf8))
            } else if authorization.grant.stage == .editReceiver {
                receiverHash = nativeFirstSaveSHA256(Data((try string(found.target, kAXValueAttribute)).utf8))
            } else {
                receiverHash = nil
            }
            return NativeFirstSaveSnapshot(processStamp: processStamp,
                ownerWindowID: ownerWindowID, panelWindowID: panel?.1,
                parent: found.parent, target: found.target, children: found.children,
                receiverValueSHA256: receiverHash, formatPlain: true)
        } catch { return nil }
    }

    func revalidate(_ original: NativeFirstSaveSnapshot) -> NativeFirstSaveSnapshot? {
        guard let current = read(), original.sameGraph(as: current) else { return nil }
        return current
    }

    func inputCapabilityIsCurrent(_ snapshot: NativeFirstSaveSnapshot) -> Bool {
        do {
            guard beforeDeadline(), try bool(snapshot.target, kAXEnabledAttribute),
                  try !isSecure(snapshot.target) else { return false }
            switch authorization.grant.stage {
            case .editReceiver, .setDirectory, .setFilename:
                return try isSettable(snapshot.target, kAXValueAttribute)
            case .openSavePanel, .commitSave:
                return try actionAvailable(snapshot.target, kAXPressAction as String)
            }
        } catch { return false }
    }

    func execute(_ snapshot: NativeFirstSaveSnapshot) -> Bool {
        guard let latest = revalidate(snapshot), latest.sameGraph(as: snapshot),
              inputCapabilityIsCurrent(latest),
              authorization.registration.verifyIdentityAndTargetAbsent(),
              DeviceProcessStamp.read(ownerPID) == processStamp,
              beforeDeadline() else { return false }
        switch authorization.grant.stage {
        case .editReceiver, .setDirectory, .setFilename:
            guard let value = nativeFirstSaveActionValue(stage: authorization.grant.stage,
                    registration: authorization.registration.value, contents: authorization.requestedContents),
                  beforeDeadline(),
                  AXUIElementSetAttributeValue(latest.target, kAXValueAttribute as CFString,
                    value as CFString) == .success else { return false }
            return true
        case .openSavePanel, .commitSave:
            guard beforeDeadline(),
                  AXUIElementPerformAction(latest.target, kAXPressAction as CFString) == .success else { return false }
            return true
        }
    }

    private func validateStageFacts(app: AXUIElement, ownerWindow: AXUIElement,
                                    panel: (AXUIElement, String, pid_t, DeviceProcessStamp)?,
                                    target: AXUIElement) -> Bool {
        do {
            let stage = authorization.grant.stage
            if stage.requiresOwnerDocumentAbsence {
                guard try documentPathIsAbsent(ownerWindow) else { return false }
            }
            guard try !isSecure(target), try bool(target, kAXEnabledAttribute) else { return false }
            if stage == .editReceiver {
                guard try markedRangeIsUnmarked(target),
                      try string(target, kAXValueAttribute).isEmpty else { return false }
            } else if stage == .openSavePanel {
                guard let receiverFacts = authorization.grant.proof.receiverFacts,
                      let receiver = findUniqueReceiver(ownerWindow, parentRole: receiverFacts.3,
                          frame: receiverFacts.2),
                      receiverMatchesAuthorizedContent(receiver) else {
                    return false
                }
            } else {
                guard let panel, panel.1 == authorization.grant.proof.expectedPanelWindowID,
                      let receiver = findUniqueOrdinaryTextReceiver(ownerWindow),
                      receiverMatchesAuthorizedContent(receiver) else { return false }
                if stage == .setFilename || stage == .commitSave {
                    guard exactlyOnePanelField(panel.0, stage: .setDirectory,
                            value: authorization.registration.value.outputDirectory,
                            expectedDirectoryHash: authorization.grant.scope.targetDirectorySHA256) else { return false }
                }
                if stage == .commitSave {
                    guard exactlyOnePanelField(panel.0, stage: .setFilename,
                            value: authorization.registration.value.documentName,
                            expectedDirectoryHash: nil),
                          authorization.registration.verifyTargetAbsent(),
                          nativeFirstSavePathCommitment(authorization.registration.value.targetPath)
                            == authorization.grant.scope.targetPathSHA256 else { return false }
                }
            }
            return beforeDeadline() && DeviceProcessStamp.read(ownerPID) == processStamp
        } catch { return false }
    }

    private func findUniqueReceiver(_ window: AXUIElement, parentRole: String,
                                   frame: NativeFirstSaveFrame) -> AXUIElement? {
        do {
            let nodes = try descendants(window, maximum: 512)
            let candidates = try nodes.filter { node in
                guard try string(node, kAXRoleAttribute) == kAXTextAreaRole,
                      let nodeFrame = try frameOf(node), frame.matches(NativeFirstSaveFrame(nodeFrame)),
                      let parent = try? element(node, kAXParentAttribute),
                      try string(parent, kAXRoleAttribute) == parentRole else { return false }
                return true
            }
            guard candidates.count == 1, let candidate = candidates.first,
                  try isOrdinaryUnmarkedTextReceiver(candidate) else { return nil }
            return candidate
        } catch { return nil }
    }

    private func findUniqueOrdinaryTextReceiver(_ window: AXUIElement) -> AXUIElement? {
        do {
            let nodes = try descendants(window, maximum: 512)
            let candidates = try nodes.filter {
                try string($0, kAXRoleAttribute) == kAXTextAreaRole
            }
            guard candidates.count == 1, let candidate = candidates.first,
                  try isOrdinaryUnmarkedTextReceiver(candidate) else { return nil }
            return candidate
        } catch { return nil }
    }

    private func isOrdinaryUnmarkedTextReceiver(_ receiver: AXUIElement) throws -> Bool {
        guard try string(receiver, kAXRoleAttribute) == kAXTextAreaRole,
              try !isSecure(receiver), try markedRangeIsUnmarked(receiver),
              try frameOf(receiver) != nil else { return false }
        return true
    }

    private func receiverMatchesAuthorizedContent(_ receiver: AXUIElement) -> Bool {
        do {
            guard try isOrdinaryUnmarkedTextReceiver(receiver),
                  let value = try? string(receiver, kAXValueAttribute) else { return false }
            return nativeFirstSaveContentMatches(value, scope: authorization.grant.scope)
        } catch { return false }
    }

    private func exactlyOnePanelField(_ panel: AXUIElement, stage: NativeFirstSaveStage,
                                      value: String,
                                      expectedDirectoryHash: String?) -> Bool {
        do {
            let nodes = try descendants(panel, maximum: 256)
            let matches = try nodes.filter { node in
                guard try string(node, kAXRoleAttribute) == kAXTextFieldRole else { return false }
                let identifier = try optionalString(node, kAXIdentifierAttribute)
                let description = try optionalString(node, kAXDescriptionAttribute)
                let title = try optionalString(node, kAXTitleAttribute)
                let label = nativeFirstSaveTargetLabel(description: description,
                    title: title, stage: stage)
                return nativeFirstSavePanelFieldSelectorMatches(identifier: identifier,
                    label: label, stage: stage)
            }
            guard matches.count == 1, let field = matches.first,
                  let current = try? string(field, kAXValueAttribute), current == value else { return false }
            if let expectedDirectoryHash {
                return nativeFirstSaveDirectoryCommitment(current) == expectedDirectoryHash
            }
            return true
        } catch { return false }
    }

    private func linkedPanel(ownerApp: AXUIElement, ownerWindow: AXUIElement,
                             evidence: NativeFirstSaveLinkedPanel)
        -> (AXUIElement, String, pid_t, DeviceProcessStamp)? {
        do {
            guard evidence.ownerProcess == authorization.grant.scope.ownerProcess,
                  evidence.ownerWindowID == authorization.grant.scope.ownerWindowID,
                  evidence.ownerProcess == authorization.registration.value.process else { return nil }
            let sheets = try elements(ownerWindow, nativeFirstSaveSheetsAttribute, maximum: 1)
            guard sheets.count == 1, let sheet = sheets.first,
                  let parent = try optionalElement(sheet, kAXParentAttribute), CFEqual(parent, ownerWindow),
                  let panelPID = processID(sheet), UInt32(panelPID) == evidence.panelProcess.pid,
                  DeviceProcessStamp.read(panelPID) == evidence.panelProcess.deviceStamp,
                  let panelApp = application(panelPID),
                  let panelFrame = try frameOf(sheet),
                  nativeFirstSaveWindowIDFor(pid: panelPID, frame: panelFrame) == evidence.panelWindowID,
                  try elements(panelApp, kAXWindowsAttribute, maximum: 64).contains(where: { CFEqual($0, sheet) }),
                  evidence.panelWindowID == evidence.ownerSheetWindowIDs.first,
                  evidence.parentWindowID == evidence.ownerWindowID,
                  evidence.appFocusedWindowID == evidence.panelWindowID,
                  evidence.systemFocusedWindowID == evidence.panelWindowID,
                  focusedWindowID(ownerApp) == evidence.panelWindowID,
                  systemFocusedWindowID() == evidence.panelWindowID,
                  nativeFirstSaveFrontmostPIDIsAllowed(ownerPID: ownerPID, panelPID: panelPID) else { return nil }
            return (sheet, evidence.panelWindowID, panelPID, evidence.panelProcess.deviceStamp)
        } catch { return nil }
    }

    private func noSavePanel(ownerWindow: AXUIElement) -> Bool {
        do {
            let sheets = try optionalElements(ownerWindow, nativeFirstSaveSheetsAttribute, maximum: 1)
            return sheets == nil || sheets?.isEmpty == true
        } catch { return false }
    }

    private func uniqueOwnerWindow(_ app: AXUIElement) -> (String, AXUIElement)? {
        do {
            let windows = try elements(app, kAXWindowsAttribute, maximum: 64)
            let matches = try windows.compactMap { candidate -> (String, AXUIElement)? in
                guard try string(candidate, kAXRoleAttribute) == kAXWindowRole,
                      let rect = try frameOf(candidate),
                      let windowID = nativeFirstSaveWindowIDFor(pid: ownerPID, frame: rect) else { return nil }
                return (windowID, candidate)
            }.filter { $0.0 == authorization.grant.scope.ownerWindowID }
            guard matches.count == 1 else { return nil }
            if !authorization.grant.stage.isPanelStage,
               focusedWindowID(app) != authorization.grant.scope.ownerWindowID { return nil }
            return matches.first
        } catch { return nil }
    }

    private func plainTextFormatIsCurrent(_ app: AXUIElement) -> Bool? {
        do {
            guard let menuBar = try optionalElement(app, kAXMenuBarAttribute),
                  try string(menuBar, kAXRoleAttribute) == kAXMenuBarRole else { return nil }
            let topItems = try elements(menuBar, kAXChildrenAttribute, maximum: 64)
            guard !topItems.isEmpty,
                  try topItems.allSatisfy({ try string($0, kAXRoleAttribute) == kAXMenuItemRole
                      && CFEqual(try element($0, kAXParentAttribute), menuBar) }) else { return nil }
            let formats = try topItems.filter { try string($0, kAXTitleAttribute) == "Format" }
            guard formats.count == 1,
                  let formatChildren = try optionalElements(formats[0], kAXChildrenAttribute, maximum: 64),
                  !formatChildren.isEmpty,
                  try formatChildren.allSatisfy({ CFEqual(try element($0, kAXParentAttribute), formats[0]) }) else { return nil }
            let items: [AXUIElement]
            if formatChildren.count == 1, try string(formatChildren[0], kAXRoleAttribute) == kAXMenuRole {
                items = try elements(formatChildren[0], kAXChildrenAttribute, maximum: 64)
            } else { items = formatChildren }
            guard !items.isEmpty, items.count <= 64 else { return nil }
            let hasNestedMenu: Bool
            if formatChildren.count == 1 {
                hasNestedMenu = try string(formatChildren[0], kAXRoleAttribute) == kAXMenuRole
            } else {
                hasNestedMenu = false
            }
            let itemParent = hasNestedMenu ? formatChildren[0] : formats[0]
            guard try items.allSatisfy({ CFEqual(try element($0, kAXParentAttribute), itemParent) }) else { return nil }
            var enabledRich = 0
            var makePlain = 0
            for item in items {
                guard try string(item, kAXRoleAttribute) == kAXMenuItemRole else { return nil }
                let title = try string(item, kAXTitleAttribute)
                if title == "Make Rich Text", try bool(item, kAXEnabledAttribute) { enabledRich += 1 }
                if title == "Make Plain Text" { makePlain += 1 }
            }
            return enabledRich == 1 && makePlain == 0
        } catch { return nil }
    }

    private func fileMenu(_ app: AXUIElement) -> AXUIElement? {
        do {
            guard let menuBar = try optionalElement(app, kAXMenuBarAttribute),
                  try string(menuBar, kAXRoleAttribute) == kAXMenuBarRole else { return nil }
            let top = try elements(menuBar, kAXChildrenAttribute, maximum: 64)
            let fileItems = try top.filter { try string($0, kAXRoleAttribute) == kAXMenuItemRole
                && string($0, kAXTitleAttribute) == "File" }
            guard fileItems.count == 1,
                  let children = try optionalElements(fileItems[0], kAXChildrenAttribute, maximum: 4),
                  children.count == 1, try string(children[0], kAXRoleAttribute) == kAXMenuRole else { return nil }
            return children[0]
        } catch { return nil }
    }

    private func uniqueTarget(stage: NativeFirstSaveStage, parentRole: String,
                              root: AXUIElement, evidence: NativeFirstSaveTarget)
        -> (parent: AXUIElement, target: AXUIElement, children: [AXUIElement])? {
        do {
            let candidates = try descendants(root, maximum: 512)
            var found: [(AXUIElement, AXUIElement, [AXUIElement])] = []
            for parent in candidates where try string(parent, kAXRoleAttribute) == parentRole {
                let children: [AXUIElement]
                do { children = try elements(parent, kAXChildrenAttribute, maximum: 128) }
                catch { continue }
                guard children.count == evidence.children.count,
                      children.indices.contains(evidence.targetIndex) else { continue }
                let facts = try children.enumerated().map { entry in
                    try childFact(entry.element, stage: stage,
                        isTarget: entry.offset == evidence.targetIndex)
                }
                guard facts.indices.allSatisfy({ index in
                    facts[index].matchesNative(evidence.children[index], stage: stage,
                        isTarget: index == evidence.targetIndex)
                }) else { continue }
                let target = children[evidence.targetIndex]
                guard try string(target, kAXRoleAttribute) == stage.targetRole,
                      CFEqual(try element(target, kAXParentAttribute), parent) else { continue }
                found.append((parent, target, children))
            }
            return found.count == 1 ? found.first : nil
        } catch { return nil }
    }

    private func childFact(_ element: AXUIElement, stage: NativeFirstSaveStage,
                          isTarget: Bool) throws -> NativeFirstSaveChild {
        let role = try string(element, kAXRoleAttribute)
        let identifier = try optionalString(element, kAXIdentifierAttribute)
        let label: String?
        if isTarget {
            let description = try optionalString(element, kAXDescriptionAttribute)
            let title = try optionalString(element, kAXTitleAttribute)
            label = nativeFirstSaveTargetLabel(description: description, title: title,
                stage: stage)
        } else {
            label = nil
        }
        guard let rect = try frameOf(element) else { throw NativeFirstSaveReadError.unavailable }
        return NativeFirstSaveChild(objectRef: "native-local", role: role,
            identifier: identifier, label: label, frame: NativeFirstSaveFrame(rect))
    }

    private func descendants(_ root: AXUIElement, maximum: Int) throws -> [AXUIElement] {
        var pending: [(AXUIElement, Int)] = [(root, 0)]
        var visited: [AXUIElement] = []
        while let (current, depth) = pending.popLast() {
            guard beforeDeadline(), depth <= 16, visited.count < maximum else {
                throw NativeFirstSaveReadError.unavailable
            }
            if visited.contains(where: { CFEqual($0, current) }) { continue }
            visited.append(current)
            let role = try string(current, kAXRoleAttribute)
            let children: [AXUIElement]
            do { children = try elements(current, kAXChildrenAttribute, maximum: maximum) }
            catch NativeFirstSaveReadError.noValue { continue }
            catch NativeFirstSaveReadError.unsupported where nativeFirstSaveLeafRoles.contains(role) { continue }
            guard !children.contains(where: { child in visited.contains(where: { CFEqual($0, child) }) }) else {
                throw NativeFirstSaveReadError.unavailable
            }
            for child in children {
                guard CFEqual(try element(child, kAXParentAttribute), current) else {
                    throw NativeFirstSaveReadError.unavailable
                }
                pending.append((child, depth + 1))
            }
        }
        return visited
    }

    private func documentPathIsAbsent(_ window: AXUIElement) throws -> Bool {
        let read = try copy(window, kAXDocumentAttribute)
        return nativeFirstSaveAXDocumentProvesAbsence(read.error)
    }

    private func markedRangeIsUnmarked(_ target: AXUIElement) throws -> Bool {
        let key = NSAccessibility.Attribute.textInputMarkedRangeAttribute.rawValue as CFString
        guard let raw = try optionalValue(target, key as String), CFGetTypeID(raw) == AXValueGetTypeID() else { return false }
        let value = unsafeDowncast(raw, to: AXValue.self)
        guard AXValueGetType(value) == .cfRange else { return false }
        var range = CFRange(location: -1, length: -1)
        return AXValueGetValue(value, .cfRange, &range) && range.location >= 0 && range.length == 0
    }

    private func focusedWindowID(_ app: AXUIElement) -> String? {
        do {
            guard let focused = try optionalElement(app, kAXFocusedWindowAttribute),
                  let pid = processID(focused), let rect = try frameOf(focused) else { return nil }
            return nativeFirstSaveWindowIDFor(pid: pid, frame: rect)
        } catch { return nil }
    }

    private func systemFocusedWindowID() -> String? {
        do {
            let system = AXUIElementCreateSystemWide()
            guard let focusedApp = try optionalElement(system, kAXFocusedApplicationAttribute),
                  let focused = try optionalElement(focusedApp, kAXFocusedWindowAttribute),
                  let pid = processID(focused), let rect = try frameOf(focused) else { return nil }
            return nativeFirstSaveWindowIDFor(pid: pid, frame: rect)
        } catch { return nil }
    }

    private func application(_ pid: pid_t) -> AXUIElement? {
        guard beforeDeadline(), let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { return nil }
        return AXUIElementCreateApplication(pid)
    }
    private func processID(_ element: AXUIElement) -> pid_t? {
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, pid > 0, beforeDeadline() else { return nil }
        return pid
    }
    private func beforeDeadline() -> Bool { monotonicMS() < deadlineMS }
    private func prepare(_ element: AXUIElement) throws {
        let now = monotonicMS()
        guard now < deadlineMS,
              AXUIElementSetMessagingTimeout(element, Float(min(25, deadlineMS - now)) / 1000) == .success,
              monotonicMS() < deadlineMS else { throw NativeFirstSaveReadError.unavailable }
    }
    private func copy(_ element: AXUIElement, _ attribute: String) throws -> NativeFirstSaveRawRead {
        try prepare(element)
        var raw: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &raw)
        guard beforeDeadline() else { throw NativeFirstSaveReadError.unavailable }
        return NativeFirstSaveRawRead(error: error, value: raw)
    }
    private func optionalValue(_ element: AXUIElement, _ attribute: String) throws -> CFTypeRef? {
        let read = try copy(element, attribute)
        if read.error == .noValue || read.error == .attributeUnsupported { return nil }
        guard read.error == .success, let value = read.value else { throw NativeFirstSaveReadError.unavailable }
        return value
    }
    private func optionalElement(_ element: AXUIElement, _ attribute: String) throws -> AXUIElement? {
        guard let raw = try optionalValue(element, attribute) else { return nil }
        guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { throw NativeFirstSaveReadError.unavailable }
        return unsafeDowncast(raw, to: AXUIElement.self)
    }
    private func optionalElements(_ element: AXUIElement, _ attribute: String,
                                 maximum: Int) throws -> [AXUIElement]? {
        let read = try copy(element, attribute)
        if read.error == .noValue { return nil }
        guard read.error == .success, let raw = read.value, CFGetTypeID(raw) == CFArrayGetTypeID(),
              let values = raw as? [AXUIElement], values.count <= maximum,
              values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !nativeFirstSaveHasDuplicateAXReferences(values) else { throw NativeFirstSaveReadError.unavailable }
        return values
    }
    private func elements(_ element: AXUIElement, _ attribute: String,
                          maximum: Int) throws -> [AXUIElement] {
        try prepare(element)
        var count = 0
        let error = AXUIElementGetAttributeValueCount(element, attribute as CFString, &count)
        guard error == .success, count > 0, count <= maximum, beforeDeadline() else {
            if error == .noValue { throw NativeFirstSaveReadError.noValue }
            if error == .attributeUnsupported { throw NativeFirstSaveReadError.unsupported }
            throw NativeFirstSaveReadError.unavailable
        }
        try prepare(element)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(element, attribute as CFString, 0, count, &raw) == .success,
              let raw, let values = raw as? [AXUIElement], values.count == count,
              values.count <= maximum, values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !nativeFirstSaveHasDuplicateAXReferences(values), beforeDeadline() else {
            throw NativeFirstSaveReadError.unavailable
        }
        try prepare(element)
        var afterCount = 0
        guard AXUIElementGetAttributeValueCount(element, attribute as CFString, &afterCount) == .success,
              afterCount == count, beforeDeadline() else { throw NativeFirstSaveReadError.unavailable }
        return values
    }
    private func element(_ element: AXUIElement, _ attribute: String) throws -> AXUIElement {
        guard let found = try optionalElement(element, attribute) else { throw NativeFirstSaveReadError.unavailable }
        return found
    }
    private func string(_ element: AXUIElement, _ attribute: String) throws -> String {
        guard let raw = try optionalValue(element, attribute), CFGetTypeID(raw) == CFStringGetTypeID(),
              let value = raw as? String,
              !value.unicodeScalars.contains(where: {
                  CharacterSet.controlCharacters.contains($0) && !["\n", "\r", "\t"].contains(String($0))
              }), beforeDeadline() else { throw NativeFirstSaveReadError.unavailable }
        return value
    }
    private func optionalString(_ element: AXUIElement, _ attribute: String) throws -> String? {
        guard let raw = try optionalValue(element, attribute) else { return nil }
        guard CFGetTypeID(raw) == CFStringGetTypeID(), let value = raw as? String,
              !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              beforeDeadline() else { throw NativeFirstSaveReadError.unavailable }
        return value
    }
    private func bool(_ element: AXUIElement, _ attribute: String) throws -> Bool {
        guard let raw = try optionalValue(element, attribute), CFGetTypeID(raw) == CFBooleanGetTypeID(),
              let value = raw as? Bool, beforeDeadline() else { throw NativeFirstSaveReadError.unavailable }
        return value
    }
    private func isSettable(_ element: AXUIElement, _ attribute: String) throws -> Bool {
        try prepare(element)
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success,
              beforeDeadline() else { throw NativeFirstSaveReadError.unavailable }
        return settable.boolValue
    }
    private func actionAvailable(_ element: AXUIElement, _ action: String) throws -> Bool {
        try prepare(element)
        var raw: CFArray?
        guard AXUIElementCopyActionNames(element, &raw) == .success,
              let raw, let actions = raw as? [String], actions.count <= 32,
              Set(actions).count == actions.count, beforeDeadline() else {
            throw NativeFirstSaveReadError.unavailable
        }
        return actions.contains(action)
    }
    private func isSecure(_ element: AXUIElement) throws -> Bool {
        let role = try string(element, kAXRoleAttribute)
        let subrole = try optionalString(element, kAXSubroleAttribute)
        return role == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole
    }
    private func frameOf(_ element: AXUIElement) throws -> CGRect? {
        guard let position = try optionalValue(element, kAXPositionAttribute),
              let size = try optionalValue(element, kAXSizeAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        let positionValue = unsafeDowncast(position, to: AXValue.self)
        let sizeValue = unsafeDowncast(size, to: AXValue.self)
        guard AXValueGetType(positionValue) == .cgPoint, AXValueGetType(sizeValue) == .cgSize else { return nil }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(positionValue, .cgPoint, &point),
              AXValueGetValue(sizeValue, .cgSize, &dimensions),
              point.x.isFinite, point.y.isFinite,
              dimensions.width.isFinite, dimensions.height.isFinite,
              dimensions.width > 0, dimensions.height > 0, beforeDeadline() else { return nil }
        return CGRect(origin: point, size: dimensions)
    }
}

private func nativeFirstSaveFrontmostPIDIsAllowed(ownerPID: pid_t, panelPID: pid_t) -> Bool {
    guard let frontmost = NSWorkspace.shared.frontmostApplication else { return false }
    let pid = frontmost.processIdentifier
    return pid == ownerPID || pid == panelPID
}
private func nativeFirstSaveHasDuplicateAXReferences(_ values: [AXUIElement]) -> Bool {
    for index in values.indices {
        if values[..<index].contains(where: { CFEqual($0, values[index]) }) { return true }
    }
    return false
}

func atomicUntitledFirstSave(_ ticket: NativeOwnedFirstSaveTicket, state: GuardState,
                             ledger: NativeOwnedFirstSaveGrantLedger) -> NativeOwnedFirstSaveSubmitResponse {
    let request = ticket.request
    let authorization = request.authorization
    func refusal(_ reason: String, outcome: String = "context_unresolved") -> NativeOwnedFirstSaveSubmitResponse {
        NativeOwnedFirstSaveSubmitResponse(sessionEpoch: state.epoch,
            requestID: request.requestID, intentID: authorization.grant.intentID,
            grantID: authorization.grant.id, outcome: outcome, reason: reason)
    }
    guard AXIsProcessTrusted(), authorization.matches(request, sessionEpoch: state.epoch) else {
        return refusal("first-save authority or exact ActionIntent could not be verified", outcome: "rejected")
    }
    guard ledger.consume(authorization.grant) else {
        return refusal("first-save grant or intent was already consumed", outcome: "rejected")
    }
    if let invalid = state.ownedFirstSaveValidity(ticket) {
        return refusal("first-save intent is \(invalid)", outcome: invalid)
    }
    let started = monotonicMS()
    let (localDeadline, overflow) = started.addingReportingOverflow(1_400)
    guard !overflow else { return refusal("first-save deadline overflowed", outcome: "expired") }
    guard let sourceNow = state.ownedSourceNowMS() else {
        return refusal("first-save authority clock is unavailable", outcome: "context_unresolved")
    }
    let authorizedDeadline = nativeFirstSaveAuthorizationDeadline(grant: authorization.grant,
        sourceOrigin: sourceNow, monotonicNow: started)
    let deadline = min(ticket.deadline, min(localDeadline, authorizedDeadline))
    guard let reader = NativeOwnedFirstSaveReader(authorization: authorization, deadlineMS: deadline),
          state.ownedFirstSaveValidity(ticket) == nil,
          let first = reader.read(), monotonicMS() < deadline,
          let second = reader.read(), first.sameGraph(as: second), monotonicMS() < deadline else {
        return refusal("TextEdit target, output directory or linked panel could not be rebound")
    }
    var finalSnapshot: NativeFirstSaveSnapshot?
    return state.commitOwnedFirstSave(ticket, deadlineMS: deadline,
        preCommitRevalidate: {
            guard let latest = reader.revalidate(second), latest.sameGraph(as: second),
                  reader.inputCapabilityIsCurrent(latest),
                  authorization.registration.verifyIdentityAndTargetAbsent(),
                  state.ownedFirstSaveValidity(ticket) == nil,
                  monotonicMS() < deadline else {
                return "first-save target, panel, plain-text state or directory changed before commit"
            }
            finalSnapshot = latest
            return nil
        }) {
            guard let latest = finalSnapshot, monotonicMS() < deadline else { return false }
            return reader.execute(latest)
        }
}

func runAtomicUntitledFirstSaveTests() throws -> [String] {
    try nativeFirstSaveTestRequire((1...10).allSatisfy {
        nativeFirstSaveFrozenTask(String(format: "TEXTEDIT-%02d", $0))
    }, "only frozen TextEdit first-save tasks are admitted")
    try nativeFirstSaveTestRequire(!nativeFirstSaveFrozenTask("TEXTEDIT-00")
        && !nativeFirstSaveFrozenTask("TEXTEDIT-11")
        && !nativeFirstSaveFrozenTask("TEXTEDIT-01x"),
        "non-frozen first-save tasks are rejected")
    try nativeFirstSaveTestRequire(nativeFirstSaveFilename("TEXTEDIT-01") == "cu-mvp-textedit-01.txt"
        && nativeFirstSaveFilename("TEXTEDIT-10") == "cu-mvp-textedit-10.txt"
        && nativeFirstSaveFilename("TEXTEDIT-11") == nil,
        "the fixed first-save basename is derived from the validated task")
    try nativeFirstSaveTestRequire(nativeFirstSaveCanonicalLexicalPath("/private/tmp/first-save")
        && !nativeFirstSaveCanonicalLexicalPath("/private/tmp/../first-save")
        && !nativeFirstSaveCanonicalLexicalPath("/private//tmp/first-save"),
        "the private first-save path rejects traversal and non-canonical components")

    let scopeRaw: [String: Any] = [
        "root_task_id": "root-task-1", "task_revision": 1, "root_epoch": 1,
        "attempt_id": "attempt-1", "session_epoch": 1, "task_id": "TEXTEDIT-01",
        "untitled_registration_id": "00000000-0000-4000-8000-000000000001",
        "owner_process": ["pid": 1, "start_seconds": 1, "start_micros": 0],
        "owner_window_id": "window-1",
        "target_path_sha256": String(repeating: "a", count: 64),
        "target_directory_sha256": String(repeating: "b", count: 64),
        "requested_content_sha256": nativeFirstSaveSHA256(Data("hello".utf8)),
        "requested_content_byte_count": 5,
    ]
    guard let scope = NativeFirstSaveScope.parse(scopeRaw) else {
        throw NativeFirstSaveTestError.failed("valid first-save scope did not decode")
    }
    var scopeWithExtra = scopeRaw
    scopeWithExtra["extra"] = true
    try nativeFirstSaveTestRequire(NativeFirstSaveScope.parse(scopeWithExtra) == nil,
        "the closed first-save scope rejects unknown fields")
    var wrongTask = scopeRaw
    wrongTask["task_id"] = "TEXTEDIT-11"
    try nativeFirstSaveTestRequire(NativeFirstSaveScope.parse(wrongTask) == nil,
        "the first-save scope rejects task names outside the frozen set")
    try nativeFirstSaveTestRequire(
        nativeFirstSaveTaskIdentityMatches(intentTaskID: "root-task-1",
            registrationTaskID: "TEXTEDIT-01", scope: scope)
            && !nativeFirstSaveTaskIdentityMatches(intentTaskID: "TEXTEDIT-01",
                registrationTaskID: "TEXTEDIT-01", scope: scope)
            && !nativeFirstSaveTaskIdentityMatches(intentTaskID: "root-task-1",
                registrationTaskID: "TEXTEDIT-02", scope: scope),
        "intent task identity is the Root task while the frozen task stays bound to registration")
    try nativeFirstSaveTestRequire(
        nativeFirstSaveSnapshotsMatch(original: "snapshot-1", current: "snapshot-1",
            authorized: "snapshot-1")
            && !nativeFirstSaveSnapshotsMatch(original: "snapshot-2", current: "snapshot-2",
                authorized: "snapshot-1")
            && !nativeFirstSaveSnapshotsMatch(original: "snapshot-1", current: "snapshot-2",
                authorized: "snapshot-1"),
        "both Native proofs must bind the exact Source snapshot authorized by the grant")
    try nativeFirstSaveTestRequire(
        nativeFirstSaveEvidenceMatches(evidenceID: "snapshot-1",
            intentEvidenceID: "snapshot-1", authorizedSnapshot: "snapshot-1")
            && !nativeFirstSaveEvidenceMatches(evidenceID: "evidence-1",
                intentEvidenceID: "snapshot-1", authorizedSnapshot: "snapshot-1")
            && !nativeFirstSaveEvidenceMatches(evidenceID: "snapshot-1",
                intentEvidenceID: "intent-evidence-1", authorizedSnapshot: "snapshot-1"),
        "both Native evidence IDs must bind the exact Source snapshot authorized by the grant")
    try nativeFirstSaveTestRequire(nativeFirstSaveSessionEpochMatches(scope: scope, current: 1)
        && !nativeFirstSaveSessionEpochMatches(scope: scope, current: 2),
        "the first-save grant must match the current Device session epoch")

    let frame: [String: Any] = ["x": 1.0, "y": 2.0, "width": 50.0, "height": 20.0]
    let targetRaw: [String: Any] = [
        "object_ref": "receiver-1", "parent_object_ref": "parent-1",
        "containing_window_id": "window-1", "parent_role": "AXScrollArea",
        "role": "text_receiver", "frame": frame,
        "parent_children": [[
            "object_ref": "receiver-1", "role": "AXTextArea", "frame": frame,
        ]],
        "target_child_index": 0, "parent_census_complete": true, "enabled": true,
        "secure": false, "value_settable": true, "press_action": false,
    ]
    try nativeFirstSaveTestRequire(
        NativeFirstSaveTarget.parse(targetRaw, stage: .editReceiver) != nil,
        "first-save target requires a complete unique direct-child proof")
    var ambiguousTarget = targetRaw
    ambiguousTarget["parent_children"] = [
        ["object_ref": "receiver-1", "role": "AXTextArea", "frame": frame],
        ["object_ref": "receiver-2", "role": "AXTextArea", "frame": frame],
    ]
    try nativeFirstSaveTestRequire(
        NativeFirstSaveTarget.parse(ambiguousTarget, stage: .editReceiver) == nil,
        "first-save target census rejects duplicate matching children")
    let testFrame = NativeFirstSaveFrame(x: 1, y: 2, width: 50, height: 20)
    let receiverProofChild = NativeFirstSaveChild(objectRef: "receiver-proof",
        role: "AXTextArea", identifier: nil, label: nil, frame: testFrame)
    let receiverLiveChild = NativeFirstSaveChild(objectRef: "receiver-live",
        role: "AXTextArea", identifier: "native-private-id", label: "unobserved label",
        frame: testFrame)
    try nativeFirstSaveTestRequire(receiverLiveChild.matchesNative(receiverProofChild,
        stage: .editReceiver, isTarget: true),
        "receiver binding uses exact role and frame without redacted identifiers or labels")

    let saveAsProofChild = NativeFirstSaveChild(objectRef: "menu-proof",
        role: "AXMenuItem", identifier: nil, label: "Save As…", frame: testFrame)
    let saveAsLiveChild = NativeFirstSaveChild(objectRef: "menu-live",
        role: "AXMenuItem", identifier: "unobserved-menu-id", label: "Save As…",
        frame: testFrame)
    let wrongSaveAsTitle = NativeFirstSaveChild(objectRef: "menu-live",
        role: "AXMenuItem", identifier: "unobserved-menu-id", label: "Save",
        frame: testFrame)
    try nativeFirstSaveTestRequire(saveAsLiveChild.matchesNative(saveAsProofChild,
        stage: .openSavePanel, isTarget: true)
        && !wrongSaveAsTitle.matchesNative(saveAsProofChild,
            stage: .openSavePanel, isTarget: true),
        "File-menu target title is exact while its unobserved identifier is ignored")

    let panelProofChild = NativeFirstSaveChild(objectRef: "panel-proof",
        role: "AXTextField", identifier: "directory-field", label: "Choose folder",
        frame: testFrame)
    let panelLiveChild = NativeFirstSaveChild(objectRef: "panel-live",
        role: "AXTextField", identifier: "directory-field", label: "Choose folder",
        frame: testFrame)
    let wrongPanelIdentifier = NativeFirstSaveChild(objectRef: "panel-live",
        role: "AXTextField", identifier: "filename-field", label: "Choose folder",
        frame: testFrame)
    let wrongPanelLabel = NativeFirstSaveChild(objectRef: "panel-live",
        role: "AXTextField", identifier: "directory-field", label: "Other folder",
        frame: testFrame)
    try nativeFirstSaveTestRequire(panelLiveChild.matchesNative(panelProofChild,
        stage: .setDirectory, isTarget: true)
        && !wrongPanelIdentifier.matchesNative(panelProofChild,
            stage: .setDirectory, isTarget: true)
        && !wrongPanelLabel.matchesNative(panelProofChild,
            stage: .setDirectory, isTarget: true),
        "save-panel target requires its exact identifier and Source-equivalent label")

    let unrelatedPanelProofChild = NativeFirstSaveChild(objectRef: "cancel-proof",
        role: "AXButton", identifier: "cancel", label: nil, frame: testFrame)
    let unrelatedPanelLiveChild = NativeFirstSaveChild(objectRef: "cancel-live",
        role: "AXButton", identifier: "cancel", label: "Cancel", frame: testFrame)
    try nativeFirstSaveTestRequire(unrelatedPanelLiveChild.matchesNative(unrelatedPanelProofChild,
        stage: .setDirectory, isTarget: false),
        "non-target labels do not participate in the complete child census")
    try nativeFirstSaveTestRequire(
        nativeFirstSaveTargetLabel(description: "Source description", title: "AX title",
            stage: .openSavePanel) == "AX title"
            && nativeFirstSaveTargetLabel(description: "Source description", title: "AX title",
                stage: .setDirectory) == "Source description"
            && nativeFirstSaveTargetLabel(description: nil, title: "AX title",
                stage: .setFilename) == "AX title"
            && nativeFirstSaveTargetLabel(description: "ignored", title: "ignored",
                stage: .editReceiver) == nil,
        "target labels use the exact Source rule for each stage")
    try nativeFirstSaveTestRequire(
        nativeFirstSavePanelFieldSelectorMatches(identifier: nil, label: "Where",
            stage: .setDirectory)
            && nativeFirstSavePanelFieldSelectorMatches(identifier: nil, label: "File Name",
                stage: .setFilename)
            && !nativeFirstSavePanelFieldSelectorMatches(identifier: nil, label: "Project title",
                stage: .setDirectory)
            && !nativeFirstSavePanelFieldSelectorMatches(identifier: nil, label: "Project title",
                stage: .setFilename),
        "panel field selection requires the Source semantic selector even if another field has the same value")
    try nativeFirstSaveTestRequire(NativeFirstSaveStage.allCases.allSatisfy(\.requiresOwnerDocumentAbsence)
        && nativeFirstSaveAXDocumentProvesAbsence(.noValue)
        && !nativeFirstSaveAXDocumentProvesAbsence(.attributeUnsupported)
        && !nativeFirstSaveAXDocumentProvesAbsence(.success),
        "every stage requires positive proof that owner AXDocument has no value")
    try nativeFirstSaveTestRequire(nativeFirstSaveContentMatches("hello", scope: scope)
        && !nativeFirstSaveContentMatches("hellO", scope: scope)
        && !nativeFirstSaveContentMatches("hello!", scope: scope),
        "owner TextEdit receiver content must match the authorized UTF-8 hash and byte count")
    try nativeFirstSaveTestRequire(NativeFirstSaveStage.editReceiver.action == "ax_set_value"
        && NativeFirstSaveStage.openSavePanel.action == "ax_press"
        && NativeFirstSaveStage.setDirectory.action == "ax_set_value"
        && NativeFirstSaveStage.setFilename.action == "ax_set_value"
        && NativeFirstSaveStage.commitSave.action == "ax_press",
        "the five closed stages map to one fixed AX primitive each")
    try nativeFirstSaveTestRequire(!ownedJSONHasNoDuplicateKeys(
        Data("{\"grant_id\":\"one\",\"grant_id\":\"two\"}".utf8)),
        "the private first-save decoder rejects duplicate JSON keys")

    let proof = NativeFirstSaveProof(scope: scope, stage: .editReceiver,
        read: NativeFirstSaveRead(sourceSessionID: "source-1", sessionEpoch: 1,
            snapshotID: "snapshot-1", clockDomain: "clock-1",
            identityNamespace: "00000000-0000-4000-8000-000000000002",
            identityGeneration: 1, sequence: 1, observedMS: 1, validUntilMS: 100),
        targetRef: NativeFirstSaveStage.editReceiver.targetRef,
        target: NativeFirstSaveTarget(objectRef: "receiver-1", parentObjectRef: "parent-1",
            windowID: "window-1", parentRole: "AXScrollArea", roleTag: "text_receiver",
            identifier: nil, label: nil,
            frame: NativeFirstSaveFrame(x: 1, y: 2, width: 50, height: 20),
            children: [NativeFirstSaveChild(objectRef: "receiver-1", role: "AXTextArea",
                identifier: nil, label: nil,
                frame: NativeFirstSaveFrame(x: 1, y: 2, width: 50, height: 20))],
            targetIndex: 0, enabled: true, secure: false, valueSettable: true, pressAction: false),
        fact: .untitled(receiverObjectRef: "receiver-1", parentObjectRef: "parent-1",
            parentRole: "AXScrollArea", windowID: "window-1",
            receiverFrame: NativeFirstSaveFrame(x: 1, y: 2, width: 50, height: 20),
            latestObservedMS: 1))
    let ledger = NativeOwnedFirstSaveGrantLedger()
    let grant = NativeFirstSaveGrant(id: "grant-1", intentID: "intent-1",
        issuedMS: 2, expiresMS: 50, scope: scope, stage: .editReceiver, proof: proof)
    let registrationValue = NativeFirstSaveRegistration(
        registrationID: scope.registrationID, taskID: scope.taskID, process: scope.ownerProcess,
        executablePath: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit",
        bundleID: "com.apple.TextEdit", outputDirectory: "/private/tmp/first-save",
        documentName: "cu-mvp-textedit-01.txt", directoryDev: 1, directoryIno: 2,
        issuedUnixMS: 1)
    let actionIntentRaw: [String: Any] = [
        "intent_id": "intent-1", "attempt_id": "attempt-1", "task_id": "root-task-1",
        "task_revision": 1, "root_epoch": 1, "session_epoch": 1,
        "execution_domain": "foreground_native",
        "permit": ["id": "permit-1", "generation": 1],
        "surface": ["id": "surface-1", "epoch": 1],
        "target_ref": NativeFirstSaveStage.editReceiver.targetRef,
        "binding_fingerprint": NSNull(), "binding_proof": NSNull(),
        "coordinate_space": "display_points", "dependencies": ["binding": 1],
        "evidence_id": "snapshot-1", "latest_start_ms": 3, "duration_ms": 10,
        "steps": [["offset_ms": 0, "primitive": ["type": "ax_action",
            "payload": ["action": ["kind": "set_value", "value": "hello"]]]]],
    ]
    let expectedSurface = NativeSurface(id: "surface-1", epoch: 1)
    let parsedActionIntent = NativeOwnedFirstSaveActionIntent.parse(actionIntentRaw,
        stage: .editReceiver, registration: registrationValue,
        requestedContents: "hello", grant: grant, expectedSurface: expectedSurface)
    try nativeFirstSaveTestRequire(parsedActionIntent?.action == "ax_set_value"
        && parsedActionIntent?.value == "hello"
        && parsedActionIntent?.targetRef == NativeFirstSaveStage.editReceiver.targetRef,
        "dedicated ActionIntent accepts only the exact ForegroundNative receiver SetValue")
    var wrongRoot = actionIntentRaw
    wrongRoot["task_id"] = "TEXTEDIT-01"
    try nativeFirstSaveTestRequire(NativeOwnedFirstSaveActionIntent.parse(wrongRoot,
        stage: .editReceiver, registration: registrationValue,
        requestedContents: "hello", grant: grant, expectedSurface: expectedSurface) == nil,
        "dedicated ActionIntent binds the Root task separately from the frozen document task")
    var wrongEvidence = actionIntentRaw
    wrongEvidence["evidence_id"] = "other-snapshot"
    try nativeFirstSaveTestRequire(NativeOwnedFirstSaveActionIntent.parse(wrongEvidence,
        stage: .editReceiver, registration: registrationValue,
        requestedContents: "hello", grant: grant, expectedSurface: expectedSurface) == nil,
        "dedicated ActionIntent must name the exact grant Source snapshot")
    var genericText = actionIntentRaw
    genericText["steps"] = [["offset_ms": 0, "primitive": ["type": "type_text",
        "payload": ["text": "hello"]]]]
    try nativeFirstSaveTestRequire(NativeOwnedFirstSaveActionIntent.parse(genericText,
        stage: .editReceiver, registration: registrationValue,
        requestedContents: "hello", grant: grant, expectedSurface: expectedSurface) == nil,
        "dedicated first-save admission does not accept generic TypeText")
    var genericProof = actionIntentRaw
    genericProof["binding_proof"] = ["kind": "whole_structure"]
    try nativeFirstSaveTestRequire(NativeOwnedFirstSaveActionIntent.parse(genericProof,
        stage: .editReceiver, registration: registrationValue,
        requestedContents: "hello", grant: grant, expectedSurface: expectedSurface) == nil,
        "dedicated first-save admission rejects generic binding proofs")
    var overrun = actionIntentRaw
    overrun["latest_start_ms"] = 45
    overrun["duration_ms"] = 10
    try nativeFirstSaveTestRequire(NativeOwnedFirstSaveActionIntent.parse(overrun,
        stage: .editReceiver, registration: registrationValue,
        requestedContents: "hello", grant: grant, expectedSurface: expectedSurface) == nil,
        "dedicated first-save intent window cannot extend beyond its grant")

    let authoritySurface = NativeSurface(id: "surface-1", epoch: 1)
    guard let authorityClock = NativeAuthorityClock(origin: 1_000, surface: authoritySurface,
        domain: "macos/1/wall", epoch: 1, wall: 2_100, uptime: 5_000) else {
        throw NativeFirstSaveTestError.failed("valid first-save authority clock did not initialize")
    }
    var authorityLedger = NativeAuthorityLedger()
    guard authorityLedger.configure(authorityClock) else {
        throw NativeFirstSaveTestError.failed("first-save authority clock did not configure")
    }
    func authorityRequest(_ stage: String, _ grantID: String, _ intentID: String,
                          sequence: UInt64, observed: UInt64, issued: UInt64,
                          latestStart: UInt64) -> NativeOwnedFirstSaveAuthorityRequest {
        NativeOwnedFirstSaveAuthorityRequest(
            requestID: intentID, grantID: grantID, intentID: intentID,
            attemptID: "attempt-1", rootTaskID: "root-task-1", taskRevision: 1,
            rootEpoch: 1, sessionEpoch: 1, taskID: "TEXTEDIT-01",
            registrationID: scope.registrationID, scopeDigest: String(repeating: "c", count: 64),
            permit: NativePermit(id: "permit-1", generation: 1), stopSequence: 1,
            guardRevision: 1, clockDomain: "macos/1/wall", surface: authoritySurface,
            evidenceID: "snapshot-\(sequence)", sourceSequence: sequence,
            observedMS: observed, issuedMS: issued, validUntilMS: 1_200,
            latestStartMS: latestStart, durationMS: 20,
            dependencies: ["authorization": 1, "binding": 1, "focus": 1, "geometry": 1, "layer": 1],
            stage: stage, action: stage == "edit_receiver" || stage == "set_directory"
                || stage == "set_filename" ? "ax_set_value" : "ax_press")
    }
    let firstStageRequest = authorityRequest("edit_receiver", "grant-a", "intent-a",
        sequence: 1, observed: 1_050, issued: 1_060, latestStart: 1_110)
    let firstStageAdmission = authorityLedger.admitOwnedFirstSave(
        firstStageRequest, now: 5_000, wall: 2_100)
    guard let firstStageDeadline = firstStageAdmission.0 else {
        throw NativeFirstSaveTestError.failed("first-save initial stage was not admitted")
    }
    let skippedDirectory = authorityRequest("set_directory", "grant-skip", "intent-skip",
        sequence: 2, observed: 1_080, issued: 1_090, latestStart: 1_115)
    try nativeFirstSaveTestRequire(authorityLedger.admitOwnedFirstSave(
        skippedDirectory, now: 5_001, wall: 2_101).0 == nil,
        "Native first-save authority rejects skipped stages")
    guard authorityLedger.commitOwnedFirstSave(firstStageRequest, deadline: firstStageDeadline,
        now: 5_001, wall: 2_101) == nil else {
        throw NativeFirstSaveTestError.failed("first-save initial stage was not committed")
    }
    authorityLedger.finishOwnedFirstSave(firstStageRequest, applied: true)
    let secondStageRequest = authorityRequest("open_save_panel", "grant-b", "intent-b",
        sequence: 2, observed: 1_090, issued: 1_091, latestStart: 1_115)
    let secondStageAdmission = authorityLedger.admitOwnedFirstSave(
        secondStageRequest, now: 5_002, wall: 2_102)
    try nativeFirstSaveTestRequire(secondStageAdmission.0 != nil,
        "Native first-save authority advances only after a returned stage")
    var unknownAuthority = NativeAuthorityLedger()
    let unknownConfigured = unknownAuthority.configure(authorityClock)
    let unknownAdmission = unknownAuthority.admitOwnedFirstSave(
        firstStageRequest, now: 5_000, wall: 2_100)
    guard unknownConfigured, let unknownDeadline = unknownAdmission.0,
          unknownAuthority.commitOwnedFirstSave(firstStageRequest, deadline: unknownDeadline,
              now: 5_001, wall: 2_101) == nil else {
        throw NativeFirstSaveTestError.failed("unknown first-save fixture did not commit")
    }
    unknownAuthority.finishOwnedFirstSave(firstStageRequest, applied: false)
    try nativeFirstSaveTestRequire(unknownAuthority.admitOwnedFirstSave(
        secondStageRequest, now: 5_002, wall: 2_102).0 == nil,
        "Native first-save unknown outcome terminalizes the attempt")
    try nativeFirstSaveTestRequire(ledger.consume(grant) && !ledger.consume(grant),
        "first-save grant identifiers are one-shot")
    let grantWithReusedIntent = NativeFirstSaveGrant(id: "grant-2", intentID: "intent-1",
        issuedMS: 2, expiresMS: 50, scope: scope, stage: .editReceiver, proof: proof)
    try nativeFirstSaveTestRequire(!ledger.consume(grantWithReusedIntent),
        "first-save intent identifiers cannot be replayed under a different grant")
    return [
        "frozen_first_save_tasks_and_basenames_are_closed",
        "first_save_scope_rejects_unknown_fields_and_unfrozen_tasks",
        "first_save_root_intent_task_and_frozen_registration_task_are_distinctly_bound",
        "first_save_grant_source_snapshot_matches_both_native_proofs",
        "first_save_grant_source_snapshot_matches_both_evidence_ids",
        "first_save_grant_matches_current_device_session_epoch",
        "first_save_target_requires_unique_complete_child_census",
        "first_save_receiver_ignores_redacted_identifier_and_label",
        "first_save_menu_target_uses_exact_title_with_identifier_redacted",
        "first_save_panel_target_uses_exact_identifier_and_source_label",
        "first_save_non_target_label_does_not_change_complete_census_match",
        "first_save_target_label_strategy_matches_source_by_stage",
        "first_save_panel_fields_require_source_semantic_selector",
        "first_save_every_stage_requires_confirmed_owner_document_absence",
        "first_save_panel_requires_authorized_owner_text_hash_and_byte_count",
        "first_save_stage_primitive_mapping_is_fixed",
        "first_save_authorization_rejects_duplicate_json_keys",
        "first_save_native_intent_requires_exact_stage_action_and_root_scope",
        "first_save_native_intent_binds_grant_snapshot_and_rejects_generic_input",
        "first_save_native_intent_window_is_inside_grant",
        "first_save_native_authority_rejects_stage_skips",
        "first_save_native_authority_advances_after_returned_stage_only",
        "first_save_native_unknown_terminalizes_attempt",
        "first_save_device_grant_and_intent_are_one_shot",
    ]
}

private enum NativeFirstSaveTestError: Error {
    case failed(String)
}
private func nativeFirstSaveTestRequire(_ condition: @autoclosure () -> Bool,
                                        _ message: String) throws {
    guard condition() else { throw NativeFirstSaveTestError.failed(message) }
}
