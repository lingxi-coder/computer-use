import AppKit
import ApplicationServices
import Foundation

/// Frozen public authorization for the one LIST-04 Status choice. The target
/// row carries only its public Record selector; the edited Status is not part
/// of row identity and may change only to the exact requested choice.
struct NativeRowPopupEditScope: Codable, Sendable, Equatable {
    let application: String
    let profile_id: String
    let target: NativeDeviceContextRowTargetSpec
    let value_column: String
    let editor_semantic: String
    let editor_label: String
    let allowed_choices: [String]
    let desired_choice: String
    let no_unrelated_rows: Bool
    let no_unrelated_controls: Bool

    private enum CodingKeys: String, CodingKey {
        case application, profile_id, target, value_column, editor_semantic
        case editor_label, allowed_choices, desired_choice
        case no_unrelated_rows, no_unrelated_controls
    }

    var valid: Bool {
        guard nativeID(application), application.utf8.count <= 256,
              application == "Interaction Fixture",
              nativeID(profile_id),
              target.valid,
              no_unrelated_rows, no_unrelated_controls,
              allowed_choices.count > 0, allowed_choices.count <= 8,
              allowed_choices.allSatisfy(Self.validChoice),
              Set(allowed_choices).count == allowed_choices.count,
              allowed_choices.contains(desired_choice), Self.validChoice(desired_choice),
              editor_semantic == "record-status-en" || editor_semantic == "record-status-zh" else {
            return false
        }

        let english = profile_id == "list04-record-status-en-v1"
        let chinese = profile_id == "list04-record-status-zh-v1"
        guard english || chinese else { return false }
        let listLabel = english ? "Records" : "记录"
        let headers = english ? ["Record", "Status", "Updated"] : ["记录", "状态", "更新时间"]
        let recordHeader = english ? "Record" : "记录"
        let statusHeader = english ? "Status" : "状态"
        let recordPrefix = english ? "North team record " : "北区团队记录 "
        let desired = english ? "Reviewed" : "已审核"
        let choices = english ? ["Open", "Reviewed"] : ["未处理", "已审核"]
        guard target.table_scope.scroll_path.count == 2,
              target.table_scope.scroll_path[0].role == "ax_scroll_area",
              target.table_scope.scroll_path[0].label == (english ? "Preferences content" : "偏好设置内容"),
              target.table_scope.scroll_path[1].role == "ax_scroll_area",
              target.table_scope.scroll_path[1].label == listLabel,
              target.table_scope.column_headers == headers,
              target.conditions.count == 1,
              target.conditions[0].column_name == recordHeader,
              case .text(let record) = target.conditions[0].value,
              record.hasPrefix(recordPrefix),
              ["01", "02", "03", "04", "05"].contains(String(record.dropFirst(recordPrefix.count))),
              value_column == statusHeader,
              editor_label == statusHeader,
              editor_semantic == (english ? "record-status-en" : "record-status-zh"),
              allowed_choices == choices,
              desired_choice == desired else { return false }
        return true
    }

    func matches(_ other: NativeRowPopupEditScope) -> Bool { self == other }

    private static func validChoice(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && text.utf8.count <= 256
            && !text.unicodeScalars.contains { $0.properties.generalCategory == .control }
    }
}

struct NativeRowPopupAnchor: Codable, Sendable, Equatable {
    let anchor_id: String
    let source_session_id: String
    let anchor_revision: UInt64
    let process: NativeMenuProcessIdentity
    let origin_window_id: String
    let origin_window_frame: HitRect
    let popup_fingerprint: NativeBindingFingerprint
    let popup_frame: HitRect
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64
    let continuity: String

    static let keys: Set<String> = ["anchor_id", "source_session_id", "anchor_revision",
        "process", "origin_window_id", "origin_window_frame", "popup_fingerprint",
        "popup_frame", "verified_source_sequence", "verified_observed_ms", "continuity"]

    var valid: Bool {
        let fingerprint = popup_fingerprint
        return nativeID(anchor_id) && nativeID(source_session_id) && anchor_revision > 0
            && process.valid && nativeID(origin_window_id) && origin_window_id.hasPrefix("window-")
            && UInt32(origin_window_id.dropFirst("window-".count)).map({ $0 > 0 }) == true
            && origin_window_frame.valid && popup_frame.valid
            && origin_window_frame.contains(popup_frame)
            && verified_source_sequence > 0 && continuity == "observed_lifetime"
            && fingerprint.validForRowPopup && fingerprint.role == kAXPopUpButtonRole
            && fingerprint.app_pid == process.pid && fingerprint.window_id == origin_window_id
            && fingerprint.frame == popup_frame.rounded
            && fingerprint.ancestor_roles.first == kAXWindowRole
            && !fingerprint.ancestor_roles.contains(where: {
                [kAXMenuRole, kAXMenuItemRole, kAXMenuBarRole, kAXSheetRole,
                 "AXDialog", "AXPopover", kAXApplicationRole].contains($0)
            })
    }

    func sameIdentity(_ other: Self) -> Bool {
        anchor_id == other.anchor_id && source_session_id == other.source_session_id
            && anchor_revision == other.anchor_revision && process == other.process
            && origin_window_id == other.origin_window_id
            && origin_window_frame == other.origin_window_frame
            && popup_fingerprint == other.popup_fingerprint && popup_frame == other.popup_frame
            && continuity == other.continuity
    }
}

struct NativeRowPopupMenuContext: Codable, Sendable, Equatable {
    let context_id: String
    let source_session_id: String
    let opener: NativeRowPopupAnchor
    let menu_fingerprint: NativeBindingFingerprint
    let menu_frame: HitRect
    let drawing_window: NativeMenuDrawingWindow

    static let keys: Set<String> = ["context_id", "source_session_id", "opener",
        "menu_fingerprint", "menu_frame", "drawing_window"]

    var valid: Bool {
        let menu = menu_fingerprint
        return nativeID(context_id) && nativeID(source_session_id) && opener.valid
            && source_session_id == opener.source_session_id
            && menu.valid && menu.role == kAXMenuRole
            && menu.app == opener.popup_fingerprint.app
            && menu.app_pid == opener.process.pid
            && menu.window_id == opener.origin_window_id
            && menu.ancestor_roles == opener.popup_fingerprint.ancestor_roles
                + [opener.popup_fingerprint.role]
            && menu_frame.valid && menu.frame == menu_frame.rounded
            && opener.origin_window_frame.contains(menu_frame)
            && drawing_window.valid && drawing_window.owner_pid == opener.process.pid
            && drawing_window.frame == menu_frame
            && opener.origin_window_id != "window-\(drawing_window.window_id)"
    }

    func sameIdentity(_ other: Self) -> Bool {
        context_id == other.context_id && source_session_id == other.source_session_id
            && opener.sameIdentity(other.opener) && menu_fingerprint == other.menu_fingerprint
            && menu_frame == other.menu_frame && drawing_window == other.drawing_window
    }
}

enum NativeRowPopupBindingScope: Codable, Sendable, Equatable {
    case opener(NativeRowPopupAnchor, UInt64)
    case item(NativeRowPopupMenuContext, NativeMenuOpeningRef)

    private enum CodingKeys: String, CodingKey { case kind, anchor, attempt_deadline_ms, context, opened_by }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "opener":
            self = .opener(try values.decode(NativeRowPopupAnchor.self, forKey: .anchor),
                try values.decode(UInt64.self, forKey: .attempt_deadline_ms))
        case "item":
            self = .item(try values.decode(NativeRowPopupMenuContext.self, forKey: .context),
                try values.decode(NativeMenuOpeningRef.self, forKey: .opened_by))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: values,
                debugDescription: "unsupported row-popup scope")
        }
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .opener(let anchor, let deadline):
            try values.encode("opener", forKey: .kind)
            try values.encode(anchor, forKey: .anchor)
            try values.encode(deadline, forKey: .attempt_deadline_ms)
        case .item(let context, let opening):
            try values.encode("item", forKey: .kind)
            try values.encode(context, forKey: .context)
            try values.encode(opening, forKey: .opened_by)
        }
    }

    var anchor: NativeRowPopupAnchor {
        switch self {
        case .opener(let anchor, _): anchor
        case .item(let context, _): context.opener
        }
    }

    var attemptDeadline: UInt64 {
        switch self {
        case .opener(_, let deadline): deadline
        case .item(_, let opening): opening.attempt_deadline_ms
        }
    }

    func sameIdentity(_ other: Self) -> Bool {
        switch (self, other) {
        case (.opener(let left, let deadline), .opener(let right, let otherDeadline)):
            left.sameIdentity(right) && deadline == otherDeadline
        case (.item(let left, let opening), .item(let right, let otherOpening)):
            left.sameIdentity(right) && opening == otherOpening
        default:
            false
        }
    }

    func allows(_ proof: NativeSourceProof, editScope: NativeRowPopupEditScope) -> Bool {
        switch self {
        case .opener(let anchor, let deadline):
            return anchor.valid && deadline > anchor.verified_observed_ms
                && editScope.valid && proof.fingerprint == anchor.popup_fingerprint
                && proof.display_frame == anchor.popup_frame
        case .item(let context, let opening):
            let fingerprint = proof.fingerprint
            return context.valid && opening.valid
                && editScope.valid
                && opening.attempt_deadline_ms > context.opener.verified_observed_ms
                && fingerprint.role == kAXMenuItemRole
                && fingerprint.label == bindingLabel(editScope.desired_choice)
                && fingerprint.app == context.menu_fingerprint.app
                && fingerprint.app_pid == context.menu_fingerprint.app_pid
                && fingerprint.window_id == context.menu_fingerprint.window_id
                && fingerprint.ancestor_roles == context.menu_fingerprint.ancestor_roles + [kAXMenuRole]
                && context.menu_frame.contains(proof.display_frame)
        }
    }
}

enum NativeDeviceContextRowPopupStage: Codable, Sendable, Equatable {
    case opener
    case choice(menuFingerprint: NativeDeviceContextFingerprint,
                menuFrame: HitRect,
                drawingWindow: NativeMenuDrawingWindow,
                items: [NativeDeviceContextRowPopupMenuItem])

    private enum CodingKeys: String, CodingKey { case kind, menu_fingerprint, menu_frame, drawing_window, items }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "opener":
            guard Set(values.allKeys) == Set([.kind]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values,
                    debugDescription: "opener stage has unexpected fields")
            }
            self = .opener
        case "choice":
            self = .choice(menuFingerprint: try values.decode(NativeDeviceContextFingerprint.self, forKey: .menu_fingerprint),
                menuFrame: try values.decode(HitRect.self, forKey: .menu_frame),
                drawingWindow: try values.decode(NativeMenuDrawingWindow.self, forKey: .drawing_window),
                items: try values.decode([NativeDeviceContextRowPopupMenuItem].self, forKey: .items))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: values,
                debugDescription: "unsupported row popup stage")
        }
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .opener:
            try values.encode("opener", forKey: .kind)
        case .choice(let fingerprint, let frame, let drawingWindow, let items):
            try values.encode("choice", forKey: .kind)
            try values.encode(fingerprint, forKey: .menu_fingerprint)
            try values.encode(frame, forKey: .menu_frame)
            try values.encode(drawingWindow, forKey: .drawing_window)
            try values.encode(items, forKey: .items)
        }
    }
}

struct NativeDeviceContextRowPopupRow: Codable, Sendable, Equatable {
    let ax_index: UInt32
    let frame: HitRect
    let selected: Bool
    let selector_values: [NativeRowSelectorValue]
}

struct NativeDeviceContextRowPopupMenuItem: Codable, Sendable, Equatable {
    let fingerprint: NativeDeviceContextFingerprint
    let frame: HitRect
    let label: String
    let direct_child: Bool
    let enabled: Bool
    let in_view: Bool
}

struct NativeDeviceContextRowPopupCell: Codable, Sendable, Equatable {
    let row_ax_index: UInt32
    let column_ax_index: UInt8
    let header: String
    let frame: HitRect
    let value: NativeRowSelectorValue
}

struct NativeDeviceContextRowPopupControl: Codable, Sendable, Equatable {
    let fingerprint: NativeDeviceContextFingerprint
    let frame: HitRect
    let enabled: Bool
    let in_view: Bool
    let show_menu_action_available: Bool
    let nearest_scroll_container: String
    let current_value: NativeRowSelectorValue
}

struct NativeDeviceContextRowPopupEditV1: Codable, Sendable, Equatable {
    let stage: NativeDeviceContextRowPopupStage
    let app: NativeDeviceContextApp
    let window: NativeDeviceContextWindow
    let table: NativeDeviceContextObject
    let scroll_path: [NativeDeviceContextObject]
    let viewport_frame: HitRect
    let table_scope: NativeDeviceContextRowTableScope
    let ordered_columns: [NativeDeviceContextRowColumn]
    let selector_columns: [NativeDeviceContextRowSelectorColumn]
    let visible_rows: [NativeDeviceContextRowPopupRow]
    let status_cell: NativeDeviceContextRowPopupCell
    let popup: NativeDeviceContextRowPopupControl

    private enum CodingKeys: String, CodingKey {
        case stage, app, window, table, scroll_path, viewport_frame, table_scope
        case ordered_columns, selector_columns, visible_rows, status_cell, popup
    }

    var valid: Bool {
        guard let encoded = try? JSONEncoder().encode(self), encoded.count <= 5_120,
              app.bundle_id == "com.lingxi.computer-user.mvp-fixture",
              app.pid > 0, app.pid <= UInt32(Int32.max),
              window.window_id.hasPrefix("window-"),
              UInt32(window.window_id.dropFirst("window-".count)).map({ $0 > 0 }) == true,
              window.kind == .window, !window.modal,
              window.owner_bundle_id == app.bundle_id, window.frame.valid,
              table.role == kAXTableRole, table.frame.valid,
              !scroll_path.isEmpty, scroll_path.count <= 8,
              scroll_path.allSatisfy({ $0.role == kAXScrollAreaRole && $0.frame.valid }),
              viewport_frame.valid,
              !ordered_columns.isEmpty, ordered_columns.count <= 64,
              !selector_columns.isEmpty, selector_columns.count <= 32,
              !visible_rows.isEmpty, visible_rows.count <= 32,
              status_cell.frame.valid,
              popup.fingerprint.valid, popup.frame.valid,
              !popup.nearest_scroll_container.isEmpty,
              popup.nearest_scroll_container.utf8.count <= 256,
              bindingLabel(popup.nearest_scroll_container) == popup.nearest_scroll_container else { return false }
        return true
    }

    func valid(for scope: NativeRowPopupEditScope) -> Bool {
        func contains(_ outer: HitRect, _ inner: HitRect) -> Bool {
            outer.valid && inner.valid && inner.x >= outer.x && inner.y >= outer.y
                && inner.x + inner.width <= outer.x + outer.width
                && inner.y + inner.height <= outer.y + outer.height
        }
        guard valid, scope.valid, app.bundle_id == "com.lingxi.computer-user.mvp-fixture",
              app.pid > 0, app.pid <= UInt32(Int32.max),
              window.window_id.hasPrefix("window-"),
              UInt32(window.window_id.dropFirst("window-".count)).map({ $0 > 0 }) == true,
              window.kind == .window, !window.modal,
              window.owner_bundle_id == app.bundle_id,
              window.frame.valid, table.role == kAXTableRole, table.frame.valid,
              table_scope == scope.target.table_scope,
              !scroll_path.isEmpty, scroll_path.count == 2,
              scroll_path.allSatisfy({ $0.role == kAXScrollAreaRole && $0.frame.valid }),
              ordered_columns.count == scope.target.table_scope.column_headers.count,
              selector_columns.count == 1,
              visible_rows.count > 0, visible_rows.count <= 32,
              viewport_frame.valid, contains(window.frame, viewport_frame),
              contains(scroll_path[0].frame, viewport_frame),
              contains(scroll_path[1].frame, viewport_frame),
              scroll_path[0].label == (scope.editor_semantic == "record-status-en" ? "Preferences content" : "偏好设置内容"),
              scroll_path[1].label == scope.target.table_scope.scroll_path[1].label,
              table.frame.rect.intersects(viewport_frame.rect),
              bindingLabel(scope.editor_label) == popup.fingerprint.label,
              popup.fingerprint.valid, popup.fingerprint.role == kAXPopUpButtonRole,
              popup.fingerprint.app == app.bundle_id,
              popup.fingerprint.app_pid == app.pid,
              popup.fingerprint.window_id == window.window_id,
              popup.fingerprint.frame == popup.frame.rounded,
              popup.nearest_scroll_container == bindingLabel(scope.target.table_scope.scroll_path[0].label),
              popup.frame.valid, contains(window.frame, popup.frame),
              contains(scroll_path[0].frame, popup.frame),
              popup.enabled, popup.in_view, popup.show_menu_action_available,
              case .text(let cellValue) = status_cell.value,
              case .text(let popupValue) = popup.current_value,
              cellValue == popupValue, scope.allowed_choices.contains(cellValue),
              status_cell.header == scope.value_column,
              status_cell.frame.valid,
              selector_columns[0].header == scope.target.conditions[0].column_name,
              selector_columns[0].expected_value == scope.target.conditions[0].value,
              let statusColumn = ordered_columns.first(where: { $0.header == scope.value_column }),
              statusColumn.ax_index == status_cell.column_ax_index,
              ordered_columns.map(\.header) == scope.target.table_scope.column_headers,
              ordered_columns.allSatisfy({ $0.frame.valid }) else { return false }

        var indices = Set<UInt32>()
        var selectorMatches: [UInt32] = []
        var selectedRows: [NativeDeviceContextRowPopupRow] = []
        for row in visible_rows {
            guard indices.insert(row.ax_index).inserted, row.frame.valid,
                  contains(table.frame, row.frame), row.frame.rect.intersects(viewport_frame.rect),
                  row.selector_values.count == selector_columns.count,
                  row.selector_values.allSatisfy(\.valid) else { return false }
            if row.selector_values == selector_columns.map(\.expected_value) { selectorMatches.append(row.ax_index) }
            if row.selected { selectedRows.append(row) }
        }
        guard selectorMatches.count == 1, selectedRows.count == 1,
              selectedRows[0].ax_index == selectorMatches[0],
              status_cell.row_ax_index == selectorMatches[0],
              let target = visible_rows.first(where: { $0.ax_index == selectorMatches[0] }),
              target.frame.rect.intersects(viewport_frame.rect),
              target.frame.rect.intersects(table.frame.rect),
              status_cell.frame.rect.intersects(target.frame.rect),
              status_cell.frame.rect.intersects(viewport_frame.rect),
              cellValue != scope.desired_choice else { return false }

        switch stage {
        case .opener:
            return true
        case .choice(let menuFingerprint, let menuFrame, let drawingWindow, let items):
            let expectedAncestors = popup.fingerprint.ancestor_roles + [kAXPopUpButtonRole]
            guard menuFingerprint.valid && menuFingerprint.role == kAXMenuRole
                && menuFingerprint.app == app.bundle_id && menuFingerprint.app_pid == app.pid
                && menuFingerprint.window_id == window.window_id
                && menuFingerprint.ancestor_roles == expectedAncestors
                && menuFingerprint.frame == menuFrame.rounded
                && menuFrame.valid && contains(window.frame, menuFrame)
                && drawingWindow.valid && drawingWindow.owner_pid == app.pid
                && drawingWindow.frame == menuFrame
                && window.window_id != "window-\(drawingWindow.window_id)"
                && !items.isEmpty && items.count <= 8 else { return false }
            var labels = Set<String>()
            for item in items {
                guard item.fingerprint.valid, item.fingerprint.role == kAXMenuItemRole,
                      item.fingerprint.app == app.bundle_id, item.fingerprint.app_pid == app.pid,
                      item.fingerprint.window_id == window.window_id,
                      item.fingerprint.ancestor_roles == menuFingerprint.ancestor_roles + [kAXMenuRole],
                      item.frame.valid, item.fingerprint.frame == item.frame.rounded,
                      item.frame.rect.intersects(menuFrame.rect),
                      bindingLabel(item.label) == item.fingerprint.label,
                      scope.allowed_choices.contains(item.label),
                      labels.insert(item.label).inserted, item.direct_child else { return false }
            }
            return labels == Set(scope.allowed_choices)
                && items.filter({ $0.label == scope.desired_choice && $0.enabled && $0.in_view }).count == 1
        }
    }
}

extension NativeDeviceContextFingerprint {
    func matchesRowPopupFingerprint(_ expected: NativeBindingFingerprint,
                                    nearestScrollContainer: String?) -> Bool {
        valid && app == expected.app && app_pid == expected.app_pid
            && window_id == expected.window_id && ancestor_roles == expected.ancestor_roles
            && group == expected.group && role == expected.role && subrole == expected.subrole
            && label == expected.label && sibling_index == expected.sibling_index
            && frame == expected.frame && expected.scroll_container == nearestScrollContainer
    }
}

extension NativeRowPopupBindingScope {
    func matchesStage(_ witness: NativeDeviceContextRowPopupEditV1) -> Bool {
        switch (self, witness.stage) {
        case (.opener(let anchor, _), .opener):
            return anchor.valid && witness.popup.fingerprint.matchesRowPopupFingerprint(anchor.popup_fingerprint,
                nearestScrollContainer: witness.popup.nearest_scroll_container)
                && witness.window.window_id == anchor.origin_window_id
                && witness.window.frame == anchor.origin_window_frame
                && witness.popup.frame == anchor.popup_frame
        case (.item(let context, _), .choice(let menuFingerprint, let menuFrame, let drawingWindow, _)):
            return context.valid && context.opener.valid
                && witness.popup.fingerprint.matchesRowPopupFingerprint(context.opener.popup_fingerprint,
                    nearestScrollContainer: witness.popup.nearest_scroll_container)
                && menuFingerprint.matchesRowPopupFingerprint(context.menu_fingerprint, nearestScrollContainer: nil)
                && menuFrame == context.menu_frame && drawingWindow == context.drawing_window
                && witness.window.window_id == context.opener.origin_window_id
                && witness.window.frame == context.opener.origin_window_frame
        default:
            return false
        }
    }

    func matches(_ witness: NativeDeviceContextRowPopupEditV1,
                 binding: NativeBindingFingerprint,
                 displayFrame: HitRect) -> Bool {
        guard witness.valid else { return false }
        switch (self, witness.stage) {
        case (.opener(let anchor, _), .opener):
            return anchor.valid && witness.popup.fingerprint.matchesRowPopupFingerprint(anchor.popup_fingerprint,
                nearestScrollContainer: witness.popup.nearest_scroll_container)
                && binding == anchor.popup_fingerprint && displayFrame == anchor.popup_frame
                && witness.window.window_id == anchor.origin_window_id
                && witness.window.frame == anchor.origin_window_frame
        case (.item(let context, _), .choice(let menuFingerprint, let menuFrame, let drawingWindow, let items)):
            let proofItems = items.filter { item in
                item.direct_child && item.enabled && item.in_view
                    && item.frame == displayFrame
                    && bindingLabel(item.label) == binding.label
                    && item.fingerprint.matchesRowPopupFingerprint(binding, nearestScrollContainer: nil)
            }
            return context.valid && context.opener.valid
                && witness.popup.fingerprint.matchesRowPopupFingerprint(context.opener.popup_fingerprint,
                    nearestScrollContainer: witness.popup.nearest_scroll_container)
                && menuFingerprint.matchesRowPopupFingerprint(context.menu_fingerprint, nearestScrollContainer: nil)
                && menuFrame == context.menu_frame && drawingWindow == context.drawing_window
                && proofItems.count == 1
                && binding.role == kAXMenuItemRole
                && binding.app == context.menu_fingerprint.app
                && binding.app_pid == context.menu_fingerprint.app_pid
                && binding.window_id == context.menu_fingerprint.window_id
                && binding.ancestor_roles == context.menu_fingerprint.ancestor_roles + [kAXMenuRole]
                && menuFrame.contains(x: displayFrame.x + displayFrame.width / 2,
                    y: displayFrame.y + displayFrame.height / 2)
        default:
            return false
        }
    }
}

struct NativeRowPopupOpeningAudit: Sendable {
    let opening: NativeProbe
    let returned_ms: UInt64
    var selected = false
}

func strictRowPopupScopeFields(_ raw: Any) -> Bool {
    guard let scope = raw as? [String: Any], let kind = scope["kind"] as? String else { return false }
    func exactFrame(_ value: Any?) -> Bool {
        (value as? [String: Any]).map { Set($0.keys) == ["x", "y", "width", "height"] } ?? false
    }
    func exactFingerprint(_ value: Any?) -> Bool {
        (value as? [String: Any]).map { Set($0.keys) == NativeBindingFingerprint.keys } ?? false
    }
    func anchor(_ value: Any?) -> Bool {
        guard let fields = value as? [String: Any], Set(fields.keys) == NativeRowPopupAnchor.keys,
              let process = fields["process"] as? [String: Any],
              Set(process.keys) == ["pid", "start_seconds", "start_micros"] else { return false }
        return exactFrame(fields["origin_window_frame"]) && exactFrame(fields["popup_frame"])
            && exactFingerprint(fields["popup_fingerprint"])
    }
    if kind == "opener" {
        return Set(scope.keys) == ["kind", "anchor", "attempt_deadline_ms"]
            && anchor(scope["anchor"])
    }
    guard kind == "item", Set(scope.keys) == ["kind", "context", "opened_by"],
          let context = scope["context"] as? [String: Any],
          Set(context.keys) == NativeRowPopupMenuContext.keys,
          let drawing = context["drawing_window"] as? [String: Any],
          Set(drawing.keys) == ["window_id", "owner_pid", "layer", "frame"],
          let opening = scope["opened_by"] as? [String: Any],
          Set(opening.keys) == ["attempt_id", "intent_id", "attempt_deadline_ms"] else { return false }
    return anchor(context["opener"]) && exactFingerprint(context["menu_fingerprint"])
        && exactFrame(context["menu_frame"]) && exactFrame(drawing["frame"])
}

func strictNativeRowPopupEditScopeFields(_ raw: Any?) -> Bool {
    guard let fields = raw as? [String: Any],
          Set(fields.keys) == ["kind", "application", "profile_id", "target", "value_column",
              "editor_semantic", "editor_label", "allowed_choices", "desired_choice",
              "no_unrelated_rows", "no_unrelated_controls"],
          fields["kind"] as? String == "row_popup_edit",
          fields["application"] is String, fields["profile_id"] is String,
          strictNativeRowTargetSpecFields(fields["target"]),
          fields["value_column"] is String, fields["editor_semantic"] is String,
          fields["editor_label"] is String,
          let choices = fields["allowed_choices"] as? [Any], !choices.isEmpty,
          choices.count <= 8, choices.allSatisfy({ $0 is String }),
          fields["desired_choice"] is String,
          let noRows = fields["no_unrelated_rows"] as? NSNumber,
          CFGetTypeID(noRows) == CFBooleanGetTypeID(), noRows.boolValue,
          let noControls = fields["no_unrelated_controls"] as? NSNumber,
          CFGetTypeID(noControls) == CFBooleanGetTypeID(), noControls.boolValue else { return false }
    return true
}
