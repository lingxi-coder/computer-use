import AppKit
import ApplicationServices
import CoreFoundation
import CoreGraphics

struct NativeModalExecutionPin: Sendable {
    let parentWindowID: String
    let processStamp: DeviceProcessStamp
}

/// Frozen MODAL task scope. This is deliberately narrower than a generic
/// accessibility binding and has no action or Source object references.
enum NativeModalAllowedScope: Codable, Sendable, Equatable {
    case dismissNotice(application: String, modal: String, control: String,
                       background: NativeModalBackgroundPolicy, noUnrelatedControls: Bool)
    case setReminderCategory(application: String, modal: String, control: String,
                             desired: String, noUnrelatedControls: Bool)
    case keepPreferences(application: String, modal: String, control: String,
                         background: NativeModalBackgroundPolicy, noUnrelatedControls: Bool)

    private enum Keys: String, CodingKey {
        case kind, application, modal, control, background, desired, no_unrelated_controls
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: Keys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "dismiss_notice":
            guard Set(values.allKeys) == Set([.kind, .application, .modal, .control, .background, .no_unrelated_controls]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid notice modal fields")
            }
            self = .dismissNotice(application: try values.decode(String.self, forKey: .application),
                modal: try values.decode(String.self, forKey: .modal),
                control: try values.decode(String.self, forKey: .control),
                background: try values.decode(NativeModalBackgroundPolicy.self, forKey: .background),
                noUnrelatedControls: try values.decode(Bool.self, forKey: .no_unrelated_controls))
        case "set_reminder_category":
            guard Set(values.allKeys) == Set([.kind, .application, .modal, .control, .desired, .no_unrelated_controls]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid category modal fields")
            }
            self = .setReminderCategory(application: try values.decode(String.self, forKey: .application),
                modal: try values.decode(String.self, forKey: .modal),
                control: try values.decode(String.self, forKey: .control),
                desired: try values.decode(String.self, forKey: .desired),
                noUnrelatedControls: try values.decode(Bool.self, forKey: .no_unrelated_controls))
        case "keep_preferences":
            guard Set(values.allKeys) == Set([.kind, .application, .modal, .control, .background, .no_unrelated_controls]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid preferences modal fields")
            }
            self = .keepPreferences(application: try values.decode(String.self, forKey: .application),
                modal: try values.decode(String.self, forKey: .modal),
                control: try values.decode(String.self, forKey: .control),
                background: try values.decode(NativeModalBackgroundPolicy.self, forKey: .background),
                noUnrelatedControls: try values.decode(Bool.self, forKey: .no_unrelated_controls))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "unknown MODAL scope")
        }
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: Keys.self)
        switch self {
        case .dismissNotice(let application, let modal, let control, let background, let noUnrelatedControls):
            try values.encode("dismiss_notice", forKey: .kind)
            try values.encode(application, forKey: .application); try values.encode(modal, forKey: .modal)
            try values.encode(control, forKey: .control); try values.encode(background, forKey: .background)
            try values.encode(noUnrelatedControls, forKey: .no_unrelated_controls)
        case .setReminderCategory(let application, let modal, let control, let desired, let noUnrelatedControls):
            try values.encode("set_reminder_category", forKey: .kind)
            try values.encode(application, forKey: .application); try values.encode(modal, forKey: .modal)
            try values.encode(control, forKey: .control); try values.encode(desired, forKey: .desired)
            try values.encode(noUnrelatedControls, forKey: .no_unrelated_controls)
        case .keepPreferences(let application, let modal, let control, let background, let noUnrelatedControls):
            try values.encode("keep_preferences", forKey: .kind)
            try values.encode(application, forKey: .application); try values.encode(modal, forKey: .modal)
            try values.encode(control, forKey: .control); try values.encode(background, forKey: .background)
            try values.encode(noUnrelatedControls, forKey: .no_unrelated_controls)
        }
    }

    var valid: Bool {
        switch self {
        case .dismissNotice(let app, let modal, let control, let background, let noUnrelated):
            return noUnrelated && background == .unchanged && app == "Interaction Fixture"
                && ((modal == "Session notice" && control == "Continue")
                    || (modal == "会话提示" && control == "继续"))
        case .setReminderCategory(let app, let modal, let control, let desired, let noUnrelated):
            return noUnrelated && app == "Interaction Fixture"
                && ((modal == "Create reminder" && control == "Reminder category"
                     && ["Personal", "Work"].contains(desired))
                    || (modal == "创建提醒" && control == "提醒类别"
                        && ["个人", "工作"].contains(desired)))
        case .keepPreferences(let app, let modal, let control, let background, let noUnrelated):
            return noUnrelated && background == .readOnly && app == "Interaction Fixture"
                && ((modal == "Confirm preferences" && control == "Keep current selection")
                    || (modal == "确认偏好设置" && control == "保留当前选择"))
        }
    }

    var modalLabel: String {
        switch self {
        case .dismissNotice(_, let modal, _, _, _),
             .setReminderCategory(_, let modal, _, _, _),
             .keepPreferences(_, let modal, _, _, _): modal
        }
    }
    var controlLabel: String {
        switch self {
        case .dismissNotice(_, _, let control, _, _),
             .setReminderCategory(_, _, let control, _, _),
             .keepPreferences(_, _, let control, _, _): control
        }
    }
    var isCategory: Bool {
        if case .setReminderCategory = self { return true }
        return false
    }
    var desiredChoice: String? {
        if case .setReminderCategory(_, _, _, let desired, _) = self { return desired }
        return nil
    }
    var choices: [String] {
        switch self {
        case .setReminderCategory(_, let modal, _, _, _):
            return modal == "Create reminder" ? ["Other", "Personal", "Work"] : ["其他", "个人", "工作"]
        default: return []
        }
    }
    var controlRole: String { isCategory ? kAXPopUpButtonRole : kAXButtonRole }
    var requiredAction: String { isCategory ? "show_menu" : "press" }
    var semanticID: String {
        switch self {
        case .dismissNotice(_, let modal, let control, _, _):
            if modal == "Session notice" && control == "Continue" { return "modal-session-notice-continue-en" }
            return "modal-session-notice-continue-zh"
        case .setReminderCategory(_, let modal, let control, _, _):
            if modal == "Create reminder" && control == "Reminder category" { return "modal-reminder-category-en" }
            return "modal-reminder-category-zh"
        case .keepPreferences(_, let modal, let control, _, _):
            if modal == "Confirm preferences" && control == "Keep current selection" {
                return "modal-confirm-preferences-keep-en"
            }
            return "modal-confirm-preferences-keep-zh"
        }
    }
}

enum NativeModalBackgroundPolicy: String, Codable, Sendable, Equatable {
    case unchanged
    case readOnly = "read_only"
}

struct NativeDeviceContextModalControl: Codable, Sendable, Equatable {
    let fingerprint: NativeDeviceContextFingerprint
    let frame: HitRect
    let enabled: Bool
    let in_view: Bool
    let secure: Bool
    let actions: [String]
    let value: NativeRowSelectorValue?

    private enum CodingKeys: String, CodingKey {
        case fingerprint, frame, enabled, in_view, secure, actions, value
    }

    func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(fingerprint, forKey: .fingerprint)
        try fields.encode(frame, forKey: .frame)
        try fields.encode(enabled, forKey: .enabled)
        try fields.encode(in_view, forKey: .in_view)
        try fields.encode(secure, forKey: .secure)
        try fields.encode(actions, forKey: .actions)
        // The Rust Option field and strict Device wire require null to remain
        // explicit so absence cannot be confused with a truncated payload.
        try fields.encode(value, forKey: .value)
    }

    var valid: Bool {
        fingerprint.valid && frame.valid && fingerprint.frame == frame.rounded
            && enabled && in_view && !secure && actions.count <= 8
            && Set(actions).count == actions.count
            && actions.allSatisfy { ["press", "show_menu", "set_value", "scroll_to_visible"].contains($0) }
    }
}

struct NativeDeviceContextModalSheet: Codable, Sendable, Equatable {
    let window: NativeDeviceContextWindow
    let parent_window_id: String
    let ax_modal: NativeModalAxModalState
    let focused: Bool
}

enum NativeModalAxModalState: String, Codable, Sendable, Equatable {
    case absent
    case falseValue = "false"
}

struct NativeDeviceContextModalMenuItem: Codable, Sendable, Equatable {
    let fingerprint: NativeDeviceContextFingerprint
    let label: String
    let frame: HitRect
    let direct_child: Bool
    let enabled: Bool
    let in_view: Bool
}

enum NativeDeviceContextModalStage: Codable, Sendable, Equatable {
    case button(target: NativeDeviceContextFingerprint)
    case categoryOpener(target: NativeDeviceContextFingerprint)
    case categoryChoice(opener: NativeDeviceContextFingerprint,
                        menu: NativeDeviceContextFingerprint,
                        menuFrame: HitRect,
                        drawingWindow: NativeMenuDrawingWindow,
                        items: [NativeDeviceContextModalMenuItem])

    private enum Keys: String, CodingKey { case kind, target, opener, menu, menu_frame, drawing_window, items }
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: Keys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "button":
            guard Set(values.allKeys) == Set([.kind, .target]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid button modal stage")
            }
            self = .button(target: try values.decode(NativeDeviceContextFingerprint.self, forKey: .target))
        case "category_opener":
            guard Set(values.allKeys) == Set([.kind, .target]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid category opener stage")
            }
            self = .categoryOpener(target: try values.decode(NativeDeviceContextFingerprint.self, forKey: .target))
        case "category_choice":
            guard Set(values.allKeys) == Set([.kind, .opener, .menu, .menu_frame, .drawing_window, .items]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid category choice stage")
            }
            self = .categoryChoice(opener: try values.decode(NativeDeviceContextFingerprint.self, forKey: .opener),
                menu: try values.decode(NativeDeviceContextFingerprint.self, forKey: .menu),
                menuFrame: try values.decode(HitRect.self, forKey: .menu_frame),
                drawingWindow: try values.decode(NativeMenuDrawingWindow.self, forKey: .drawing_window),
                items: try values.decode([NativeDeviceContextModalMenuItem].self, forKey: .items))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "unknown MODAL witness stage")
        }
    }
    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: Keys.self)
        switch self {
        case .button(let target):
            try values.encode("button", forKey: .kind); try values.encode(target, forKey: .target)
        case .categoryOpener(let target):
            try values.encode("category_opener", forKey: .kind); try values.encode(target, forKey: .target)
        case .categoryChoice(let opener, let menu, let frame, let drawing, let items):
            try values.encode("category_choice", forKey: .kind); try values.encode(opener, forKey: .opener)
            try values.encode(menu, forKey: .menu); try values.encode(frame, forKey: .menu_frame)
            try values.encode(drawing, forKey: .drawing_window); try values.encode(items, forKey: .items)
        }
    }
}

struct NativeDeviceContextModalV1: Codable, Sendable, Equatable {
    let stage: NativeDeviceContextModalStage
    let app: NativeDeviceContextApp
    let parent: NativeDeviceContextWindow
    let sheet: NativeDeviceContextModalSheet
    let focused_window_id: String
    let controls_complete: Bool
    let controls: [NativeDeviceContextModalControl]
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64

    static let maximumSerializedBytes = 8 * 1024

    var validShape: Bool {
        guard app.bundle_id == "com.lingxi.computer-user.mvp-fixture",
              app.pid > 0 && app.pid <= UInt32(Int32.max),
              windowReferenceIsValid(parent.window_id), windowReferenceIsValid(sheet.window.window_id),
              parent.window_id != sheet.window.window_id,
              parent.kind == .window, !parent.modal, parent.frame.valid,
              sheet.window.kind == .sheet, sheet.window.modal,
              sheet.window.owner_bundle_id == app.bundle_id, sheet.window.frame.valid,
              modalRectContains(parent.frame, sheet.window.frame),
              sheet.parent_window_id == parent.window_id,
              sheet.ax_modal == .absent || sheet.ax_modal == .falseValue,
              sheet.focused, focused_window_id == sheet.window.window_id,
              controls_complete, controls.count == 1, controls[0].valid,
              controls[0].fingerprint.app == app.bundle_id,
              controls[0].fingerprint.app_pid == app.pid,
              controls[0].fingerprint.window_id == sheet.window.window_id,
              controls[0].fingerprint.ancestor_roles.first == kAXWindowRole,
              controls[0].fingerprint.ancestor_roles.dropFirst().first == kAXSheetRole,
              controls[0].fingerprint.ancestor_roles.filter({ $0 == kAXSheetRole }).count == 1,
              controls[0].frame.rounded == controls[0].fingerprint.frame,
              modalRectContains(sheet.window.frame, controls[0].frame),
              verified_source_sequence > 0, verified_observed_ms > 0 else { return false }
        switch stage {
        case .button(let target):
            return target == controls[0].fingerprint && target.role == kAXButtonRole
                && target.label == controls[0].fingerprint.label
                && controls[0].value == nil && controls[0].actions.contains("press")
        case .categoryOpener(let target):
            guard case .text(let value)? = controls[0].value else { return false }
            return target == controls[0].fingerprint && target.role == kAXPopUpButtonRole
                && target.label == controls[0].fingerprint.label
                && ["Other", "Personal", "Work", "其他", "个人", "工作"].contains(value)
                && controls[0].actions.contains("show_menu")
        case .categoryChoice(let opener, let menu, let frame, let drawing, let items):
            guard opener == controls[0].fingerprint, opener.role == kAXPopUpButtonRole,
                  menu.valid, menu.role == kAXMenuRole, menu.app == app.bundle_id,
                  menu.app_pid == app.pid, menu.window_id == sheet.window.window_id,
                  menu.ancestor_roles == opener.ancestor_roles + [opener.role],
                  menuFrameEqual(frame, menu), drawing.valid, drawing.owner_pid == app.pid,
                  drawing.frame == frame, items.count == 3 else { return false }
            let allowed = Set(["Other", "Personal", "Work", "其他", "个人", "工作"].map(bindingLabel))
            let labels = items.map(\.label)
            let english = Set(["Other", "Personal", "Work"].map(bindingLabel))
            let chinese = Set(["其他", "个人", "工作"].map(bindingLabel))
            return Set(labels).count == 3 && Set(labels).isSubset(of: allowed)
                && (Set(labels) == english || Set(labels) == chinese)
                && items.allSatisfy { item in item.fingerprint.valid && item.fingerprint.role == kAXMenuItemRole
                    && item.fingerprint.app == app.bundle_id && item.fingerprint.app_pid == app.pid
                    && item.fingerprint.window_id == sheet.window.window_id
                    && item.fingerprint.label == bindingLabel(item.label)
                    && item.fingerprint.ancestor_roles.last == kAXMenuRole
                    && item.frame.valid && item.fingerprint.frame == item.frame.rounded
                    && item.direct_child && item.enabled && item.in_view }
        }
    }

    func valid(for allowed: NativeModalAllowedScope, pinnedParentWindowID: String? = nil) -> Bool {
        guard allowed.valid, validShape,
              windowReferenceIsValid(parent.window_id), windowReferenceIsValid(sheet.window.window_id),
              parent.window_id != sheet.window.window_id,
              pinnedParentWindowID.map({ parent.window_id == $0 }) ?? true,
              parent.kind == .window, !parent.modal, parent.title == nil,
              parent.owner_bundle_id == app.bundle_id, parent.frame.valid,
              sheet.window.kind == .sheet, sheet.window.modal,
              sheet.window.owner_bundle_id == app.bundle_id,
              sheet.window.title == allowed.modalLabel, sheet.window.frame.valid,
              modalRectContains(parent.frame, sheet.window.frame),
              sheet.parent_window_id == parent.window_id,
              sheet.ax_modal == .absent || sheet.ax_modal == .falseValue,
              sheet.focused, focused_window_id == sheet.window.window_id,
              controls_complete, controls.count == 1, controls[0].valid,
              controls[0].fingerprint.app == app.bundle_id,
              controls[0].fingerprint.app_pid == app.pid,
              controls[0].fingerprint.window_id == sheet.window.window_id,
              controls[0].fingerprint.role == allowed.controlRole,
              controls[0].fingerprint.label == bindingLabel(allowed.controlLabel),
              controls[0].fingerprint.ancestor_roles.first == kAXWindowRole,
              controls[0].fingerprint.ancestor_roles.dropFirst().first == kAXSheetRole,
              controls[0].fingerprint.ancestor_roles.filter({ $0 == kAXSheetRole }).count == 1,
              controls[0].frame.rounded == controls[0].fingerprint.frame,
              modalRectContains(sheet.window.frame, controls[0].frame),
              controls[0].actions.contains(allowed.requiredAction),
              verified_source_sequence > 0, verified_observed_ms > 0 else { return false }
        if allowed.isCategory {
            guard case .text(let value)? = controls[0].value, allowed.choices.contains(value) else { return false }
        } else if controls[0].value != nil { return false }

        switch (allowed.isCategory, stage) {
        case (false, .button(let target)):
            return target == controls[0].fingerprint
                && target.role == kAXButtonRole && target.label == bindingLabel(allowed.controlLabel)
        case (true, .categoryOpener(let target)):
            return target == controls[0].fingerprint
                && target.role == kAXPopUpButtonRole && target.label == bindingLabel(allowed.controlLabel)
        case (true, .categoryChoice(let opener, let menu, let menuFrame, let drawing, let items)):
            guard opener == controls[0].fingerprint, menu.valid, menu.role == kAXMenuRole,
                  menu.app == app.bundle_id, menu.app_pid == app.pid,
                  menu.window_id == sheet.window.window_id,
                  menu.ancestor_roles == opener.ancestor_roles + [opener.role],
                  menuFrame.valid, menu.frame == menuFrame.rounded,
                  drawing.valid, drawing.owner_pid == app.pid, drawing.frame == menuFrame,
                  modalRectContains(sheet.window.frame, menuFrame),
                  items.count == allowed.choices.count else { return false }
            let labels = items.map(\.label)
            let expectedLabels = Set(allowed.choices.map(bindingLabel))
            guard Set(labels).count == labels.count, Set(labels) == expectedLabels,
                  labels.allSatisfy({ $0 == bindingLabel($0) }),
                  items.allSatisfy({ item in item.fingerprint.valid && item.fingerprint.role == kAXMenuItemRole
                    && item.fingerprint.app == app.bundle_id && item.fingerprint.app_pid == app.pid
                    && item.fingerprint.window_id == sheet.window.window_id
                    && item.fingerprint.label == bindingLabel(item.label)
                    && item.fingerprint.ancestor_roles.last == kAXMenuRole
                    && item.frame.valid && item.fingerprint.frame == item.frame.rounded
                    && item.direct_child && item.enabled && item.in_view
                    && menuFrame.contains(x: item.frame.x + item.frame.width / 2,
                        y: item.frame.y + item.frame.height / 2) }) else { return false }
            return allowed.choices.contains(allowed.desiredChoice ?? "")
        default:
            return false
        }
    }

    func targetFingerprint(for action: String, allowed: NativeModalAllowedScope) -> NativeDeviceContextFingerprint? {
        switch (action, stage) {
        case ("ax_press", .button(let target)): target
        case ("ax_show_menu", .categoryOpener(let target)): target
        case ("ax_menu_press", .categoryChoice(_, _, _, _, let items)):
            items.first(where: { $0.label == bindingLabel(allowed.desiredChoice ?? "") })?.fingerprint
        default: nil
        }
    }

}

private func menuFrameEqual(_ frame: HitRect, _ fingerprint: NativeDeviceContextFingerprint) -> Bool {
    frame.valid && fingerprint.frame == frame.rounded
}

private func modalRectContains(_ outer: HitRect, _ inner: HitRect) -> Bool {
    outer.valid && inner.valid && inner.x >= outer.x && inner.y >= outer.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height
}

struct NativeModalMenuAnchor: Codable, Sendable, Equatable {
    let anchor_id: String
    let anchor_revision: UInt64
    let allowed_scope: NativeModalAllowedScope
    let source_session_id: String
    let session_epoch: UInt64
    let process: NativeMenuProcessIdentity
    let parent_window_id: String
    let parent_window_frame: HitRect
    let sheet_window_id: String
    let sheet_frame: HitRect
    let popup_fingerprint: NativeBindingFingerprint
    let popup_frame: HitRect
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64
    let continuity: String

    var valid: Bool {
        guard allowed_scope.valid, allowed_scope.isCategory, process.valid,
              nativeID(anchor_id), anchor_revision > 0, nativeID(source_session_id), session_epoch > 0,
              windowReferenceIsValid(parent_window_id), windowReferenceIsValid(sheet_window_id),
              parent_window_id != sheet_window_id, parent_window_frame.valid, sheet_frame.valid,
              popup_frame.valid, continuity == "observed_lifetime",
              verified_source_sequence > 0, verified_observed_ms > 0,
              process.pid == popup_fingerprint.app_pid,
              popup_fingerprint.valid, popup_fingerprint.scroll_container == nil,
              popup_fingerprint.window_id == sheet_window_id,
              popup_fingerprint.role == kAXPopUpButtonRole,
              popup_fingerprint.label == bindingLabel(allowed_scope.controlLabel),
              popup_fingerprint.ancestor_roles.first == kAXWindowRole,
              popup_fingerprint.ancestor_roles.dropFirst().first == kAXSheetRole,
              popup_fingerprint.ancestor_roles.filter({ $0 == kAXSheetRole }).count == 1,
              popup_fingerprint.frame == popup_frame.rounded,
              parent_window_frame.contains(x: popup_frame.x + popup_frame.width / 2,
                  y: popup_frame.y + popup_frame.height / 2) else { return false }
        return true
    }

    func sameIdentity(_ other: NativeModalMenuAnchor) -> Bool {
        anchor_id == other.anchor_id && anchor_revision == other.anchor_revision
            && allowed_scope == other.allowed_scope && source_session_id == other.source_session_id
            && session_epoch == other.session_epoch && process == other.process
            && parent_window_id == other.parent_window_id && parent_window_frame == other.parent_window_frame
            && sheet_window_id == other.sheet_window_id && sheet_frame == other.sheet_frame
            && popup_fingerprint == other.popup_fingerprint && popup_frame == other.popup_frame
            && verified_source_sequence == other.verified_source_sequence
            && verified_observed_ms == other.verified_observed_ms
            && continuity == other.continuity
    }
}

struct NativeModalMenuItemProjection: Codable, Sendable, Equatable {
    let instance_ref: String
    let fingerprint: NativeBindingFingerprint
    let label: String
    let frame: HitRect
    let direct_child: Bool
    let enabled: Bool
    let in_view: Bool
}

struct NativeModalMenuContext: Codable, Sendable, Equatable {
    let context_id: String
    let opener: NativeModalMenuAnchor
    let source_session_id: String
    let menu_instance_ref: String
    let menu_fingerprint: NativeBindingFingerprint
    let menu_frame: HitRect
    let drawing_window: NativeMenuDrawingWindow
    let items: [NativeModalMenuItemProjection]
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64

    var valid: Bool {
        guard opener.valid, nativeID(context_id), nativeID(source_session_id),
              nativeID(menu_instance_ref), source_session_id == opener.source_session_id,
              verified_source_sequence > opener.verified_source_sequence,
              verified_observed_ms > opener.verified_observed_ms,
              menu_fingerprint.valid, menu_fingerprint.scroll_container == nil,
              menu_fingerprint.app == opener.popup_fingerprint.app,
              menu_fingerprint.app_pid == opener.process.pid,
              menu_fingerprint.window_id == opener.sheet_window_id,
              menu_fingerprint.role == kAXMenuRole,
              menu_fingerprint.ancestor_roles == opener.popup_fingerprint.ancestor_roles + [opener.popup_fingerprint.role],
              menu_frame.valid, menu_fingerprint.frame == menu_frame.rounded,
              drawing_window.valid, drawing_window.owner_pid == opener.process.pid,
              drawing_window.frame == menu_frame, items.count == opener.allowed_scope.choices.count else { return false }
        let labels = items.map(\.label)
        return Set(labels).count == labels.count && Set(labels) == Set(opener.allowed_scope.choices)
            && items.allSatisfy { item in item.fingerprint.valid && item.fingerprint.scroll_container == nil
                && item.fingerprint.app == menu_fingerprint.app && item.fingerprint.app_pid == menu_fingerprint.app_pid
                && item.fingerprint.window_id == menu_fingerprint.window_id
                && item.fingerprint.role == kAXMenuItemRole
                && item.fingerprint.label == bindingLabel(item.label)
                && item.fingerprint.ancestor_roles.last == kAXMenuRole
                && item.fingerprint.frame == item.frame.rounded && item.frame.valid
                && item.direct_child && item.enabled && item.in_view
                && menu_frame.contains(x: item.frame.x + item.frame.width / 2,
                    y: item.frame.y + item.frame.height / 2) }
            && opener.allowed_scope.choices.contains(opener.allowed_scope.desiredChoice ?? "")
    }
}

enum NativeModalBindingScope: Codable, Sendable, Equatable {
    case button
    case categoryOpener(anchor: NativeModalMenuAnchor, attemptDeadlineMS: UInt64)
    case categoryChoice(context: NativeModalMenuContext, openedBy: NativeMenuOpeningRef)

    private enum Keys: String, CodingKey { case kind, anchor, attempt_deadline_ms, context, opened_by }
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: Keys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "button":
            guard Set(values.allKeys) == Set([.kind]) else { throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid modal button scope") }
            self = .button
        case "category_opener":
            guard Set(values.allKeys) == Set([.kind, .anchor, .attempt_deadline_ms]) else { throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid modal opener scope") }
            self = .categoryOpener(anchor: try values.decode(NativeModalMenuAnchor.self, forKey: .anchor),
                attemptDeadlineMS: try values.decode(UInt64.self, forKey: .attempt_deadline_ms))
        case "category_choice":
            guard Set(values.allKeys) == Set([.kind, .context, .opened_by]) else { throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "invalid modal choice scope") }
            self = .categoryChoice(context: try values.decode(NativeModalMenuContext.self, forKey: .context),
                openedBy: try values.decode(NativeMenuOpeningRef.self, forKey: .opened_by))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "unknown modal binding stage")
        }
    }
    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: Keys.self)
        switch self {
        case .button: try values.encode("button", forKey: .kind)
        case .categoryOpener(let anchor, let deadline):
            try values.encode("category_opener", forKey: .kind); try values.encode(anchor, forKey: .anchor)
            try values.encode(deadline, forKey: .attempt_deadline_ms)
        case .categoryChoice(let context, let openedBy):
            try values.encode("category_choice", forKey: .kind); try values.encode(context, forKey: .context)
            try values.encode(openedBy, forKey: .opened_by)
        }
    }

    var valid: Bool {
        switch self {
        case .button: true
        case .categoryOpener(let anchor, let deadline):
            anchor.valid && deadline > anchor.verified_observed_ms
        case .categoryChoice(let context, let opening):
            context.valid && opening.valid
                && opening.attempt_deadline_ms > context.opener.verified_observed_ms
        }
    }

    func allows(_ proof: NativeSourceProof, allowed: NativeModalAllowedScope) -> Bool {
        guard allowed.valid, proof.menu_scope == nil, proof.focus_scope == nil,
              proof.row_popup_scope == nil, proof.modal_scope == self,
              proof.binding == allowed.semanticID else { return false }
        let fp = proof.fingerprint
        switch self {
        case .button:
            return !allowed.isCategory && fp.role == kAXButtonRole
                && fp.label == bindingLabel(allowed.controlLabel)
                && fp.window_id.hasPrefix("window-")
        case .categoryOpener(let anchor, let deadline):
            return allowed.isCategory && valid && deadline > anchor.verified_observed_ms
                && anchor.allowed_scope == allowed && anchor.popup_fingerprint == fp
                && fp.role == kAXPopUpButtonRole && fp.label == bindingLabel(allowed.controlLabel)
        case .categoryChoice(let context, let opening):
            guard allowed.isCategory, context.valid, opening.valid,
                  context.opener.allowed_scope == allowed,
                  let desired = allowed.desiredChoice,
                  let item = context.items.first(where: { $0.label == desired }) else { return false }
            return item.fingerprint == fp && fp.role == kAXMenuItemRole
                && fp.label == bindingLabel(desired)
                && fp.window_id == context.opener.sheet_window_id
        }
    }

    func matches(_ context: NativeDeviceContextModalV1, allowed: NativeModalAllowedScope) -> Bool {
        guard valid, context.valid(for: allowed) else { return false }
        switch (self, context.stage) {
        case (.button, .button(let target)):
            return !allowed.isCategory && target == context.controls[0].fingerprint
        case (.categoryOpener(let anchor, _), .categoryOpener(let target)):
            return allowed.isCategory && anchor.allowed_scope == allowed
                && anchor.parent_window_id == context.parent.window_id
                && anchor.parent_window_frame == context.parent.frame
                && anchor.sheet_window_id == context.sheet.window.window_id
                && anchor.sheet_frame == context.sheet.window.frame
                && anchor.verified_source_sequence == context.verified_source_sequence
                && anchor.verified_observed_ms == context.verified_observed_ms
                && anchor.process.pid == context.app.pid
                && modalDeviceFingerprint(anchor.popup_fingerprint) == target
                && target == context.controls[0].fingerprint
        case (.categoryChoice(let menuContext, _),
              .categoryChoice(let opener, let menu, let menuFrame, let drawing, let items)):
            guard allowed.isCategory, menuContext.opener.allowed_scope == allowed,
                  menuContext.opener.parent_window_id == context.parent.window_id,
                  menuContext.opener.parent_window_frame == context.parent.frame,
                  menuContext.opener.sheet_window_id == context.sheet.window.window_id,
                  menuContext.opener.sheet_frame == context.sheet.window.frame,
                  menuContext.opener.process.pid == context.app.pid,
                  menuContext.verified_source_sequence == context.verified_source_sequence,
                  menuContext.verified_observed_ms == context.verified_observed_ms,
                  modalDeviceFingerprint(menuContext.opener.popup_fingerprint) == opener,
                  opener == context.controls[0].fingerprint,
                  modalDeviceFingerprint(menuContext.menu_fingerprint) == menu,
                  menuContext.menu_frame == menuFrame, menuContext.drawing_window == drawing,
                  menuContext.items.count == items.count else { return false }
            return zip(menuContext.items, items).allSatisfy { source, witness in
                bindingLabel(source.label) == witness.label && source.frame == witness.frame
                    && source.direct_child == witness.direct_child && source.enabled == witness.enabled
                    && source.in_view == witness.in_view
                    && modalDeviceFingerprint(source.fingerprint) == witness.fingerprint
            }
        default: return false
        }
    }

    func sameIdentity(_ other: NativeModalBindingScope) -> Bool {
        self == other
    }

    func matchesStage(_ context: NativeDeviceContextModalV1,
                      allowed: NativeModalAllowedScope) -> Bool {
        matches(context, allowed: allowed)
    }
}

private func modalDeviceFingerprint(_ fingerprint: NativeBindingFingerprint) -> NativeDeviceContextFingerprint? {
    guard fingerprint.scroll_container == nil else { return nil }
    return NativeDeviceContextFingerprint(app: fingerprint.app, app_pid: fingerprint.app_pid,
        window_id: fingerprint.window_id, ancestor_roles: fingerprint.ancestor_roles,
        group: fingerprint.group, role: fingerprint.role, subrole: fingerprint.subrole,
        label: fingerprint.label, sibling_index: fingerprint.sibling_index, frame: fingerprint.frame)
}

private func windowReferenceIsValid(_ value: String) -> Bool {
    guard value.hasPrefix("window-"), let number = UInt32(value.dropFirst("window-".count)), number > 0 else { return false }
    return value == "window-\(number)"
}
