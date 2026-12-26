import Foundation
import ApplicationServices

/// MODAL Source facts stay separate from generic window, privacy, and menu
/// proofs. These values describe only the registered fixture's attached sheet.
enum ModalSourceTaskKind: String, Sendable, Equatable {
    case dismissNotice = "dismiss_notice"
    case setReminderCategory = "set_reminder_category"
    case keepPreferences = "keep_preferences"
}

enum ModalBackgroundPolicy: String, Codable, Sendable, Equatable {
    case unchanged
    case readOnly = "read_only"
}

private struct ModalScopeCodingKey: CodingKey, Hashable {
    let stringValue: String
    let intValue: Int? = nil

    init(_ value: String) { stringValue = value }
    init?(stringValue: String) { self.init(stringValue) }
    init?(intValue: Int) { return nil }
}

/// Exact wire counterpart of the frozen AllowedModalScope union. Unknown or
/// cross-variant fields are rejected instead of being silently ignored.
struct ModalScopeRequest: Codable, Sendable, Equatable {
    let kind: ModalSourceTaskKind
    let application: String
    let modal: String
    let control: String
    let background: ModalBackgroundPolicy?
    let desired: String?
    let no_unrelated_controls: Bool

    init(kind: ModalSourceTaskKind, application: String, modal: String,
         control: String, background: ModalBackgroundPolicy? = nil,
         desired: String? = nil, no_unrelated_controls: Bool) {
        self.kind = kind
        self.application = application
        self.modal = modal
        self.control = control
        self.background = background
        self.desired = desired
        self.no_unrelated_controls = no_unrelated_controls
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: ModalScopeCodingKey.self)
        let kindKey = ModalScopeCodingKey("kind")
        guard let kind = ModalSourceTaskKind(rawValue: try values.decode(String.self, forKey: kindKey)) else {
            throw DecodingError.dataCorruptedError(forKey: kindKey, in: values,
                debugDescription: "unknown registered modal scope kind")
        }
        let expected: Set<String> = switch kind {
        case .dismissNotice, .keepPreferences:
            ["kind", "application", "modal", "control", "background", "no_unrelated_controls"]
        case .setReminderCategory:
            ["kind", "application", "modal", "control", "desired", "no_unrelated_controls"]
        }
        guard Set(values.allKeys.map(\.stringValue)) == expected else {
            throw DecodingError.dataCorruptedError(forKey: kindKey, in: values,
                debugDescription: "modal scope fields do not exactly match their frozen variant")
        }
        self.kind = kind
        application = try values.decode(String.self, forKey: ModalScopeCodingKey("application"))
        modal = try values.decode(String.self, forKey: ModalScopeCodingKey("modal"))
        control = try values.decode(String.self, forKey: ModalScopeCodingKey("control"))
        no_unrelated_controls = try values.decode(Bool.self, forKey: ModalScopeCodingKey("no_unrelated_controls"))
        if kind == .setReminderCategory {
            desired = try values.decode(String.self, forKey: ModalScopeCodingKey("desired"))
            background = nil
        } else {
            background = try values.decode(ModalBackgroundPolicy.self, forKey: ModalScopeCodingKey("background"))
            desired = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: ModalScopeCodingKey.self)
        try values.encode(kind.rawValue, forKey: ModalScopeCodingKey("kind"))
        try values.encode(application, forKey: ModalScopeCodingKey("application"))
        try values.encode(modal, forKey: ModalScopeCodingKey("modal"))
        try values.encode(control, forKey: ModalScopeCodingKey("control"))
        try values.encode(no_unrelated_controls, forKey: ModalScopeCodingKey("no_unrelated_controls"))
        if let background { try values.encode(background, forKey: ModalScopeCodingKey("background")) }
        if let desired { try values.encode(desired, forKey: ModalScopeCodingKey("desired")) }
    }
}

struct ModalSourceProfile: Sendable, Equatable {
    let profile_id: String
    let kind: ModalSourceTaskKind
    let locale: String
    let bundle_id: String
    let application: String
    let modal: String
    let message: String
    let control: String
    let control_role: String
    let background: ModalBackgroundPolicy?
    let choices: [String]
    let desired_choices: [String]

    static let registered: [ModalSourceProfile] = [
        ModalSourceProfile(profile_id: "modal-dismiss-notice-en-v1", kind: .dismissNotice,
            locale: "en", bundle_id: mvpFixtureBundleID, application: "Interaction Fixture",
            modal: "Session notice", message: "This notice blocks the page until you continue.",
            control: "Continue", control_role: "AXButton",
            background: .unchanged, choices: [], desired_choices: []),
        ModalSourceProfile(profile_id: "modal-dismiss-notice-zh-v1", kind: .dismissNotice,
            locale: "zh", bundle_id: mvpFixtureBundleID, application: "Interaction Fixture",
            modal: "会话提示", message: "此提示会阻挡页面，继续后才能返回页面。",
            control: "继续", control_role: "AXButton",
            background: .unchanged, choices: [], desired_choices: []),
        ModalSourceProfile(profile_id: "modal-reminder-category-en-v1", kind: .setReminderCategory,
            locale: "en", bundle_id: mvpFixtureBundleID, application: "Interaction Fixture",
            modal: "Create reminder", message: "Choose a reminder category.",
            control: "Reminder category", control_role: "AXPopUpButton",
            background: nil, choices: ["Other", "Personal", "Work"], desired_choices: ["Personal", "Work"]),
        ModalSourceProfile(profile_id: "modal-reminder-category-zh-v1", kind: .setReminderCategory,
            locale: "zh", bundle_id: mvpFixtureBundleID, application: "Interaction Fixture",
            modal: "创建提醒", message: "选择提醒类别。",
            control: "提醒类别", control_role: "AXPopUpButton",
            background: nil, choices: ["其他", "个人", "工作"], desired_choices: ["个人", "工作"]),
        ModalSourceProfile(profile_id: "modal-keep-preferences-en-v1", kind: .keepPreferences,
            locale: "en", bundle_id: mvpFixtureBundleID, application: "Interaction Fixture",
            modal: "Confirm preferences", message: "Review the current selection.",
            control: "Keep current selection", control_role: "AXButton",
            background: .readOnly, choices: [], desired_choices: []),
        ModalSourceProfile(profile_id: "modal-keep-preferences-zh-v1", kind: .keepPreferences,
            locale: "zh", bundle_id: mvpFixtureBundleID, application: "Interaction Fixture",
            modal: "确认偏好设置", message: "查看当前选择。",
            control: "保留当前选择", control_role: "AXButton",
            background: .readOnly, choices: [], desired_choices: [])
    ]

    static func resolve(_ scope: ModalScopeRequest) -> ModalSourceProfile? {
        guard modalScopeTextIsBounded(scope.application), modalScopeTextIsBounded(scope.modal),
              modalScopeTextIsBounded(scope.control), scope.no_unrelated_controls else { return nil }
        return registered.first { profile in
            guard profile.kind == scope.kind, profile.application == scope.application,
                  profile.modal == scope.modal, profile.control == scope.control,
                  profile.background == scope.background else { return false }
            if profile.kind == .setReminderCategory {
                guard let desired = scope.desired else { return false }
                return profile.desired_choices.contains(desired)
            }
            return scope.desired == nil
        }
    }
}

private func modalScopeTextIsBounded(_ text: String) -> Bool {
    !text.isEmpty && text == text.trimmingCharacters(in: .whitespacesAndNewlines)
        && text.utf8.count <= 256
        && !text.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
}

func modalWindowReferenceIsValid(_ value: String) -> Bool {
    guard value.hasPrefix("window-"),
          let id = UInt32(value.dropFirst("window-".count)), id > 0 else { return false }
    return String(id) == String(value.dropFirst("window-".count))
}

/// A native z-index is the current stacking order, not window identity. Keep
/// the retained MODAL root bound to PID, CG window number, and exact frame;
/// each current read separately validates the sheet's live stacking order.
func modalNativeWindowIdentityMatches(_ lhs: NativeWindow, _ rhs: NativeWindow) -> Bool {
    lhs.id == rhs.id && lhs.pid == rhs.pid && lhs.frame == rhs.frame
}

private func modalProvenancePairIsValid(sequence: UInt64, observedMS: UInt64) -> Bool {
    (sequence == 0 && observedMS == 0) || (sequence > 0 && observedMS > 0)
}

private func modalProvenanceFollows(_ sequence: UInt64, _ observedMS: UInt64,
                                    previousSequence: UInt64,
                                    previousObservedMS: UInt64) -> Bool {
    (sequence == 0 && observedMS == 0 && previousSequence == 0 && previousObservedMS == 0)
        || (sequence > previousSequence && observedMS > previousObservedMS)
}

enum ModalAXModalState: String, Codable, Sendable, Equatable {
    case absent
    case falseValue = "false"
    case trueValue = "true"
    case unavailable

    var isKnownNonModal: Bool { self == .absent || self == .falseValue }
    var optionalBoolean: Bool? {
        switch self {
        case .absent: nil
        case .falseValue: false
        case .trueValue: true
        case .unavailable: nil
        }
    }
}

struct ModalParentWindow: Encodable, Sendable, Equatable {
    let instance_ref: String
    let window_id: String
    let frame: Rect
    let z_index: UInt32
}

struct ModalActivationSheet: Encodable, Sendable, Equatable {
    let instance_ref: String
    let window_id: String
    let parent_window_id: String
    let frame: Rect
    let z_index: UInt32
    let ax_modal: ModalAXModalState
}

struct ModalActivationCensus: Encodable, Sendable, Equatable {
    let complete: Bool
    let scanned_nodes: UInt16
    let interactive_controls: UInt8
    let matching_scope_controls: UInt8
    let secure_nodes: UInt8
}

struct ModalParentActivationContext: Encodable, Sendable, Equatable {
    let allowed_scope: ModalScopeRequest
    let source_session_id: String
    let session_epoch: UInt64
    let process: KernelProcessIdentity
    let parent: ModalParentWindow
    let sheet: ModalActivationSheet
    let census: ModalActivationCensus
    var verified_source_sequence: UInt64
    var verified_observed_ms: UInt64

    func withProvenance(sequence: UInt64, observedMS: UInt64) -> ModalParentActivationContext {
        ModalParentActivationContext(allowed_scope: allowed_scope,
            source_session_id: source_session_id, session_epoch: session_epoch,
            process: process, parent: parent, sheet: sheet, census: census,
            verified_source_sequence: sequence, verified_observed_ms: observedMS)
    }
}

struct ModalSheetWindow: Encodable, Sendable, Equatable {
    let instance_ref: String
    let window_id: String
    let parent_window_id: String
    let frame: Rect
    let z_index: UInt32
    let ax_modal: ModalAXModalState
    let focused: Bool
}

struct ModalSheetParentRead: Sendable {
    let instance_ref: String
    let window_id: String
    let role: String
    let subrole: String?
    let frame: Rect
    let modal: ModalAXModalState
    let native_window: NativeWindow
}

struct ModalSheetRead: Sendable {
    let instance_ref: String
    let parent_instance_ref: String
    let role: String
    let subrole: String?
    let title: String?
    let frame: Rect
    let depth: Int
    let focused: Bool?
    let modal: ModalAXModalState
}

struct ModalSheetBoundaryFacts: Sendable {
    let bundle_id: String
    let application_role: String
    let process: KernelProcessIdentity
    let current_process: KernelProcessIdentity
    let frontmost: Bool
    let focused_window_instance_ref: String?
    let ax_window_root_count: Int
    let ax_sheet_count: Int
    let parent: ModalSheetParentRead
    let sheet: ModalSheetRead
    let native_windows: [NativeWindow]
}

struct ModalSheetBoundary: Sendable, Equatable {
    let parent: ModalParentWindow
    let sheet: ModalSheetWindow
    let focused_window_id: String
}

/// Certifies only the observed, registered fixture sheet topology. It does
/// not change the generic complete-window or privacy gates.
func modalSheetBoundary(profile: ModalSourceProfile,
                        facts: ModalSheetBoundaryFacts) -> ModalSheetBoundary? {
    guard facts.frontmost else { return nil }
    return certifiedModalSheetBoundary(profile: profile, facts: facts, activationRead: false)
}

/// A readonly parent-window activation certificate uses the same attached
/// sheet topology, but only when a caller has proved another app owns global
/// focus. The returned facts themselves grant no control-input authority.
func modalParentActivationBoundary(profile: ModalSourceProfile,
                                   facts: ModalSheetBoundaryFacts) -> ModalSheetBoundary? {
    guard !facts.frontmost else { return nil }
    return certifiedModalSheetBoundary(profile: profile, facts: facts, activationRead: true)
}

private func certifiedModalSheetBoundary(profile: ModalSourceProfile,
                                         facts: ModalSheetBoundaryFacts,
                                         activationRead: Bool) -> ModalSheetBoundary? {
    let projectionEligible = activationRead
        ? canProjectMvpAXSheetForParentActivation(bundleID: facts.bundle_id,
            globalFocusIsKnownOtherApp: true,
            focusedWindowMatchesSheet: facts.focused_window_instance_ref == facts.sheet.instance_ref,
            sheetRole: facts.sheet.role, sheetFocused: facts.sheet.focused,
            sheetModal: facts.sheet.modal.optionalBoolean, sheetSubrole: facts.sheet.subrole,
            parentRole: facts.parent.role, parentSubrole: facts.parent.subrole,
            depth: facts.sheet.depth, axWindowCount: facts.ax_window_root_count,
            cgWindowCount: facts.native_windows.count)
        : canProjectMvpAXSheet(bundleID: facts.bundle_id, frontmost: facts.frontmost,
            focusedWindowMatchesSheet: facts.focused_window_instance_ref == facts.sheet.instance_ref,
            sheetRole: facts.sheet.role, sheetFocused: facts.sheet.focused,
            sheetModal: facts.sheet.modal.optionalBoolean, sheetSubrole: facts.sheet.subrole,
            parentRole: facts.parent.role, parentSubrole: facts.parent.subrole,
            depth: facts.sheet.depth, axWindowCount: facts.ax_window_root_count,
            cgWindowCount: facts.native_windows.count)
    guard profile.bundle_id == mvpFixtureBundleID,
          facts.bundle_id == profile.bundle_id,
          facts.application_role == kAXApplicationRole,
          facts.process.pid > 0, facts.process == facts.current_process,
          facts.process.start_seconds > 0, facts.process.start_micros < 1_000_000,
          facts.ax_window_root_count == 1, facts.ax_sheet_count == 1,
          facts.native_windows.count == 2,
          Set(facts.native_windows.map(\.id)).count == facts.native_windows.count,
          !facts.parent.instance_ref.isEmpty, !facts.sheet.instance_ref.isEmpty,
          facts.parent.instance_ref != facts.sheet.instance_ref,
          facts.parent.role == kAXWindowRole,
          facts.parent.subrole == kAXStandardWindowSubrole,
          facts.parent.modal.isKnownNonModal,
          facts.parent.native_window.pid == facts.process.pid,
          facts.parent.window_id == facts.parent.native_window.ref,
          facts.parent.frame.valid, facts.parent.frame.width > 0, facts.parent.frame.height > 0,
          facts.parent.native_window.frame.approximatelyEquals(facts.parent.frame),
          facts.sheet.parent_instance_ref == facts.parent.instance_ref,
          facts.sheet.role == kAXSheetRole,
          facts.sheet.subrole == nil || facts.sheet.subrole == "",
          facts.sheet.title == profile.modal, facts.sheet.depth == 1,
          (activationRead ? facts.sheet.focused != nil : facts.sheet.focused == true),
          facts.focused_window_instance_ref == facts.sheet.instance_ref,
          facts.sheet.modal.isKnownNonModal,
          facts.sheet.frame.valid, facts.sheet.frame.width > 0, facts.sheet.frame.height > 0,
          projectionEligible,
          let sheetNative = matchAXSheetWindow(facts.sheet.frame,
              attachedTo: facts.parent.native_window, windows: facts.native_windows) else { return nil }
    return ModalSheetBoundary(
        parent: ModalParentWindow(instance_ref: facts.parent.instance_ref,
            window_id: facts.parent.window_id, frame: facts.parent.native_window.frame,
            z_index: facts.parent.native_window.zIndex),
        sheet: ModalSheetWindow(instance_ref: facts.sheet.instance_ref,
            window_id: sheetNative.ref, parent_window_id: facts.parent.native_window.ref,
            frame: facts.sheet.frame, z_index: sheetNative.zIndex,
            ax_modal: facts.sheet.modal, focused: facts.sheet.focused == true),
        focused_window_id: sheetNative.ref)
}

struct ModalControlNode: Sendable {
    let instance_ref: String
    let parent: String?
    let window_id: String
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let frame: Rect
    let enabled: AxEnabledObservation
    let in_view: Bool
    let secure: Bool
    let actions: [String]
    let value: UiValue?
    let fingerprint: MenuFingerprint
}

struct ModalControlProjection: Encodable, Sendable, Equatable {
    let instance_ref: String
    let fingerprint: MenuFingerprint
    let label: String
    let frame: Rect
    let enabled: Bool
    let in_view: Bool
    let secure: Bool
    let actions: [String]
    let value: UiValue?

    private enum CodingKeys: String, CodingKey {
        case instance_ref, fingerprint, label, frame, enabled, in_view, secure, actions, value
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(instance_ref, forKey: .instance_ref)
        try values.encode(fingerprint, forKey: .fingerprint)
        try values.encode(label, forKey: .label)
        try values.encode(frame, forKey: .frame)
        try values.encode(enabled, forKey: .enabled)
        try values.encode(in_view, forKey: .in_view)
        try values.encode(secure, forKey: .secure)
        try values.encode(actions, forKey: .actions)
        try values.encode(value, forKey: .value)
    }
}

struct ModalControlCensusFacts: Sendable {
    let complete: Bool
    let sheet_root_ref: String
    let sheet_window_id: String
    let sheet_frame: Rect
    let process_pid: UInt32
    let nodes: [ModalControlNode]
}

private let modalInteractiveRoles: Set<String> = [
    "AXButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXTextField",
    "AXTextArea", "AXComboBox", "AXSlider", "AXSwitch", "AXDisclosureTriangle",
    "AXLink", "AXIncrementor", "AXStepper"
]

private func modalControlLabel(_ node: ModalControlNode,
                               profile: ModalSourceProfile) -> String? {
    if profile.kind == .setReminderCategory {
        // The popup title may reflect its current selection. The registered
        // editor identity is the observed AXDescription; never synthesize it.
        guard node.role == "AXPopUpButton", node.description == profile.control,
              node.title == nil || node.title == profile.control
                  || profile.choices.contains(node.title ?? "") else { return nil }
        return profile.control
    }
    let candidates = [node.title, node.description].compactMap { value -> String? in
        guard let value, !value.isEmpty,
              value == value.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        return value
    }
    guard !candidates.isEmpty, candidates.contains(profile.control) else { return nil }
    let others = candidates.filter { $0 != profile.control }
    if profile.kind == .setReminderCategory {
        guard others.allSatisfy({ profile.choices.contains($0) }) else { return nil }
    } else if !others.isEmpty {
        return nil
    }
    return profile.control
}

private func modalNodeTextIsRegistered(_ node: ModalControlNode,
                                      profile: ModalSourceProfile) -> Bool {
    let allowed = Set([profile.modal, profile.message, profile.control] + profile.choices)
    let labels = [node.title, node.description].compactMap { value -> String? in
        guard let value, !value.isEmpty else { return nil }
        return value
    }
    return labels.allSatisfy(allowed.contains)
}

private func modalRect(_ inner: Rect, isInside outer: Rect) -> Bool {
    inner.valid && outer.valid && inner.width > 0 && inner.height > 0
        && inner.x >= outer.x && inner.y >= outer.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height
}

private func modalFingerprintMatches(_ fingerprint: MenuFingerprint,
                                    node: ModalControlNode,
                                    label: String, profile: ModalSourceProfile,
                                    sheetWindowID: String, processPID: UInt32) -> Bool {
    let observedLabel = profile.kind == .setReminderCategory
        ? node.description : (node.title ?? node.description)
    return fingerprint.app == profile.bundle_id && fingerprint.app_pid == processPID
        && fingerprint.window_id == sheetWindowID && fingerprint.role == node.role
        && fingerprint.subrole == node.subrole
        && observedLabel == label && fingerprint.label == menuNormalizeLabel(observedLabel ?? "")
        && fingerprint.frame == [node.frame.x, node.frame.y, node.frame.width, node.frame.height]
            .map { Int64($0.rounded()) }
        && fingerprint.ancestor_roles.contains(kAXSheetRole)
}

/// Returns exactly the registered body control from a complete same-read
/// sheet subtree. Any extra actionable control or incomplete subtree rejects.
func modalControlProjection(profile: ModalSourceProfile,
                             facts: ModalControlCensusFacts) -> ModalControlProjection? {
    guard facts.complete, facts.process_pid > 0,
          facts.nodes.count > 0, facts.nodes.count <= 128,
          facts.sheet_frame.valid, facts.sheet_frame.width > 0, facts.sheet_frame.height > 0,
          !facts.sheet_root_ref.isEmpty, !facts.sheet_window_id.isEmpty,
          Set(facts.nodes.map(\.instance_ref)).count == facts.nodes.count,
          let root = facts.nodes.first(where: { $0.instance_ref == facts.sheet_root_ref }),
          root.parent == nil, root.role == kAXSheetRole,
          root.title == profile.modal,
          root.window_id == facts.sheet_window_id, root.frame == facts.sheet_frame else { return nil }
    let byRef = Dictionary(uniqueKeysWithValues: facts.nodes.map { ($0.instance_ref, $0) })
    for node in facts.nodes {
        guard !node.instance_ref.isEmpty, node.window_id == facts.sheet_window_id,
              !node.secure,
              node.frame.valid, node.frame.width > 0, node.frame.height > 0,
              modalRect(node.frame, isInside: facts.sheet_frame),
              modalNodeTextIsRegistered(node, profile: profile) else { return nil }
        if node.instance_ref != facts.sheet_root_ref {
            guard var parentRef = node.parent else { return nil }
            var visited = Set<String>()
            var reachedRoot = false
            while visited.insert(parentRef).inserted {
                guard let parent = byRef[parentRef], parent.window_id == facts.sheet_window_id else { return nil }
                if parentRef == facts.sheet_root_ref { reachedRoot = true; break }
                guard let next = parent.parent else { return nil }
                parentRef = next
            }
            guard reachedRoot else { return nil }
        }
    }
    let controls = facts.nodes.filter { modalInteractiveRoles.contains($0.role) || !$0.actions.isEmpty }
    guard controls.count == 1, let node = controls.first,
          node.role == profile.control_role,
          let label = modalControlLabel(node, profile: profile),
          node.enabled == .enabled, node.in_view, !node.secure,
          modalRect(node.frame, isInside: facts.sheet_frame),
          modalFingerprintMatches(node.fingerprint, node: node, label: label,
              profile: profile, sheetWindowID: facts.sheet_window_id, processPID: facts.process_pid) else { return nil }
    let requiredAction = profile.kind == .setReminderCategory ? "show_menu" : "press"
    guard node.actions.contains(requiredAction),
          Set(node.actions).count == node.actions.count,
          node.actions.allSatisfy({ ["press", "set_value", "show_menu", "scroll_to_visible"].contains($0) }) else { return nil }
    if profile.kind == .setReminderCategory {
        guard case .text(let currentValue)? = node.value,
              profile.choices.contains(currentValue) else { return nil }
    }
    return ModalControlProjection(instance_ref: node.instance_ref,
        fingerprint: node.fingerprint, label: label, frame: node.frame,
        enabled: true, in_view: true, secure: false, actions: node.actions, value: node.value)
}

struct ModalMenuAnchor: Encodable, Sendable, Equatable {
    let anchor_id: String
    let anchor_revision: UInt64
    let allowed_scope: ModalScopeRequest
    let source_session_id: String
    let session_epoch: UInt64
    let process: KernelProcessIdentity
    let parent_window_id: String
    let parent_window_frame: Rect
    let sheet_window_id: String
    let sheet_frame: Rect
    let popup_fingerprint: MenuFingerprint
    let popup_frame: Rect
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64
    let continuity: MenuAnchorContinuity

    func sameIdentity(_ other: ModalMenuAnchor) -> Bool {
        anchor_id == other.anchor_id && anchor_revision == other.anchor_revision
            && allowed_scope == other.allowed_scope
            && source_session_id == other.source_session_id && session_epoch == other.session_epoch
            && process == other.process && parent_window_id == other.parent_window_id
            && parent_window_frame == other.parent_window_frame
            && sheet_window_id == other.sheet_window_id && sheet_frame == other.sheet_frame
            && popup_fingerprint == other.popup_fingerprint && popup_frame == other.popup_frame
            && continuity == other.continuity
    }

    func withProvenance(sequence: UInt64, observedMS: UInt64) -> ModalMenuAnchor {
        ModalMenuAnchor(anchor_id: anchor_id, anchor_revision: anchor_revision,
            allowed_scope: allowed_scope, source_session_id: source_session_id,
            session_epoch: session_epoch, process: process,
            parent_window_id: parent_window_id, parent_window_frame: parent_window_frame,
            sheet_window_id: sheet_window_id, sheet_frame: sheet_frame,
            popup_fingerprint: popup_fingerprint, popup_frame: popup_frame,
            verified_source_sequence: sequence, verified_observed_ms: observedMS,
            continuity: continuity)
    }
}

struct ModalMenuItemProjection: Encodable, Sendable, Equatable {
    let instance_ref: String
    let fingerprint: MenuFingerprint
    let frame: Rect
    let label: String
    let direct_child: Bool
    let enabled: Bool
    let in_view: Bool
}

struct ModalMenuContext: Encodable, Sendable, Equatable {
    let context_id: String
    let source_session_id: String
    let opener: ModalMenuAnchor
    let menu_instance_ref: String
    let menu_fingerprint: MenuFingerprint
    let menu_frame: Rect
    let drawing_window: MenuDrawingWindow
    let items: [ModalMenuItemProjection]
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64

    func withProvenance(sequence: UInt64, observedMS: UInt64,
                        opener: ModalMenuAnchor? = nil) -> ModalMenuContext {
        ModalMenuContext(context_id: context_id, source_session_id: source_session_id,
            opener: opener ?? self.opener, menu_instance_ref: menu_instance_ref,
            menu_fingerprint: menu_fingerprint, menu_frame: menu_frame,
            drawing_window: drawing_window, items: items,
            verified_source_sequence: sequence, verified_observed_ms: observedMS)
    }
}

enum ModalSourceMenuStage: Sendable, Equatable, Encodable {
    case anchor(anchor: ModalMenuAnchor)
    case choice(context: ModalMenuContext)

    private enum Keys: String, CodingKey { case kind, anchor, context }
    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: Keys.self)
        switch self {
        case .anchor(let anchor):
            try values.encode("anchor", forKey: .kind)
            try values.encode(anchor, forKey: .anchor)
        case .choice(let context):
            try values.encode("choice", forKey: .kind)
            try values.encode(context, forKey: .context)
        }
    }
}

struct ModalSourceContext: Encodable, Sendable {
    let allowed_scope: ModalScopeRequest
    let source_session_id: String
    let session_epoch: UInt64
    let process: KernelProcessIdentity
    let parent: ModalParentWindow
    let sheet: ModalSheetWindow
    let focused_window_id: String
    let controls_complete: Bool
    let controls: [ModalControlProjection]
    let menu_stage: ModalSourceMenuStage?
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64

    func withProvenance(sequence: UInt64, observedMS: UInt64,
                        choiceOpener: ModalMenuAnchor? = nil) -> ModalSourceContext {
        let stage: ModalSourceMenuStage?
        switch menu_stage {
        case .anchor(let anchor):
            stage = .anchor(anchor: anchor.withProvenance(sequence: sequence, observedMS: observedMS))
        case .choice(let context):
            stage = .choice(context: context.withProvenance(sequence: sequence,
                observedMS: observedMS, opener: choiceOpener))
        case nil:
            stage = nil
        }
        return ModalSourceContext(allowed_scope: allowed_scope,
            source_session_id: source_session_id, session_epoch: session_epoch,
            process: process, parent: parent, sheet: sheet,
            focused_window_id: focused_window_id, controls_complete: controls_complete,
            controls: controls, menu_stage: stage,
            verified_source_sequence: sequence, verified_observed_ms: observedMS)
    }

    private enum CodingKeys: String, CodingKey {
        case allowed_scope, source_session_id, session_epoch, process, parent, sheet,
             focused_window_id, controls_complete, controls, menu_stage,
             verified_source_sequence, verified_observed_ms
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(allowed_scope, forKey: .allowed_scope)
        try values.encode(source_session_id, forKey: .source_session_id)
        try values.encode(session_epoch, forKey: .session_epoch)
        try values.encode(process, forKey: .process)
        try values.encode(parent, forKey: .parent)
        try values.encode(sheet, forKey: .sheet)
        try values.encode(focused_window_id, forKey: .focused_window_id)
        try values.encode(controls_complete, forKey: .controls_complete)
        try values.encode(controls, forKey: .controls)
        try values.encode(menu_stage, forKey: .menu_stage)
        try values.encode(verified_source_sequence, forKey: .verified_source_sequence)
        try values.encode(verified_observed_ms, forKey: .verified_observed_ms)
    }
}

func makeModalSourceContext(scope: ModalScopeRequest, profile: ModalSourceProfile,
                            sourceSessionID: String, sessionEpoch: UInt64,
                            process: KernelProcessIdentity, boundary: ModalSheetBoundary,
                            controls: [ModalControlProjection], menuStage: ModalSourceMenuStage?,
                            sourceSequence: UInt64, observedMS: UInt64) -> ModalSourceContext? {
    guard ModalSourceProfile.resolve(scope) == profile,
          !sourceSessionID.isEmpty, sourceSessionID.utf8.count <= 256,
          sessionEpoch > 0, process.pid > 0, process.start_seconds > 0,
          process.start_micros < 1_000_000,
          boundary.focused_window_id == boundary.sheet.window_id,
          boundary.parent.window_id == boundary.sheet.parent_window_id,
          boundary.parent.instance_ref != boundary.sheet.instance_ref,
          boundary.sheet.focused, boundary.sheet.ax_modal.isKnownNonModal,
          controls.count == 1,
          modalProvenancePairIsValid(sequence: sourceSequence, observedMS: observedMS),
          let control = controls.first,
          control.fingerprint.role == profile.control_role, control.label == profile.control,
          control.fingerprint.label == menuNormalizeLabel(control.label),
          control.enabled, control.in_view, !control.secure,
          control.fingerprint.app == profile.bundle_id,
          control.fingerprint.app_pid == process.pid,
          control.fingerprint.window_id == boundary.sheet.window_id else { return nil }
    if profile.kind != .setReminderCategory, menuStage != nil { return nil }
    switch menuStage {
    case .anchor(let anchor):
        guard anchor.allowed_scope == scope,
              anchor.source_session_id == sourceSessionID, anchor.session_epoch == sessionEpoch,
              anchor.process == process, anchor.parent_window_id == boundary.parent.window_id,
              anchor.parent_window_frame == boundary.parent.frame,
              anchor.sheet_window_id == boundary.sheet.window_id,
              anchor.sheet_frame == boundary.sheet.frame,
              anchor.popup_fingerprint == control.fingerprint,
              anchor.popup_frame == control.frame,
              anchor.verified_source_sequence == sourceSequence,
              anchor.verified_observed_ms == observedMS,
              anchor.continuity == .observedLifetime else { return nil }
    case .choice(let context):
        guard context.source_session_id == sourceSessionID,
              context.opener.allowed_scope == scope,
              context.opener.source_session_id == sourceSessionID,
              context.opener.session_epoch == sessionEpoch,
              context.opener.process == process,
              context.opener.parent_window_id == boundary.parent.window_id,
              context.opener.parent_window_frame == boundary.parent.frame,
              context.opener.sheet_window_id == boundary.sheet.window_id,
              context.opener.sheet_frame == boundary.sheet.frame,
              context.opener.popup_fingerprint == control.fingerprint,
              context.opener.popup_frame == control.frame,
              context.verified_source_sequence == sourceSequence,
              context.verified_observed_ms == observedMS,
              modalProvenanceFollows(context.verified_source_sequence, context.verified_observed_ms,
                  previousSequence: context.opener.verified_source_sequence,
                  previousObservedMS: context.opener.verified_observed_ms) else { return nil }
    case nil:
        break
    }
    return ModalSourceContext(allowed_scope: scope, source_session_id: sourceSessionID,
        session_epoch: sessionEpoch, process: process, parent: boundary.parent,
        sheet: boundary.sheet, focused_window_id: boundary.focused_window_id,
        controls_complete: true, controls: controls, menu_stage: menuStage,
        verified_source_sequence: sourceSequence, verified_observed_ms: observedMS)
}

struct ModalMenuItemRead: Sendable {
    let instance_ref: String
    let role: String
    let label: String
    let frame: Rect
    let direct_child: Bool
    let enabled: Bool
    let in_view: Bool
    let fingerprint: MenuFingerprint
}

struct ModalMenuReadFacts: Sendable {
    let complete: Bool
    let source_session_id: String
    let session_epoch: UInt64
    let process: KernelProcessIdentity
    let parent: ModalParentWindow
    let sheet: ModalSheetWindow
    let popup_fingerprint: MenuFingerprint
    let popup_frame: Rect
    let menu_instance_ref: String
    let menu_role: String
    let menu_fingerprint: MenuFingerprint
    let menu_frame: Rect
    let drawing_window: MenuDrawingWindow
    let drawing_windows: [MenuDrawingWindow]
    let items: [ModalMenuItemRead]
    let source_sequence: UInt64
    let observed_ms: UInt64
}

func makeModalMenuAnchor(profile: ModalSourceProfile, scope: ModalScopeRequest,
                         sourceSessionID: String, sessionEpoch: UInt64,
                         process: KernelProcessIdentity, boundary: ModalSheetBoundary,
                         control: ModalControlProjection, anchorID: String,
                         anchorRevision: UInt64,
                         sourceSequence: UInt64, observedMS: UInt64) -> ModalMenuAnchor? {
    guard profile.kind == .setReminderCategory,
          ModalSourceProfile.resolve(scope) == profile,
          !sourceSessionID.isEmpty, sourceSessionID.utf8.count <= 256,
          sessionEpoch > 0, anchorRevision > 0, process.pid > 0,
          process.start_seconds > 0, process.start_micros < 1_000_000,
          modalScopeTextIsBounded(anchorID),
          modalProvenancePairIsValid(sequence: sourceSequence, observedMS: observedMS),
          boundary.focused_window_id == boundary.sheet.window_id,
          control.fingerprint.role == profile.control_role, control.label == profile.control,
          control.fingerprint.label == menuNormalizeLabel(control.label),
          control.enabled, control.in_view, !control.secure,
          control.actions.contains("show_menu"),
          control.fingerprint.app == profile.bundle_id,
          control.fingerprint.app_pid == process.pid,
          control.fingerprint.window_id == boundary.sheet.window_id,
          control.fingerprint.role == profile.control_role,
          case .text(let currentValue)? = control.value,
          profile.choices.contains(currentValue),
          modalRect(control.frame, isInside: boundary.sheet.frame) else { return nil }
    return ModalMenuAnchor(anchor_id: anchorID, anchor_revision: anchorRevision,
        allowed_scope: scope, source_session_id: sourceSessionID,
        session_epoch: sessionEpoch, process: process,
        parent_window_id: boundary.parent.window_id, parent_window_frame: boundary.parent.frame,
        sheet_window_id: boundary.sheet.window_id, sheet_frame: boundary.sheet.frame,
        popup_fingerprint: control.fingerprint, popup_frame: control.frame,
        verified_source_sequence: sourceSequence, verified_observed_ms: observedMS,
        continuity: .observedLifetime)
}

func modalMenuContext(profile: ModalSourceProfile, scope: ModalScopeRequest,
                      opener: ModalMenuAnchor, facts: ModalMenuReadFacts,
                      contextID: String) -> ModalMenuContext? {
    guard profile.kind == .setReminderCategory, ModalSourceProfile.resolve(scope) == profile,
          facts.complete, modalScopeTextIsBounded(contextID),
          opener.continuity == .observedLifetime,
          opener.source_session_id == facts.source_session_id,
          opener.session_epoch == facts.session_epoch,
          opener.process == facts.process,
          opener.parent_window_id == facts.parent.window_id,
          opener.parent_window_frame == facts.parent.frame,
          opener.sheet_window_id == facts.sheet.window_id,
          opener.sheet_frame == facts.sheet.frame,
          facts.sheet.focused, facts.sheet.ax_modal.isKnownNonModal,
          opener.allowed_scope == scope,
          modalProvenanceFollows(facts.source_sequence, facts.observed_ms,
              previousSequence: opener.verified_source_sequence,
              previousObservedMS: opener.verified_observed_ms),
          facts.process.pid > 0, facts.process.start_seconds > 0,
          facts.process.start_micros < 1_000_000,
          facts.popup_fingerprint == opener.popup_fingerprint,
          facts.popup_frame == opener.popup_frame,
          facts.menu_role == "AXMenu", !facts.menu_instance_ref.isEmpty,
          facts.menu_fingerprint.app == profile.bundle_id,
          facts.menu_fingerprint.app_pid == facts.process.pid,
          facts.menu_fingerprint.role == "AXMenu",
          facts.menu_fingerprint.window_id == facts.sheet.window_id,
          facts.menu_fingerprint.frame == [facts.menu_frame.x, facts.menu_frame.y,
              facts.menu_frame.width, facts.menu_frame.height].map({ Int64($0.rounded()) }),
          facts.menu_frame.valid, facts.menu_frame.width > 0, facts.menu_frame.height > 0,
          facts.drawing_window.owner_pid == facts.process.pid,
          facts.drawing_window.layer == 101,
          facts.drawing_window.frame == facts.menu_frame,
          facts.items.count == profile.choices.count,
          Set(facts.items.map(\.label)) == Set(profile.choices),
          Set(facts.items.map(\.instance_ref)).count == facts.items.count,
          facts.items.allSatisfy({ item in
              item.role == "AXMenuItem" && item.direct_child && item.enabled && item.in_view
                  && !item.instance_ref.isEmpty && profile.choices.contains(item.label)
                  && modalRect(item.frame, isInside: facts.menu_frame)
                  && item.fingerprint.app == profile.bundle_id
                  && item.fingerprint.app_pid == facts.process.pid
                  && item.fingerprint.window_id == facts.sheet.window_id
                  && item.fingerprint.role == "AXMenuItem"
                  && item.fingerprint.label == menuNormalizeLabel(item.label)
                  && item.fingerprint.frame == [item.frame.x, item.frame.y,
                      item.frame.width, item.frame.height].map { Int64($0.rounded()) }
          }),
          uniqueMenuDrawingWindow(menuFrame: facts.menu_frame,
              itemFrames: facts.items.map(\.frame), windows: facts.drawing_windows,
              pid: facts.process.pid) == facts.drawing_window,
          let desired = scope.desired, facts.items.filter({ $0.label == desired }).count == 1 else { return nil }
    let items = facts.items.map {
        ModalMenuItemProjection(instance_ref: $0.instance_ref, fingerprint: $0.fingerprint,
            frame: $0.frame, label: $0.label, direct_child: true, enabled: true, in_view: true)
    }
    return ModalMenuContext(context_id: contextID, source_session_id: facts.source_session_id,
        opener: opener, menu_instance_ref: facts.menu_instance_ref,
        menu_fingerprint: facts.menu_fingerprint, menu_frame: facts.menu_frame,
        drawing_window: facts.drawing_window, items: items,
        verified_source_sequence: facts.source_sequence, verified_observed_ms: facts.observed_ms)
}

enum ModalCompletionResult: Encodable, Sendable, Equatable {
    case closed(parent_window_id: String, parent_window_frame: Rect, parent_z_index: UInt32,
                focused_window_id: String, matching_sheet_absent: Bool,
                background_policy: ModalBackgroundPolicy)
    case categoryReadback(parent_window_id: String, parent_window_frame: Rect,
                          sheet_window_id: String, sheet_frame: Rect,
                          focused_window_id: String, control_label: String, value: String)

    private enum Keys: String, CodingKey {
        case kind, parent_window_id, parent_window_frame, parent_z_index,
             focused_window_id, matching_sheet_absent, background_policy,
             sheet_window_id, sheet_frame, control_label, value
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .closed(parentID, parentFrame, parentZ, focusedID, absent, policy):
            try values.encode("closed", forKey: .kind)
            try values.encode(parentID, forKey: .parent_window_id)
            try values.encode(parentFrame, forKey: .parent_window_frame)
            try values.encode(parentZ, forKey: .parent_z_index)
            try values.encode(focusedID, forKey: .focused_window_id)
            try values.encode(absent, forKey: .matching_sheet_absent)
            try values.encode(policy, forKey: .background_policy)
        case let .categoryReadback(parentID, parentFrame, sheetID, sheetFrame, focusedID, label, value):
            try values.encode("category_readback", forKey: .kind)
            try values.encode(parentID, forKey: .parent_window_id)
            try values.encode(parentFrame, forKey: .parent_window_frame)
            try values.encode(sheetID, forKey: .sheet_window_id)
            try values.encode(sheetFrame, forKey: .sheet_frame)
            try values.encode(focusedID, forKey: .focused_window_id)
            try values.encode(label, forKey: .control_label)
            try values.encode(value, forKey: .value)
        }
    }
}

struct ModalCompletionContext: Encodable, Sendable, Equatable {
    let allowed_scope: ModalScopeRequest
    let source_session_id: String
    let session_epoch: UInt64
    let process: KernelProcessIdentity
    let result: ModalCompletionResult
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64

    func withProvenance(sequence: UInt64, observedMS: UInt64) -> ModalCompletionContext {
        ModalCompletionContext(allowed_scope: allowed_scope,
            source_session_id: source_session_id, session_epoch: session_epoch,
            process: process, result: result,
            verified_source_sequence: sequence, verified_observed_ms: observedMS)
    }
}

/// Worker-local continuity for the one fixed modal sheet in a MODAL watch.
/// The retained AX references never leave the AX worker; only the bounded
/// value-only opener anchor is published across reads.
final class ModalScopeRegistry {
    private struct Entry {
        let scope: ModalScopeRequest
        let profile: ModalSourceProfile
        let process: ProcessStamp
        let processIdentity: KernelProcessIdentity
        let parent: MenuRetainedToken
        let sheet: MenuRetainedToken
        let parentWindow: NativeWindow
        let sheetWindow: NativeWindow
        var popup: MenuRetainedToken?
        var popupFingerprint: MenuFingerprint?
        var popupFrame: Rect?
        var menuAnchor: ModalMenuAnchor?
        var menuObserved = false
    }

    let sessionID: String
    let sessionEpoch: UInt64
    private var revision: UInt64 = 0
    private var entry: Entry?

    init(sessionID: String, sessionEpoch: UInt64) {
        self.sessionID = sessionID
        self.sessionEpoch = sessionEpoch
    }

    func invalidate() { entry = nil }

    func notified(element: AXUIElement, name: String, application: AXUIElement) {
        guard let current = entry else { return }
        if current.parent.matches(element) {
            if [kAXUIElementDestroyedNotification, kAXWindowMovedNotification,
                kAXWindowResizedNotification].contains(name) {
                invalidate()
            }
            return
        }
        if current.sheet.matches(element) || current.popup?.matches(element) == true
            || CFEqual(application, element) {
            // Sheet/menu transitions are re-read under the exact current
            // parent/process/focus boundary before they can publish evidence.
            return
        }
        if name == kAXApplicationActivatedNotification || name == kAXApplicationDeactivatedNotification {
            return
        }
        invalidate()
    }

    func observeSheet(scope: ModalScopeRequest, profile: ModalSourceProfile,
                     process: ProcessStamp, processIdentity: KernelProcessIdentity,
                     parent: AXUIElement, sheet: AXUIElement,
                     parentWindow: NativeWindow, sheetWindow: NativeWindow) {
        if let current = entry,
           current.scope == scope, current.profile == profile,
           current.process == process, current.processIdentity == processIdentity,
           current.parent.matches(parent), current.sheet.matches(sheet),
           modalNativeWindowIdentityMatches(current.parentWindow, parentWindow),
           modalNativeWindowIdentityMatches(current.sheetWindow, sheetWindow) {
            return
        }
        entry = Entry(scope: scope, profile: profile, process: process,
            processIdentity: processIdentity, parent: MenuRetainedToken(parent),
            sheet: MenuRetainedToken(sheet), parentWindow: parentWindow,
            sheetWindow: sheetWindow)
    }

    func parentContinuityMatches(scope: ModalScopeRequest, profile: ModalSourceProfile,
                                 process: ProcessStamp, processIdentity: KernelProcessIdentity,
                                 parent: AXUIElement, parentWindow: NativeWindow) -> Bool {
        guard let current = entry else { return false }
        return current.scope == scope && current.profile == profile
            && current.process == process && current.processIdentity == processIdentity
            && current.parent.matches(parent)
            && modalNativeWindowIdentityMatches(current.parentWindow, parentWindow)
    }

    func makeOrReusePopupAnchor(scope: ModalScopeRequest, profile: ModalSourceProfile,
                                process: ProcessStamp, parent: AXUIElement, sheet: AXUIElement,
                                popup: AXUIElement, boundary: ModalSheetBoundary,
                                control: ModalControlProjection) -> ModalMenuAnchor? {
        guard profile.kind == .setReminderCategory, var current = entry,
              current.scope == scope, current.profile == profile, current.process == process,
              current.parent.matches(parent), current.sheet.matches(sheet),
              current.parentWindow.ref == boundary.parent.window_id,
              current.sheetWindow.ref == boundary.sheet.window_id else { return nil }
        if current.menuObserved {
            current.menuObserved = false
            current.menuAnchor = nil
        }
        if let retained = current.popup, retained.matches(popup),
           current.popupFingerprint == control.fingerprint,
           current.popupFrame == control.frame,
           let anchor = current.menuAnchor {
            entry = current
            return anchor
        }
        revision &+= 1
        guard revision > 0,
              let anchor = makeModalMenuAnchor(profile: profile, scope: scope,
                  sourceSessionID: sessionID, sessionEpoch: sessionEpoch,
                  process: current.processIdentity, boundary: boundary, control: control,
                  anchorID: "modal-anchor-\(UUID().uuidString.lowercased())",
                  anchorRevision: revision, sourceSequence: 0, observedMS: 0) else { return nil }
        current.popup = MenuRetainedToken(popup)
        current.popupFingerprint = control.fingerprint
        current.popupFrame = control.frame
        current.menuAnchor = anchor
        entry = current
        return anchor
    }

    func popupAnchorForMenu(scope: ModalScopeRequest, profile: ModalSourceProfile,
                            process: ProcessStamp, parent: AXUIElement, sheet: AXUIElement,
                            popup: AXUIElement, boundary: ModalSheetBoundary,
                            control: ModalControlProjection) -> ModalMenuAnchor? {
        guard profile.kind == .setReminderCategory, let current = entry,
              current.scope == scope, current.profile == profile, current.process == process,
              current.parent.matches(parent), current.sheet.matches(sheet),
              current.popup?.matches(popup) == true,
              current.popupFingerprint == control.fingerprint,
              current.popupFrame == control.frame,
              let anchor = current.menuAnchor,
              anchor.parent_window_id == boundary.parent.window_id,
              anchor.parent_window_frame == boundary.parent.frame,
              anchor.sheet_window_id == boundary.sheet.window_id,
              anchor.sheet_frame == boundary.sheet.frame else { return nil }
        entry?.menuObserved = true
        return anchor
    }

    func hasObservedMenu(scope: ModalScopeRequest, process: ProcessStamp,
                         parent: AXUIElement, sheet: AXUIElement,
                         popup: AXUIElement) -> Bool {
        guard let current = entry else { return false }
        return current.scope == scope && current.process == process
            && current.parent.matches(parent) && current.sheet.matches(sheet)
            && current.popup?.matches(popup) == true && current.menuObserved
    }

    func hasObservedSheet(scope: ModalScopeRequest, process: ProcessStamp,
                          processIdentity: KernelProcessIdentity,
                          parent: AXUIElement, parentWindow: NativeWindow) -> Bool {
        guard let current = entry else { return false }
        return current.scope == scope && current.process == process
            && current.processIdentity == processIdentity
            && current.parent.matches(parent)
            && modalNativeWindowIdentityMatches(current.parentWindow, parentWindow)
    }
}

struct ModalClosedReadFacts: Sendable {
    let bundle_id: String
    let application_pid: UInt32
    let process: KernelProcessIdentity
    let expected_process: KernelProcessIdentity
    let parent_role: String
    let parent_subrole: String?
    let source_session_id: String
    let session_epoch: UInt64
    let parent_window_id: String
    let expected_parent_window_id: String
    let parent_window_frame: Rect
    let expected_parent_window_frame: Rect
    let parent_z_index: UInt32
    let focused_window_id: String?
    let matching_sheet_absent: Bool
    let ax_window_root_count: Int
    let ax_sheet_count: Int
    let native_window_count: Int
    let parent_modal: ModalAXModalState
    let source_sequence: UInt64
    let observed_ms: UInt64
}

func modalClosedCompletion(profile: ModalSourceProfile, scope: ModalScopeRequest,
                            facts: ModalClosedReadFacts) -> ModalCompletionContext? {
    guard profile.kind != .setReminderCategory,
          ModalSourceProfile.resolve(scope) == profile,
          scope.background == profile.background,
          facts.bundle_id == profile.bundle_id,
          facts.application_pid > 0, facts.application_pid == facts.process.pid,
          facts.process == facts.expected_process,
          facts.process.start_seconds > 0, facts.process.start_micros < 1_000_000,
          facts.parent_role == kAXWindowRole,
          facts.parent_subrole == kAXStandardWindowSubrole,
          !facts.source_session_id.isEmpty, facts.session_epoch > 0,
          facts.process.pid > 0, facts.process.start_seconds > 0,
          facts.process.start_micros < 1_000_000,
          modalWindowReferenceIsValid(facts.parent_window_id),
          facts.parent_window_id == facts.expected_parent_window_id,
          facts.parent_window_frame == facts.expected_parent_window_frame,
          facts.parent_window_id.hasPrefix("window-"),
          facts.parent_window_frame.valid,
          facts.focused_window_id == facts.parent_window_id,
          facts.matching_sheet_absent, facts.ax_window_root_count == 1, facts.ax_sheet_count == 0,
          facts.native_window_count == 1, facts.parent_modal.isKnownNonModal,
          modalProvenancePairIsValid(sequence: facts.source_sequence, observedMS: facts.observed_ms) else { return nil }
    guard let background = scope.background else { return nil }
    return ModalCompletionContext(allowed_scope: scope, source_session_id: facts.source_session_id,
        session_epoch: facts.session_epoch, process: facts.process,
        result: .closed(parent_window_id: facts.parent_window_id,
            parent_window_frame: facts.parent_window_frame, parent_z_index: facts.parent_z_index,
            focused_window_id: facts.parent_window_id, matching_sheet_absent: true,
            background_policy: background),
        verified_source_sequence: facts.source_sequence, verified_observed_ms: facts.observed_ms)
}

func modalCategoryReadback(profile: ModalSourceProfile, scope: ModalScopeRequest,
                           source: ModalSourceContext,
                           control: ModalControlProjection) -> ModalCompletionContext? {
    guard profile.kind == .setReminderCategory,
          ModalSourceProfile.resolve(scope) == profile,
          source.allowed_scope == scope, !source.source_session_id.isEmpty,
          source.session_epoch > 0, source.process.pid > 0,
          source.process.start_seconds > 0, source.process.start_micros < 1_000_000,
          source.focused_window_id == source.sheet.window_id,
          source.parent.window_id == source.sheet.parent_window_id,
          source.parent.instance_ref != source.sheet.instance_ref,
          source.controls_complete, source.controls.count == 1,
          source.controls.first == control,
          source.menu_stage == nil,
          source.sheet.focused, source.sheet.ax_modal.isKnownNonModal,
          let desired = scope.desired,
          control.fingerprint.role == profile.control_role, control.label == profile.control,
          control.fingerprint.label == menuNormalizeLabel(control.label),
          control.enabled, control.in_view, !control.secure,
          case .text(let value)? = control.value, value == desired,
          profile.desired_choices.contains(value),
          modalProvenancePairIsValid(sequence: source.verified_source_sequence,
              observedMS: source.verified_observed_ms) else { return nil }
    return ModalCompletionContext(allowed_scope: scope, source_session_id: source.source_session_id,
        session_epoch: source.session_epoch, process: source.process,
        result: .categoryReadback(parent_window_id: source.parent.window_id,
            parent_window_frame: source.parent.frame, sheet_window_id: source.sheet.window_id,
            sheet_frame: source.sheet.frame, focused_window_id: source.focused_window_id,
            control_label: control.label, value: value),
        verified_source_sequence: source.verified_source_sequence,
        verified_observed_ms: source.verified_observed_ms)
}

func runModalContextTests() throws -> [String] {
    var results: [String] = []
    func record(_ name: String) { results.append(name) }
    try requireTest(validModalAXString("Continue")
        && !validModalAXString("Contin\u{0000}ue")
        && !validModalAXString("Continue\n")
        && !validModalAXString(String(repeating: "a", count: 513)),
        "modal identity text rejects control scalars and overflow without normalizing them")
    record("modal identity strings preserve exact raw AX labels")
    let decoder = JSONDecoder()
    let noticeEN = Data(#"{"kind":"dismiss_notice","application":"Interaction Fixture","modal":"Session notice","control":"Continue","background":"unchanged","no_unrelated_controls":true}"#.utf8)
    let decodedNotice = try decoder.decode(ModalScopeRequest.self, from: noticeEN)
    try requireTest(ModalSourceProfile.resolve(decodedNotice)?.profile_id == "modal-dismiss-notice-en-v1",
                    "modal scope resolves exact registered English notice profile")
    let encodedNotice = try JSONSerialization.jsonObject(with: JSONEncoder().encode(decodedNotice)) as? [String: Any]
    let encodedNoticeKeys = Set(encodedNotice?.keys.map { $0 } ?? [])
    try requireTest(encodedNoticeKeys
                    == Set(["kind", "application", "modal", "control", "background", "no_unrelated_controls"]),
                    "modal source scope encoding matches the Rust tagged union without extra fields")
    func modalWatchRequest(parentWindowID: Any?, includeModalScope: Bool = true,
                           command: String = "watch", addTextPolicy: Bool = false) -> NativeRequest? {
        var fields: [String: Any] = [
            "protocol_version": 1, "command": command, "bundle_id": mvpFixtureBundleID,
            "pid": 42, "output_dir": "/tmp/source-assets", "timeout_ms": 1000,
            "interval_ms": 1000, "clock_origin_unix_ms": 10, "session_epoch": 3,
            "watch_id": "watch-modal", "surface": ["id": "main", "epoch": 3]
        ]
        if includeModalScope { fields["modal_scope"] = encodedNotice }
        if let parentWindowID { fields["modal_parent_window_id"] = parentWindowID }
        if addTextPolicy {
            fields["text_policy"] = ["kind": "registered_editor", "window_id": "window-20"]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: fields) else { return nil }
        return try? SourceMain.decodeRequest(data)
    }
    try requireTest(modalWatchRequest(parentWindowID: "window-20")?.modal_parent_window_id == "window-20"
        && modalWatchRequest(parentWindowID: nil) == nil
        && modalWatchRequest(parentWindowID: "window-020") == nil
        && modalWatchRequest(parentWindowID: "window-0") == nil
        && modalWatchRequest(parentWindowID: "window-20", includeModalScope: false) == nil
        && modalWatchRequest(parentWindowID: "window-20", command: "observe") == nil
        && modalWatchRequest(parentWindowID: "window-20", addTextPolicy: true) == nil,
        "modal watch requires one canonical trusted parent window and excludes conflicting scopes")
    try requireTest(modalWindowReferenceIsValid("window-20")
        && !modalWindowReferenceIsValid("window-020")
        && !modalWindowReferenceIsValid("window-0")
        && !modalWindowReferenceIsValid("window-20x"),
        "modal parent references are canonical positive window identifiers")
    record("registered modal profiles and exact scope decoding")

    let reminder = ModalScopeRequest(kind: .setReminderCategory, application: "Interaction Fixture",
        modal: "Create reminder", control: "Reminder category", desired: "Work", no_unrelated_controls: true)
    let reminderProfile = ModalSourceProfile.resolve(reminder)!
    try requireTest(reminderProfile.profile_id == "modal-reminder-category-en-v1"
        && ModalSourceProfile.resolve(ModalScopeRequest(kind: .setReminderCategory,
            application: "Interaction Fixture", modal: "创建提醒", control: "提醒类别",
            desired: "个人", no_unrelated_controls: true))?.profile_id == "modal-reminder-category-zh-v1"
        && ModalSourceProfile.resolve(ModalScopeRequest(kind: .setReminderCategory,
            application: "Interaction Fixture", modal: "Create reminder", control: "Reminder category",
            desired: "Other", no_unrelated_controls: true)) == nil,
        "modal category scope binds locale and permits only frozen desired choices")
    let unknownField = Data(#"{"kind":"dismiss_notice","application":"Interaction Fixture","modal":"Session notice","control":"Continue","background":"unchanged","no_unrelated_controls":true,"extra":1}"#.utf8)
    try requireTest((try? decoder.decode(ModalScopeRequest.self, from: unknownField)) == nil,
                    "modal scope rejects unknown fields")
    record("modal scope rejects widened and non-desired variants")

    let parentFrame = Rect(CGRect(x: 80, y: 70, width: 900, height: 700))
    let sheetFrame = Rect(CGRect(x: 270, y: 180, width: 520, height: 280))
    let parentNative = NativeWindow(id: 20, pid: 42, frame: parentFrame, zIndex: 1)
    let sheetNative = NativeWindow(id: 21, pid: 42, frame: sheetFrame, zIndex: 0)
    let process = KernelProcessIdentity(pid: 42, start_seconds: 100, start_micros: 5)
    let parent = ModalSheetParentRead(instance_ref: "ax-parent", window_id: parentNative.ref,
        role: kAXWindowRole,
        subrole: kAXStandardWindowSubrole, frame: parentFrame, modal: .falseValue,
        native_window: parentNative)
    let sheet = ModalSheetRead(instance_ref: "ax-sheet", parent_instance_ref: "ax-parent",
        role: kAXSheetRole, subrole: nil, title: "Create reminder", frame: sheetFrame,
        depth: 1, focused: true, modal: .absent)
    let boundaryFacts = ModalSheetBoundaryFacts(bundle_id: mvpFixtureBundleID,
        application_role: kAXApplicationRole, process: process, current_process: process,
        frontmost: true,
        focused_window_instance_ref: "ax-sheet", ax_window_root_count: 1,
        ax_sheet_count: 1, parent: parent, sheet: sheet, native_windows: [sheetNative, parentNative])
    let boundary = modalSheetBoundary(profile: reminderProfile, facts: boundaryFacts)!
    try requireTest(boundary.sheet.window_id == sheetNative.ref
        && boundary.sheet.parent_window_id == parentNative.ref
        && boundary.focused_window_id == sheetNative.ref,
        "modal boundary emits exact attached foreground sheet")
    let inactiveBoundaryFacts = ModalSheetBoundaryFacts(bundle_id: mvpFixtureBundleID,
        application_role: kAXApplicationRole, process: process, current_process: process,
        frontmost: false, focused_window_instance_ref: "ax-sheet", ax_window_root_count: 1,
        ax_sheet_count: 1, parent: parent, sheet: sheet,
        native_windows: [sheetNative, parentNative])
    let activationBoundary = modalParentActivationBoundary(profile: reminderProfile,
        facts: inactiveBoundaryFacts)
    try requireTest(activationBoundary?.parent == boundary.parent
        && activationBoundary?.sheet.window_id == sheetNative.ref
        && activationBoundary?.sheet.parent_window_id == parentNative.ref
        && activationBoundary?.sheet.focused == true
        && modalSheetBoundary(profile: reminderProfile, facts: inactiveBoundaryFacts) == nil
        && modalParentActivationBoundary(profile: reminderProfile, facts: boundaryFacts) == nil
        && !canProjectMvpAXSheetForParentActivation(bundleID: mvpFixtureBundleID,
            globalFocusIsKnownOtherApp: false, focusedWindowMatchesSheet: true,
            sheetRole: kAXSheetRole, sheetFocused: true, sheetModal: nil,
            sheetSubrole: nil, parentRole: kAXWindowRole,
            parentSubrole: kAXStandardWindowSubrole, depth: 1,
            axWindowCount: 1, cgWindowCount: 2),
        "inactive modal activation needs a known foreign focus sample and preserves exact sheet topology")
    let inactiveUnfocusedSheet = ModalSheetRead(instance_ref: "ax-sheet",
        parent_instance_ref: "ax-parent", role: kAXSheetRole, subrole: nil,
        title: "Create reminder", frame: sheetFrame, depth: 1, focused: false, modal: .absent)
    let inactiveUnfocusedFacts = ModalSheetBoundaryFacts(bundle_id: mvpFixtureBundleID,
        application_role: kAXApplicationRole, process: process, current_process: process,
        frontmost: false, focused_window_instance_ref: "ax-sheet", ax_window_root_count: 1,
        ax_sheet_count: 1, parent: parent, sheet: inactiveUnfocusedSheet,
        native_windows: [sheetNative, parentNative])
    let inactiveUnfocusedBoundary = modalParentActivationBoundary(profile: reminderProfile,
        facts: inactiveUnfocusedFacts)
    let unknownFocusSheet = ModalSheetRead(instance_ref: "ax-sheet",
        parent_instance_ref: "ax-parent", role: kAXSheetRole, subrole: nil,
        title: "Create reminder", frame: sheetFrame, depth: 1, focused: nil, modal: .absent)
    let unknownFocusFacts = ModalSheetBoundaryFacts(bundle_id: mvpFixtureBundleID,
        application_role: kAXApplicationRole, process: process, current_process: process,
        frontmost: false, focused_window_instance_ref: "ax-sheet", ax_window_root_count: 1,
        ax_sheet_count: 1, parent: parent, sheet: unknownFocusSheet,
        native_windows: [sheetNative, parentNative])
    let foregroundUnfocusedFacts = ModalSheetBoundaryFacts(bundle_id: mvpFixtureBundleID,
        application_role: kAXApplicationRole, process: process, current_process: process,
        frontmost: true, focused_window_instance_ref: "ax-sheet", ax_window_root_count: 1,
        ax_sheet_count: 1, parent: parent, sheet: inactiveUnfocusedSheet,
        native_windows: [sheetNative, parentNative])
    try requireTest(inactiveUnfocusedBoundary?.sheet.focused == false
        && modalParentActivationBoundary(profile: reminderProfile, facts: unknownFocusFacts) == nil
        && modalSheetBoundary(profile: reminderProfile, facts: foregroundUnfocusedFacts) == nil
        && canProjectMvpAXSheetForParentActivation(bundleID: mvpFixtureBundleID,
            globalFocusIsKnownOtherApp: true, focusedWindowMatchesSheet: true,
            sheetRole: kAXSheetRole, sheetFocused: false, sheetModal: nil,
            sheetSubrole: nil, parentRole: kAXWindowRole,
            parentSubrole: kAXStandardWindowSubrole, depth: 1,
            axWindowCount: 1, cgWindowCount: 2)
        && !canProjectMvpAXSheetForParentActivation(bundleID: mvpFixtureBundleID,
            globalFocusIsKnownOtherApp: true, focusedWindowMatchesSheet: true,
            sheetRole: kAXSheetRole, sheetFocused: nil, sheetModal: nil,
            sheetSubrole: nil, parentRole: kAXWindowRole,
            parentSubrole: kAXStandardWindowSubrole, depth: 1,
            axWindowCount: 1, cgWindowCount: 2),
        "inactive activation accepts a known unfocused sheet, but unknown focus and foreground unfocused sheets fail closed")
    record("inactive modal parent activation remains readonly, bounded, and purpose-specific about focus")
    let parentAfterSheetClose = NativeWindow(id: parentNative.id, pid: parentNative.pid,
        frame: parentNative.frame, zIndex: 0)
    let changedParentFrame = NativeWindow(id: parentNative.id, pid: parentNative.pid,
        frame: Rect(CGRect(x: 81, y: 70, width: 900, height: 700)), zIndex: 0)
    let changedParentPID = NativeWindow(id: parentNative.id, pid: parentNative.pid + 1,
        frame: parentNative.frame, zIndex: 0)
    try requireTest(modalNativeWindowIdentityMatches(parentNative, parentAfterSheetClose)
        && !modalNativeWindowIdentityMatches(parentNative, changedParentFrame)
        && !modalNativeWindowIdentityMatches(parentNative, changedParentPID)
        && !modalNativeWindowIdentityMatches(parentNative,
            NativeWindow(id: parentNative.id + 1, pid: parentNative.pid,
                frame: parentNative.frame, zIndex: 0)),
        "modal close continuity tolerates stacking changes but rejects replacement roots")
    let unknownModal = ModalSheetRead(instance_ref: "ax-sheet", parent_instance_ref: "ax-parent",
        role: kAXSheetRole, subrole: nil, title: "Create reminder", frame: sheetFrame,
        depth: 1, focused: true, modal: .unavailable)
    try requireTest(modalSheetBoundary(profile: reminderProfile, facts: ModalSheetBoundaryFacts(
        bundle_id: mvpFixtureBundleID, application_role: kAXApplicationRole,
        process: process, current_process: process,
        frontmost: true, focused_window_instance_ref: "ax-sheet", ax_window_root_count: 1,
        ax_sheet_count: 1, parent: parent, sheet: unknownModal,
        native_windows: [sheetNative, parentNative])) == nil,
        "modal boundary rejects unknown AXModal state")
    record("modal sheet topology is same-process, focused, attached, and nonmodal")

    let rootFingerprint = MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
        window_id: sheetNative.ref, ancestor_roles: [kAXWindowRole], group: nil,
        role: kAXSheetRole, subrole: nil, label: "create reminder", sibling_index: 0,
        frame: [270, 180, 520, 280], scroll_container: nil)
    let popupFrame = Rect(CGRect(x: 400, y: 330, width: 220, height: 28))
    let popupFingerprint = MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
        window_id: sheetNative.ref, ancestor_roles: [kAXWindowRole, kAXSheetRole, "AXGroup"], group: nil,
        role: "AXPopUpButton", subrole: nil, label: "reminder category", sibling_index: 2,
        frame: [400, 330, 220, 28], scroll_container: nil)
    let popupNode = ModalControlNode(instance_ref: "popup-ref", parent: "row-ref",
        window_id: sheetNative.ref, role: "AXPopUpButton", subrole: nil,
        title: "Personal", description: "Reminder category", frame: popupFrame,
        enabled: .enabled, in_view: true, secure: false, actions: ["show_menu", "press"],
        value: .text("Personal"), fingerprint: popupFingerprint)
    let sheetRoot = ModalControlNode(instance_ref: "ax-sheet", parent: nil,
        window_id: sheetNative.ref, role: kAXSheetRole, subrole: nil,
        title: "Create reminder", description: nil, frame: sheetFrame,
        enabled: .unavailable, in_view: true, secure: false, actions: [], value: nil,
        fingerprint: rootFingerprint)
    let rowNode = ModalControlNode(instance_ref: "row-ref", parent: "ax-sheet",
        window_id: sheetNative.ref, role: "AXGroup", subrole: nil,
        title: nil, description: nil, frame: Rect(CGRect(x: 320, y: 290, width: 440, height: 100)),
        enabled: .unavailable, in_view: true, secure: false, actions: [], value: nil,
        fingerprint: MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
            window_id: sheetNative.ref, ancestor_roles: [kAXWindowRole, kAXSheetRole], group: nil,
            role: "AXGroup", subrole: nil, label: "", sibling_index: 1,
            frame: [320, 290, 440, 100], scroll_container: nil))
    let controlFacts = ModalControlCensusFacts(complete: true, sheet_root_ref: "ax-sheet",
        sheet_window_id: sheetNative.ref, sheet_frame: sheetFrame, process_pid: 42,
        nodes: [sheetRoot, rowNode, popupNode])
    let popupProjection = modalControlProjection(profile: reminderProfile, facts: controlFacts)!
    try requireTest(popupProjection.instance_ref == "popup-ref" && popupProjection.value == .text("Personal"),
                    "modal control census returns exact current popup value")
    try requireTest(popupProjection.fingerprint == popupFingerprint
                    && popupProjection.label == "Reminder category",
                    "modal popup keeps its actual fingerprint and uses its observed description as label")
    let popupWithoutDescription = ModalControlNode(instance_ref: "popup-ref", parent: "row-ref",
        window_id: sheetNative.ref, role: "AXPopUpButton", subrole: nil,
        title: "Personal", description: nil, frame: popupFrame,
        enabled: .enabled, in_view: true, secure: false, actions: ["show_menu", "press"],
        value: .text("Personal"), fingerprint: MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
            window_id: sheetNative.ref, ancestor_roles: [kAXWindowRole, kAXSheetRole, "AXGroup"],
            group: nil, role: "AXPopUpButton", subrole: nil, label: "personal",
            sibling_index: 2, frame: [400, 330, 220, 28], scroll_container: nil))
    let popupWithWrongDescription = ModalControlNode(instance_ref: "popup-ref", parent: "row-ref",
        window_id: sheetNative.ref, role: "AXPopUpButton", subrole: nil,
        title: "Personal", description: "Other", frame: popupFrame,
        enabled: .enabled, in_view: true, secure: false, actions: ["show_menu", "press"],
        value: .text("Personal"), fingerprint: popupFingerprint)
    try requireTest(modalControlProjection(profile: reminderProfile,
        facts: ModalControlCensusFacts(complete: true, sheet_root_ref: "ax-sheet",
            sheet_window_id: sheetNative.ref, sheet_frame: sheetFrame, process_pid: 42,
            nodes: [sheetRoot, rowNode, popupWithoutDescription])) == nil
        && modalControlProjection(profile: reminderProfile,
            facts: ModalControlCensusFacts(complete: true, sheet_root_ref: "ax-sheet",
                sheet_window_id: sheetNative.ref, sheet_frame: sheetFrame, process_pid: 42,
                nodes: [sheetRoot, rowNode, popupWithWrongDescription])) == nil,
        "modal popup rejects absent or nonregistered AXDescription without fabricating its label")
    let initialModalContext = makeModalSourceContext(scope: reminder, profile: reminderProfile,
        sourceSessionID: "watch-modal", sessionEpoch: 3, process: process,
        boundary: boundary, controls: [popupProjection], menuStage: nil,
        sourceSequence: 6, observedMS: 600)
    try requireTest(initialModalContext?.controls_complete == true
        && initialModalContext?.focused_window_id == sheetNative.ref,
        "modal context keeps one exact same-read control under the focused sheet")
    let extraButton = ModalControlNode(instance_ref: "extra-ref", parent: "ax-sheet",
        window_id: sheetNative.ref, role: "AXButton", subrole: nil,
        title: "Other action", description: nil, frame: Rect(CGRect(x: 130, y: 220, width: 100, height: 24)),
        enabled: .enabled, in_view: true, secure: false, actions: ["press"], value: nil,
        fingerprint: MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
            window_id: sheetNative.ref, ancestor_roles: [kAXWindowRole, kAXSheetRole], group: nil,
            role: "AXButton", subrole: nil, label: "other action", sibling_index: 3,
            frame: [130, 220, 100, 24], scroll_container: nil))
    try requireTest(modalControlProjection(profile: reminderProfile,
        facts: ModalControlCensusFacts(complete: true, sheet_root_ref: "ax-sheet",
            sheet_window_id: sheetNative.ref, sheet_frame: sheetFrame, process_pid: 42,
            nodes: [sheetRoot, rowNode, popupNode, extraButton])) == nil
        && modalControlProjection(profile: reminderProfile,
            facts: ModalControlCensusFacts(complete: false, sheet_root_ref: "ax-sheet",
                sheet_window_id: sheetNative.ref, sheet_frame: sheetFrame, process_pid: 42,
                nodes: [sheetRoot, rowNode, popupNode])) == nil,
        "modal control census rejects extra controls and incomplete traversal")
    record("modal sheet census admits one exact enabled visible secure-safe control")

    let anchor = makeModalMenuAnchor(profile: reminderProfile, scope: reminder,
        sourceSessionID: "watch-modal", sessionEpoch: 3, process: process,
        boundary: boundary, control: popupProjection, anchorID: "anchor-1",
        anchorRevision: 1,
        sourceSequence: 7, observedMS: 700)!
    func menuItem(_ label: String, index: UInt32) -> ModalMenuItemRead {
        let frame = Rect(CGRect(x: 420, y: 350 + CGFloat(index) * 28, width: 180, height: 24))
        return ModalMenuItemRead(instance_ref: "item-\(label)", role: "AXMenuItem", label: label,
            frame: frame, direct_child: true, enabled: true, in_view: true,
            fingerprint: MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
                window_id: sheetNative.ref, ancestor_roles: [kAXWindowRole, kAXSheetRole, "AXGroup", "AXPopUpButton", "AXMenu"], group: nil,
                role: "AXMenuItem", subrole: nil, label: menuNormalizeLabel(label),
                sibling_index: index, frame: [frame.x, frame.y, frame.width, frame.height].map { Int64($0) },
                scroll_container: nil))
    }
    let menuFrame = Rect(CGRect(x: 400, y: 340, width: 220, height: 100))
    let menuFingerprint = MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
        window_id: sheetNative.ref, ancestor_roles: [kAXWindowRole, kAXSheetRole, "AXGroup", "AXPopUpButton"], group: nil,
        role: "AXMenu", subrole: nil, label: "", sibling_index: 0,
        frame: [400, 340, 220, 100], scroll_container: nil)
    let items = [menuItem("Other", index: 0), menuItem("Personal", index: 1), menuItem("Work", index: 2)]
    let menuFacts = ModalMenuReadFacts(complete: true, source_session_id: "watch-modal",
        session_epoch: 3, process: process, parent: boundary.parent, sheet: boundary.sheet,
        popup_fingerprint: popupFingerprint, popup_frame: popupFrame,
        menu_instance_ref: "menu-current", menu_role: "AXMenu", menu_fingerprint: menuFingerprint,
        menu_frame: menuFrame,
        drawing_window: MenuDrawingWindow(window_id: 22, owner_pid: 42, layer: 101, frame: menuFrame),
        drawing_windows: [MenuDrawingWindow(window_id: 22, owner_pid: 42, layer: 101, frame: menuFrame)],
        items: items, source_sequence: 8, observed_ms: 800)
    let menuContext = modalMenuContext(profile: reminderProfile, scope: reminder,
        opener: anchor, facts: menuFacts, contextID: "menu-context-1")!
    try requireTest(menuContext.items.count == 3 && menuContext.opener.verified_source_sequence == 7
        && menuContext.verified_source_sequence == 8,
        "modal menu pairs the prior value-only opener with a fresh finite choice census")
    let incompleteMenu = ModalMenuReadFacts(complete: false, source_session_id: "watch-modal",
        session_epoch: 3, process: process, parent: boundary.parent, sheet: boundary.sheet,
        popup_fingerprint: popupFingerprint, popup_frame: popupFrame,
        menu_instance_ref: "menu-current", menu_role: "AXMenu", menu_fingerprint: menuFingerprint,
        menu_frame: menuFrame,
        drawing_window: MenuDrawingWindow(window_id: 22, owner_pid: 42, layer: 101, frame: menuFrame),
        drawing_windows: [MenuDrawingWindow(window_id: 22, owner_pid: 42, layer: 101, frame: menuFrame)],
        items: items, source_sequence: 8, observed_ms: 800)
    try requireTest(modalMenuContext(profile: reminderProfile, scope: reminder,
        opener: anchor, facts: incompleteMenu, contextID: "menu-context-2") == nil
        && modalMenuContext(profile: reminderProfile, scope: reminder, opener: anchor,
            facts: ModalMenuReadFacts(complete: true, source_session_id: "other-watch",
                session_epoch: 3, process: process, parent: boundary.parent, sheet: boundary.sheet,
                popup_fingerprint: popupFingerprint, popup_frame: popupFrame,
                menu_instance_ref: "menu-current", menu_role: "AXMenu", menu_fingerprint: menuFingerprint,
                menu_frame: menuFrame, drawing_window: menuFacts.drawing_window,
                drawing_windows: menuFacts.drawing_windows,
                items: items, source_sequence: 8, observed_ms: 800),
            contextID: "menu-context-3") == nil,
        "modal menu rejects incomplete or cross-session continuation")
    record("modal category menu requires fresh same-session complete direct-child census")

    let workFingerprint = MenuFingerprint(app: mvpFixtureBundleID, app_pid: 42,
        window_id: sheetNative.ref, ancestor_roles: [kAXSheetRole, "AXGroup"], group: nil,
        role: "AXPopUpButton", subrole: nil, label: "reminder category", sibling_index: 2,
        frame: [400, 330, 220, 28], scroll_container: nil)
    let workProjection = ModalControlProjection(instance_ref: popupProjection.instance_ref,
        fingerprint: workFingerprint, label: popupProjection.label,
        frame: popupProjection.frame, enabled: true, in_view: true, secure: false,
        actions: popupProjection.actions, value: .text("Work"))
    let readbackContext = makeModalSourceContext(scope: reminder, profile: reminderProfile,
        sourceSessionID: "watch-modal", sessionEpoch: 3, process: process,
        boundary: boundary, controls: [workProjection], menuStage: nil,
        sourceSequence: 9, observedMS: 900)
    try requireTest(readbackContext.flatMap {
        modalCategoryReadback(profile: reminderProfile, scope: reminder,
            source: $0, control: workProjection)
    }?.result == .categoryReadback(parent_window_id: parentNative.ref,
        parent_window_frame: parentFrame, sheet_window_id: sheetNative.ref,
        sheet_frame: sheetFrame, focused_window_id: sheetNative.ref,
        control_label: "Reminder category", value: "Work"),
        "modal category readback completes only on a fresh exact desired value")
    try requireTest(readbackContext.flatMap {
        modalCategoryReadback(profile: reminderProfile, scope: reminder,
            source: $0, control: popupProjection)
    } == nil,
        "modal category readback rejects the prior value")

    let closedScope = ModalScopeRequest(kind: .dismissNotice, application: "Interaction Fixture",
        modal: "Session notice", control: "Continue", background: .unchanged,
        no_unrelated_controls: true)
    let closedProfile = ModalSourceProfile.resolve(closedScope)!
    let closedFacts = ModalClosedReadFacts(bundle_id: mvpFixtureBundleID,
        application_pid: 42, process: process, expected_process: process,
        parent_role: kAXWindowRole,
        parent_subrole: kAXStandardWindowSubrole,
        source_session_id: "watch-close", session_epoch: 4,
        parent_window_id: parentNative.ref, expected_parent_window_id: parentNative.ref,
        parent_window_frame: parentFrame, expected_parent_window_frame: parentFrame,
        parent_z_index: parentNative.zIndex, focused_window_id: parentNative.ref,
        matching_sheet_absent: true, ax_window_root_count: 1, ax_sheet_count: 0,
        native_window_count: 1,
        parent_modal: .falseValue, source_sequence: 12, observed_ms: 1200)
    let closed = modalClosedCompletion(profile: closedProfile, scope: closedScope, facts: closedFacts)
    try requireTest(closed != nil && modalClosedCompletion(profile: reminderProfile,
        scope: reminder, facts: closedFacts) == nil,
        "modal button completion requires sheet absence and cannot complete category tasks")
    let wrongFocus = ModalClosedReadFacts(bundle_id: mvpFixtureBundleID,
        application_pid: 42, process: process, expected_process: process,
        parent_role: kAXWindowRole,
        parent_subrole: kAXStandardWindowSubrole,
        source_session_id: "watch-close", session_epoch: 4,
        parent_window_id: parentNative.ref, expected_parent_window_id: parentNative.ref,
        parent_window_frame: parentFrame, expected_parent_window_frame: parentFrame,
        parent_z_index: parentNative.zIndex, focused_window_id: sheetNative.ref,
        matching_sheet_absent: true, ax_window_root_count: 1, ax_sheet_count: 0,
        native_window_count: 1,
        parent_modal: .falseValue, source_sequence: 12, observed_ms: 1200)
    try requireTest(modalClosedCompletion(profile: closedProfile, scope: closedScope,
        facts: wrongFocus) == nil,
        "modal close verification rejects focus outside the restored parent")
    record("modal completion is read-only and matches frozen close or category result")
    return results
}
