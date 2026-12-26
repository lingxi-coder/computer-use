import Foundation
import AppKit
import ApplicationServices
import CoreGraphics

private extension Array {
    var rowPopupOnly: Element? { count == 1 ? first : nil }
}

/// The request is an immutable LIST-04 profile projection. It contains only
/// public row identity and the fixed editor choices; it never carries fixture
/// state or a Source object reference.
struct RowPopupScopeRequest: Decodable, Sendable, Equatable {
    let application: String
    let profile_id: String
    let target: RowPopupTargetRequest
    let value_column: String
    let editor_semantic: String
    let editor_label: String
    let allowed_choices: [String]
    let desired_choice: String
    let no_unrelated_rows: Bool
    let no_unrelated_controls: Bool

    private enum CodingKeys: String, CodingKey {
        case application, profile_id, target, value_column, editor_semantic, editor_label
        case allowed_choices, desired_choice, no_unrelated_rows, no_unrelated_controls
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: RowPopupDynamicKey.self)
        let keys = Set(container.allKeys.map(\.stringValue))
        let expected: Set<String> = ["application", "profile_id", "target", "value_column",
            "editor_semantic", "editor_label", "allowed_choices", "desired_choice",
            "no_unrelated_rows", "no_unrelated_controls"]
        guard keys == expected else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row_popup_scope does not match its exact public schema"))
        }
        application = try container.decode(String.self, forKey: RowPopupDynamicKey("application"))
        profile_id = try container.decode(String.self, forKey: RowPopupDynamicKey("profile_id"))
        target = try container.decode(RowPopupTargetRequest.self, forKey: RowPopupDynamicKey("target"))
        value_column = try container.decode(String.self, forKey: RowPopupDynamicKey("value_column"))
        editor_semantic = try container.decode(String.self, forKey: RowPopupDynamicKey("editor_semantic"))
        editor_label = try container.decode(String.self, forKey: RowPopupDynamicKey("editor_label"))
        allowed_choices = try container.decode([String].self, forKey: RowPopupDynamicKey("allowed_choices"))
        desired_choice = try container.decode(String.self, forKey: RowPopupDynamicKey("desired_choice"))
        no_unrelated_rows = try container.decode(Bool.self, forKey: RowPopupDynamicKey("no_unrelated_rows"))
        no_unrelated_controls = try container.decode(Bool.self, forKey: RowPopupDynamicKey("no_unrelated_controls"))
    }

    var tableScope: TableScopeSearchRequest {
        TableScopeSearchRequest(scroll_path: target.table_scope.scroll_path,
            column_headers: target.table_scope.column_headers)
    }

    func valid(bundleID: String?, pid: UInt32?, command: String,
               textPolicy: TextReadPolicy?, tableScope: TableScopeSearchRequest?) -> Bool {
        guard command == "watch", bundleID == "com.lingxi.computer-user.mvp-fixture",
              pid.map({ $0 > 0 && $0 <= UInt32(Int32.max) }) == true,
              textPolicy?.valid(bundle: bundleID, pid: pid) == true,
              tableScope.map({ $0 == self.tableScope }) == true,
              application == "Interaction Fixture" || bundleID.map({ application == $0 }) == true,
              no_unrelated_rows, no_unrelated_controls,
              target.valid, validPopupProfile else { return false }
        return true
    }

    private var validPopupProfile: Bool {
        let english = target.table_scope.scroll_path.map(\.label) == ["Preferences content", "Records"]
        let chinese = target.table_scope.scroll_path.map(\.label) == ["偏好设置内容", "记录"]
        guard english || chinese else { return false }
        let headers = english ? ["Record", "Status", "Updated"] : ["记录", "状态", "更新时间"]
        let recordHeader = headers[0]
        let statusLabel = headers[1]
        let wantedProfile = english ? "list04-record-status-en-v1" : "list04-record-status-zh-v1"
        let wantedSemantic = english ? "record-status-en" : "record-status-zh"
        let choices = english ? ["Open", "Reviewed"] : ["未处理", "已审核"]
        let desired = english ? "Reviewed" : "已审核"
        guard profile_id == wantedProfile,
              target.table_scope.column_headers == headers,
              target.conditions.count == 1,
              target.conditions[0].column_name == recordHeader,
              target.conditions[0].value.type == "text",
              fixtureRecordLabel(target.conditions[0].value.value, english: english),
              value_column == statusLabel,
              editor_semantic == wantedSemantic,
              editor_label == statusLabel,
              allowed_choices == choices,
              desired_choice == desired else { return false }
        return true
    }
}

struct RowPopupTargetRequest: Decodable, Sendable, Equatable {
    let table_scope: RowPopupTableScopeRequest
    let conditions: [RowPopupConditionRequest]

    private enum CodingKeys: String, CodingKey { case table_scope, conditions }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: RowPopupDynamicKey.self)
        guard Set(container.allKeys.map(\.stringValue)) == Set(["table_scope", "conditions"]) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row popup target accepts only table_scope and conditions"))
        }
        table_scope = try container.decode(RowPopupTableScopeRequest.self, forKey: RowPopupDynamicKey("table_scope"))
        conditions = try container.decode([RowPopupConditionRequest].self, forKey: RowPopupDynamicKey("conditions"))
    }

    var valid: Bool {
        table_scope.valid && conditions.count == 1 && conditions[0].valid
    }
}

struct RowPopupTableScopeRequest: Decodable, Sendable, Equatable {
    let scroll_path: [TableScopeSearchStep]
    let column_headers: [String]

    private enum CodingKeys: String, CodingKey { case scroll_path, column_headers }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: RowPopupDynamicKey.self)
        guard Set(container.allKeys.map(\.stringValue)) == Set(["scroll_path", "column_headers"]) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row popup table scope is not exact"))
        }
        scroll_path = try container.decode([TableScopeSearchStep].self, forKey: RowPopupDynamicKey("scroll_path"))
        column_headers = try container.decode([String].self, forKey: RowPopupDynamicKey("column_headers"))
    }

    var valid: Bool {
        guard !scroll_path.isEmpty, scroll_path.count == 2,
              scroll_path.allSatisfy(\.valid), column_headers.count == 3,
              column_headers.allSatisfy({ validRowPopupText($0, maxBytes: 256) }) else { return false }
        return Set(column_headers.map { $0.lowercased() }).count == column_headers.count
    }
}

struct RowPopupConditionRequest: Decodable, Sendable, Equatable {
    let column_name: String
    let value: RowPopupExpectedText

    private enum CodingKeys: String, CodingKey { case column_name, value }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: RowPopupDynamicKey.self)
        guard Set(container.allKeys.map(\.stringValue)) == Set(["column_name", "value"]) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row popup condition is not exact"))
        }
        column_name = try container.decode(String.self, forKey: RowPopupDynamicKey("column_name"))
        value = try container.decode(RowPopupExpectedText.self, forKey: RowPopupDynamicKey("value"))
    }

    var valid: Bool { validRowPopupText(column_name, maxBytes: 256) && value.valid }
}

struct RowPopupExpectedText: Decodable, Sendable, Equatable {
    let type: String
    let value: String

    private enum CodingKeys: String, CodingKey { case type, value }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: RowPopupDynamicKey.self)
        guard Set(container.allKeys.map(\.stringValue)) == Set(["type", "value"]) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row popup condition value is not exact"))
        }
        type = try container.decode(String.self, forKey: RowPopupDynamicKey("type"))
        value = try container.decode(String.self, forKey: RowPopupDynamicKey("value"))
    }

    var valid: Bool { type == "text" && validRowPopupText(value, maxBytes: 2_048) }
}

private struct RowPopupDynamicKey: CodingKey, Hashable {
    let stringValue: String
    let intValue: Int? = nil
    init(_ string: String) { stringValue = string }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

private func validRowPopupText(_ value: String, maxBytes: Int) -> Bool {
    !value.isEmpty && value.utf8.count <= maxBytes
        && !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
}

private func fixtureRecordLabel(_ value: String, english: Bool) -> Bool {
    let prefix = english ? "North team record " : "北区团队记录 "
    guard value.hasPrefix(prefix) else { return false }
    let suffix = value.dropFirst(prefix.count)
    return ["01", "02", "03", "04", "05"].contains(String(suffix))
}

/// Public cross-read anchor. No table, row, cell, popup or menu ObjectRef is
/// retained or transported here; Source's CF references stay private.
struct RowPopupAnchor: Encodable, Sendable, Equatable {
    let anchor_id: String
    let source_session_id: String
    let anchor_revision: UInt64
    let process: KernelProcessIdentity
    let origin_window_id: String
    let origin_window_frame: Rect
    let popup_fingerprint: MenuFingerprint
    let popup_frame: Rect
    var verified_source_sequence: UInt64
    var verified_observed_ms: UInt64
    let continuity = MenuAnchorContinuity.observedLifetime

    func validate() throws {
        let bounded: (String, Int) -> Bool = { value, limit in
            !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && value.utf8.count <= limit
                && !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
        }
        let popup = popup_fingerprint
        let forbidden = Set([kAXMenuRole, kAXMenuItemRole, kAXMenuBarRole, kAXSheetRole, "AXDialog"])
        guard bounded(anchor_id, 256), bounded(source_session_id, 256),
              bounded(origin_window_id, 256), process.pid > 0,
              process.pid <= UInt32(Int32.max), process.start_seconds > 0,
              process.start_micros < 1_000_000, anchor_revision > 0,
              verified_source_sequence > 0,
              continuity == .observedLifetime,
              popup.app_pid == process.pid,
              popup.window_id == origin_window_id,
              popup.role == kAXPopUpButtonRole,
              popup.ancestor_roles.first == kAXWindowRole,
              popup.ancestor_roles.filter({ $0 == kAXScrollAreaRole }).count == 1,
              !popup.ancestor_roles.contains(where: forbidden.contains),
              popup.label == "status" || popup.label == "状态",
              popup.scroll_container == "preferences content"
                  || popup.scroll_container == "偏好设置内容",
              origin_window_frame.valid, popup_frame.valid,
              origin_window_frame.width > 0, origin_window_frame.height > 0,
              popup_frame.width > 0, popup_frame.height > 0,
              origin_window_frame.cgRect.contains(popup_frame.cgRect),
              popup.frame == [Int64(popup_frame.x.rounded()), Int64(popup_frame.y.rounded()),
                  Int64(popup_frame.width.rounded()), Int64(popup_frame.height.rounded())] else {
            throw NativeFailure("invalid or unbounded row popup source anchor")
        }
    }

    func sameIdentity(_ other: RowPopupAnchor) -> Bool {
        anchor_id == other.anchor_id
            && source_session_id == other.source_session_id
            && anchor_revision == other.anchor_revision
            && process == other.process
            && origin_window_id == other.origin_window_id
            && origin_window_frame == other.origin_window_frame
            && popup_fingerprint == other.popup_fingerprint
            && popup_frame == other.popup_frame
            && continuity == other.continuity
    }
}

struct RowPopupMenuContext: Encodable, Sendable, Equatable {
    let context_id: String
    let source_session_id: String
    var opener: RowPopupAnchor
    let menu_fingerprint: MenuFingerprint
    let menu_frame: Rect
    let drawing_window: MenuDrawingWindow

    func validate() throws {
        try opener.validate()
        let bounded: (String) -> Bool = { value in
            !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && value.utf8.count <= 256
                && !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
        }
        var expectedAncestors = opener.popup_fingerprint.ancestor_roles
        expectedAncestors.append(kAXPopUpButtonRole)
        guard bounded(context_id), bounded(source_session_id),
              source_session_id == opener.source_session_id,
              menu_fingerprint.app == opener.popup_fingerprint.app,
              menu_fingerprint.app_pid == opener.popup_fingerprint.app_pid,
              menu_fingerprint.window_id == opener.origin_window_id,
              menu_fingerprint.role == kAXMenuRole,
              menu_fingerprint.ancestor_roles == expectedAncestors,
              menu_fingerprint.scroll_container == nil,
              menu_frame.valid, menu_frame.width > 0, menu_frame.height > 0,
              menu_fingerprint.frame == [Int64(menu_frame.x.rounded()), Int64(menu_frame.y.rounded()),
                  Int64(menu_frame.width.rounded()), Int64(menu_frame.height.rounded())],
              drawing_window.window_id > 0,
              drawing_window.owner_pid == opener.process.pid,
              drawing_window.layer == 101,
              drawing_window.frame == menu_frame else {
            throw NativeFailure("row popup menu context differs from its opener or drawing window")
        }
    }

    func sameIdentity(_ other: RowPopupMenuContext) -> Bool {
        context_id == other.context_id
            && source_session_id == other.source_session_id
            && opener.sameIdentity(other.opener)
            && menu_fingerprint == other.menu_fingerprint
            && menu_frame == other.menu_frame
            && drawing_window == other.drawing_window
    }
}

struct RowPopupEditProjection: Encodable, Sendable, Equatable {
    let profile_id: String
    var anchor: RowPopupAnchor?
    var menu_context: RowPopupMenuContext?

    func validate() throws {
        guard !profile_id.isEmpty, profile_id.utf8.count <= 128,
              (anchor != nil) != (menu_context != nil) else {
            throw NativeFailure("row popup projection must contain exactly one registered stage")
        }
        if let anchor { try anchor.validate() }
        if let menu_context { try menu_context.validate() }
    }
}

/// Same-read facts used only on the Source AX worker. The row/cell/popup refs
/// never enter a cross-read anchor or menu context.
struct RowPopupEditorFacts {
    let tableRef: String
    let targetRow: TableViewportRow
    let statusCell: TableViewportCell
    let popup: UiObject
    let popupFingerprint: MenuFingerprint
    let outerScrollRef: String
    let outerScrollLabel: String
}

func deriveRowPopupEditorFacts(scope: RowPopupScopeRequest, structure: Structure,
                               originWindowID: String) -> RowPopupEditorFacts? {
    guard scope.valid(bundleID: structure.app.bundle_id, pid: structure.app.pid,
                      command: "watch", textPolicy: TextReadPolicy(kind: "registered_editor",
                        window_id: originWindowID), tableScope: scope.tableScope),
          structure.active_layer == originWindowID,
          let search = structure.table_scope_search,
          search.requested_scope == scope.tableScope,
          search.process_id == structure.app.pid,
          search.window_id == originWindowID,
          case .complete = search.state, search.candidates.count == 1,
          let candidate = search.candidates.first,
          candidate.scroll_path.count == scope.target.table_scope.scroll_path.count,
          TableScopeSearchValidation.headersMatch(candidate.column_headers,
              requested: scope.target.table_scope.column_headers),
          candidate.scroll_path.count == 2,
          let outerPath = candidate.scroll_path.first,
          outerPath.label == scope.target.table_scope.scroll_path[0].label,
          let viewport = structure.table_viewports.filter({
              $0.table_instance_ref == candidate.table_instance_ref
          }).rowPopupOnly,
          viewport.scroll_container_instance_ref == candidate.scroll_container_instance_ref,
          viewport.visible_rows_complete, viewport.columns_complete,
          viewport.visible_rows.allSatisfy({ $0.cells_complete }),
          viewport.columns.compactMap({ $0.header }) == scope.target.table_scope.column_headers else {
        return nil
    }

    let condition = scope.target.conditions[0]
    let matchingRows: [TableViewportRow] = viewport.visible_rows.filter { row -> Bool in
        return row.cells.contains { cell -> Bool in
            let headerMatches = cell.column_header == condition.column_name
            let valueMatches = cell.value == UiValue.text(condition.value.value)
            let rowIndexMatches = cell.row_ax_index == row.ax_index
            return headerMatches && valueMatches && rowIndexMatches
        }
    }
    guard matchingRows.count == 1, let targetRow = matchingRows.first,
          targetRow.selected == true else { return nil }
    let selectedRows = viewport.visible_rows.filter { $0.selected == true }
    guard selectedRows.count == 1,
          let rowRef = targetRow.instance_ref,
          targetRow.parent_instance_ref == candidate.table_instance_ref else { return nil }
    let statusCells: [TableViewportCell] = targetRow.cells.filter { cell in
        cell.column_header == scope.value_column && cell.row_ax_index == targetRow.ax_index
    }
    guard statusCells.count == 1, let statusCell = statusCells.first,
          statusCell.instance_ref != nil, statusCell.parent_instance_ref == rowRef,
          let statusValue = statusCell.value,
          case .text(let currentStatus) = statusValue,
          scope.allowed_choices.contains(currentStatus) else { return nil }
    let statusColumns: [TableViewportColumn] = viewport.columns.filter { column in
        column.header == scope.value_column && column.ax_index != nil
    }
    guard statusColumns.count == 1, let statusColumn = statusColumns.first,
          statusCell.column_ax_index == statusColumn.ax_index.flatMap(UInt32.init(exactly:)) else { return nil }

    let outerScrolls = structure.objects.filter {
        $0.instance_ref == outerPath.instance_ref && $0.role == "AXScrollArea"
            && $0.window_id == originWindowID
    }
    guard outerScrolls.count == 1 else { return nil }
    let outerScroll = outerScrolls[0]

    func publicLabel(_ object: UiObject) -> String { object.title ?? object.description ?? "" }
    func popupIsInOuterContent(_ object: UiObject) -> Bool {
        var cursor = object.parent
        var visited = Set<String>()
        while let ref = cursor {
            guard visited.insert(ref).inserted, visited.count <= 32,
                  let parent = structure.objects.filter({ $0.instance_ref == ref }).rowPopupOnly else { return false }
            if parent.instance_ref == outerScroll.instance_ref { return true }
            cursor = parent.parent
        }
        return false
    }

    let namedPopups = structure.objects.filter {
        $0.role == "AXPopUpButton" && $0.window_id == originWindowID
            && publicLabel($0) == scope.editor_label
    }
    guard namedPopups.count == 1, let popup = namedPopups.first,
          popup.enabled, popup.in_view, !popup.secure,
          popup.actions.contains("show_menu"),
          popup.value == statusValue,
          popup.frame.valid, popup.frame.width > 0, popup.frame.height > 0,
          popup.frame.cgRect.intersects(outerScroll.frame.cgRect),
          popupIsInOuterContent(popup),
          let parentID = popup.parent else { return nil }
    let sameParent = structure.objects.filter {
        $0.parent == parentID && $0.window_id == originWindowID
    }
    guard sameParent.count == 2, sameParent.filter({
              $0.role == "AXStaticText" && publicLabel($0) == scope.editor_label && !$0.secure
          }).count == 1,
          sameParent.filter({
              $0.instance_ref == popup.instance_ref && $0.role == "AXPopUpButton"
          }).count == 1,
          let fingerprint = menuFingerprint(object: popup, structure: structure,
              scrollContainer: menuNormalizeLabel(outerPath.label)) else { return nil }
    return RowPopupEditorFacts(tableRef: candidate.table_instance_ref,
        targetRow: targetRow, statusCell: statusCell, popup: popup,
        popupFingerprint: fingerprint, outerScrollRef: outerPath.instance_ref,
        outerScrollLabel: outerPath.label)
}

struct RowPopupProjectionResult {
    let projection: RowPopupEditProjection?
    /// This proves only the dedicated LIST-04 menu read. It never upgrades a
    /// generic menu, global tree, or capture-privacy decision.
    let menuProven: Bool
}

private struct RowPopupProtectedNode {
    let retained: MenuRetainedToken
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let frame: Rect
    let windowID: String
}

private final class RowPopupAnchorEntry {
    let anchor: RowPopupAnchor
    let process: ProcessStamp
    let window: WindowInfo
    let path: [RowPopupProtectedNode]
    let popup: MenuRetainedToken
    let statusValue: String
    var menu: MenuRetainedToken?
    var menuContext: RowPopupMenuContext?
    var rotateAfterClose = false

    init(anchor: RowPopupAnchor, process: ProcessStamp, window: WindowInfo,
         path: [RowPopupProtectedNode], popup: MenuRetainedToken, statusValue: String) {
        self.anchor = anchor
        self.process = process
        self.window = window
        self.path = path
        self.popup = popup
        self.statusValue = statusValue
    }
}

/// A per-watch, worker-local popup lifetime registry. Only actual AX CF
/// references are retained here; the Source projection contains the opaque
/// anchor/context and public value facts only.
final class RowPopupAnchorRegistry {
    let sessionID: String
    private var revision: UInt64 = 0
    private var entry: RowPopupAnchorEntry?

    init(sessionID: String) { self.sessionID = sessionID }

    func invalidate() { entry = nil }

    func notified(element: AXUIElement, name: String) {
        guard let entry else { return }
        if name == kAXMenuClosedNotification {
            entry.menu = nil
            entry.menuContext = nil
            entry.rotateAfterClose = true
            return
        }
        if name == kAXFocusedWindowChangedNotification {
            guard let focused = focusedWindowForNotification(element, process: entry.process),
                  entry.path.last?.retained.matches(focused) == true else {
                invalidate(); return
            }
            return
        }
        if [kAXUIElementDestroyedNotification, kAXWindowMovedNotification,
            kAXWindowResizedNotification, kAXWindowCreatedNotification].contains(name) {
            invalidate(); return
        }
        if [kAXValueChangedNotification, kAXTitleChangedNotification].contains(name) {
            if entry.path.contains(where: { $0.retained.matches(element) }) || entry.menu?.matches(element) == true {
                invalidate()
            }
            return
        }
        if [kAXApplicationActivatedNotification, kAXApplicationDeactivatedNotification,
            kAXFocusedUIElementChangedNotification, kAXLayoutChangedNotification,
            kAXSheetCreatedNotification, kAXMenuOpenedNotification].contains(name) {
            return
        }
        invalidate()
    }

    func project(scope: RowPopupScopeRequest, reader: AXReader, structure: Structure,
                 process: ProcessStamp) -> RowPopupProjectionResult {
        guard let origin = menuOriginWindow(request: reader.request, app: reader.app),
              reader.request.row_popup_scope.map({ $0 == scope }) == true,
              scope.valid(bundleID: reader.app.bundle_id, pid: reader.app.pid,
                  command: "watch", textPolicy: reader.request.text_policy,
                  tableScope: reader.request.table_scope),
              reader.frontmost, reader.rootIdentityVerified,
              reader.reasons == [scopedTableRowsOmittedReason],
              !reader.modalFound, !reader.unsupportedModalFound,
              reader.modalSheetCount == 0, reader.auxiliaryDialogVisitCount == 0,
              structure.active_layer.map({ $0 == origin }) == true,
              structure.windows.count == 1,
              let window = structure.windows.rowPopupOnly,
              window.window_id == origin, window.kind == "window", !window.modal,
              window.owner_bundle_id == reader.app.bundle_id,
              reader.actualAXWindowRoots.count == 1,
              let rootRaw = reader.actualAXWindowRoots.first?.element,
              CFGetTypeID(rootRaw) == AXUIElementGetTypeID(),
              let root = Optional(unsafeDowncast(rootRaw, to: AXUIElement.self)),
              let pending = reader.pendingTableScopeSearch,
              pending.windowID == origin, pending.processStamp.map({ $0 == process }) == true,
              ProcessStamp.read(pid: reader.app.pid).map({ $0 == process }) == true,
              let facts = deriveRowPopupEditorFacts(scope: scope, structure: structure,
                  originWindowID: origin),
              let popupElement = element(facts.popup.instance_ref, reader: reader),
              reader.strictBoolean(popupElement, kAXEnabledAttribute) == true,
              reader.actions(popupElement, secure: false).contains("show_menu"),
              let currentPath = protectedPath(popup: facts.popup, root: root,
                  reader: reader, structure: structure),
              !currentPath.isEmpty else {
            invalidate()
            return RowPopupProjectionResult(projection: nil, menuProven: false)
        }

        let menus = structure.objects.filter { $0.role == kAXMenuRole }
        let menuItems = structure.objects.filter { $0.role == kAXMenuItemRole }
        let drawingWindows = nativeMenuDrawingWindows(pid: reader.app.pid)
        guard drawingWindows.count <= 1,
              structure.windows.filter({ $0.window_id != origin }).isEmpty else {
            invalidate()
            return RowPopupProjectionResult(projection: nil, menuProven: false)
        }

        if menus.isEmpty {
            guard menuItems.isEmpty, drawingWindows.isEmpty else {
                invalidate()
                return RowPopupProjectionResult(projection: nil, menuProven: false)
            }
            if entry?.menu != nil || entry?.rotateAfterClose == true { invalidate() }
            if let existing = entry,
               entryMatches(existing, facts: facts, process: process, window: window,
                            root: root, currentPath: currentPath, reader: reader),
               reader.reasons == [scopedTableRowsOmittedReason] {
                return RowPopupProjectionResult(
                    projection: RowPopupEditProjection(profile_id: scope.profile_id,
                        anchor: existing.anchor, menu_context: nil), menuProven: false)
            }
            invalidate()
            guard let created = makeEntry(scope: scope, facts: facts, process: process,
                window: window, root: root, currentPath: currentPath, reader: reader,
                structure: structure) else {
                return RowPopupProjectionResult(projection: nil, menuProven: false)
            }
            entry = created
            return RowPopupProjectionResult(
                projection: RowPopupEditProjection(profile_id: scope.profile_id,
                    anchor: created.anchor, menu_context: nil), menuProven: false)
        }

        guard menus.count == 1, let menuObject = menus.first,
              !menuItems.isEmpty, menuItems.count <= 16,
              drawingWindows.count == 1,
              let existing = entry, !existing.rotateAfterClose,
              entryMatches(existing, facts: facts, process: process, window: window,
                  root: root, currentPath: currentPath, reader: reader),
              let context = auditMenu(menuObject: menuObject, items: menuItems,
                  scope: scope, facts: facts, entry: existing, reader: reader,
                  structure: structure, drawingWindows: drawingWindows) else {
            invalidate()
            return RowPopupProjectionResult(projection: nil, menuProven: false)
        }
        guard reader.reasons == [scopedTableRowsOmittedReason],
              let menuElement = element(menuObject.instance_ref, reader: reader),
              existing.menu.map({ $0.matches(menuElement) }) ?? true else {
            invalidate()
            return RowPopupProjectionResult(projection: nil, menuProven: false)
        }
        if let old = existing.menuContext, !old.sameIdentity(context) {
            invalidate()
            return RowPopupProjectionResult(projection: nil, menuProven: false)
        }
        existing.menu = MenuRetainedToken(menuElement)
        existing.menuContext = context
        return RowPopupProjectionResult(
            projection: RowPopupEditProjection(profile_id: scope.profile_id,
                anchor: nil, menu_context: context), menuProven: true)
    }

    private func makeEntry(scope: RowPopupScopeRequest, facts: RowPopupEditorFacts,
                           process: ProcessStamp, window: WindowInfo, root: AXUIElement,
                           currentPath: [RowPopupProtectedNode], reader: AXReader,
                           structure: Structure) -> RowPopupAnchorEntry? {
        guard reader.budget(), CFGetTypeID(root) == AXUIElementGetTypeID(),
              currentPath.last?.retained.matches(root) == true,
              let popup = element(facts.popup.instance_ref, reader: reader),
              reader.strictBoolean(popup, kAXEnabledAttribute) == true,
              let popupValue = reader.proofString(popup, kAXValueAttribute, required: true),
              let status = facts.statusCell.value,
              case .text(let statusValue) = status,
              scope.allowed_choices.contains(statusValue),
              popupValue == statusValue else { return nil }
        revision &+= 1
        guard revision > 0 else { return nil }
        let anchor = RowPopupAnchor(anchor_id: "row-popup-\(UUID().uuidString.lowercased())",
            source_session_id: sessionID, anchor_revision: revision,
            process: KernelProcessIdentity(pid: reader.app.pid,
                start_seconds: process.seconds, start_micros: process.micros),
            origin_window_id: window.window_id, origin_window_frame: window.frame,
            popup_fingerprint: facts.popupFingerprint, popup_frame: facts.popup.frame,
            verified_source_sequence: 1, verified_observed_ms: 1)
        guard (try? anchor.validate()) != nil else { return nil }
        return RowPopupAnchorEntry(anchor: anchor, process: process, window: window,
            path: currentPath, popup: MenuRetainedToken(popup), statusValue: statusValue)
    }

    private func entryMatches(_ entry: RowPopupAnchorEntry, facts: RowPopupEditorFacts,
                              process: ProcessStamp, window: WindowInfo, root: AXUIElement,
                              currentPath: [RowPopupProtectedNode], reader: AXReader) -> Bool {
        guard !entry.rotateAfterClose, entry.process == process,
              entry.window.window_id == window.window_id,
              entry.window.title == window.title, entry.window.frame == window.frame,
              entry.window.kind == window.kind, entry.window.modal == window.modal,
              entry.window.owner_bundle_id == window.owner_bundle_id,
              entry.path.count == currentPath.count,
              zip(entry.path, currentPath).allSatisfy({ old, current in
                  old.retained.matches(current.retained.element)
                      && old.role == current.role && old.subrole == current.subrole
                      && old.title == current.title && old.description == current.description
                      && old.frame == current.frame && old.windowID == current.windowID
              }),
              entry.path.last?.retained.matches(root) == true,
              let popup = element(facts.popup.instance_ref, reader: reader),
              entry.popup.matches(popup),
              reader.strictBoolean(popup, kAXEnabledAttribute) == true,
              reader.actions(popup, secure: false).contains("show_menu"),
              entry.anchor.popup_fingerprint == facts.popupFingerprint,
              entry.anchor.popup_frame == facts.popup.frame,
              let status = facts.statusCell.value,
              case .text(let statusValue) = status,
              statusValue == entry.statusValue else { return false }
        return true
    }

    private func protectedPath(popup: UiObject, root: AXUIElement, reader: AXReader,
                               structure: Structure) -> [RowPopupProtectedNode]? {
        var path: [RowPopupProtectedNode] = []
        var cursor: UiObject? = popup
        var visited = Set<String>()
        while let object = cursor {
            guard reader.budget(), path.count < 32,
                  visited.insert(object.instance_ref).inserted,
                  object.window_id == popup.window_id, !object.secure,
                  let actual = element(object.instance_ref, reader: reader),
                  directFactsMatch(object, actual: actual, reader: reader) else { return nil }
            path.append(RowPopupProtectedNode(retained: MenuRetainedToken(actual),
                role: object.role, subrole: object.subrole, title: object.title,
                description: object.description, frame: object.frame, windowID: object.window_id))
            guard let parentRef = object.parent else {
                guard object.role == kAXWindowRole,
                      object.subrole == kAXStandardWindowSubrole,
                      CFEqual(actual, root) else { return nil }
                return path
            }
            guard ![kAXMenuRole, kAXMenuBarRole, kAXMenuItemRole, kAXSheetRole,
                    "AXDialog", "AXPopover"].contains(object.role),
                  let parent = structure.objects.filter({ $0.instance_ref == parentRef }).rowPopupOnly,
                  parent.window_id == popup.window_id,
                  let actualParent = element(parentRef, reader: reader),
                  let rawParent = reader.attribute(actual, kAXParentAttribute, required: true),
                  CFGetTypeID(rawParent) == AXUIElementGetTypeID(), CFEqual(rawParent, actualParent),
                  let children = completeChildren(actualParent, reader: reader),
                  children.filter({ CFEqual($0, actual) }).count == 1 else { return nil }
            cursor = parent
        }
        return nil
    }

    private func auditMenu(menuObject: UiObject, items: [UiObject], scope: RowPopupScopeRequest,
                           facts: RowPopupEditorFacts, entry: RowPopupAnchorEntry,
                           reader: AXReader, structure: Structure,
                           drawingWindows: [MenuDrawingWindow]) -> RowPopupMenuContext? {
        guard menuObject.window_id == entry.window.window_id,
              menuObject.parent == facts.popup.instance_ref,
              !menuObject.secure, menuObject.frame.valid,
              let popup = element(facts.popup.instance_ref, reader: reader),
              let menu = element(menuObject.instance_ref, reader: reader),
              entry.popup.matches(popup),
              directFactsMatch(menuObject, actual: menu, reader: reader),
              reader.strictBoolean(popup, kAXEnabledAttribute) == true,
              let rawParent = reader.attribute(menu, kAXParentAttribute, required: true),
              CFGetTypeID(rawParent) == AXUIElementGetTypeID(), CFEqual(rawParent, popup),
              let popupChildren = completeChildren(popup, reader: reader),
              popupChildren.filter({ CFEqual($0, menu) }).count == 1,
              let top = reader.attribute(menu, kAXTopLevelUIElementAttribute, required: true),
              CFGetTypeID(top) == AXUIElementGetTypeID(), entry.path.last?.retained.matches(top) == true,
              menuWindowRelation(menu, root: unsafeDowncast(entry.path.last!.retained.element,
                  to: AXUIElement.self), reader: reader),
              items.allSatisfy({ $0.parent == menuObject.instance_ref
                  && $0.window_id == menuObject.window_id && $0.role == kAXMenuItemRole
                  && !$0.secure && $0.enabled && $0.in_view }),
              structure.objects.filter({ $0.parent == menuObject.instance_ref }).count == items.count else {
            return nil
        }
        var labels = Set<String>()
        for item in items {
            let label = item.title ?? item.description ?? ""
            guard scope.allowed_choices.contains(label), labels.insert(label).inserted,
                  let actual = element(item.instance_ref, reader: reader),
                  directFactsMatch(item, actual: actual, reader: reader),
                  reader.strictBoolean(actual, kAXEnabledAttribute) == true,
                  let parent = reader.attribute(actual, kAXParentAttribute, required: true),
                  CFGetTypeID(parent) == AXUIElementGetTypeID(), CFEqual(parent, menu),
                  let itemTop = reader.attribute(actual, kAXTopLevelUIElementAttribute, required: true),
                  CFGetTypeID(itemTop) == AXUIElementGetTypeID(), entry.path.last?.retained.matches(itemTop) == true,
                  menuWindowRelation(actual, root: unsafeDowncast(entry.path.last!.retained.element,
                      to: AXUIElement.self), reader: reader) else { return nil }
        }
        let application = AXUIElementCreateApplication(pid_t(reader.app.pid))
        let focusedElement = reader.attribute(application, kAXFocusedUIElementAttribute,
            required: true)
        let scopedFocusTargets = [popup, menu] + items.compactMap {
            element($0.instance_ref, reader: reader)
        }
        guard labels == Set(scope.allowed_choices),
              let menuFingerprint = menuFingerprint(object: menuObject, structure: structure),
              let drawing = uniqueMenuDrawingWindow(menuFrame: menuObject.frame,
                  itemFrames: items.map(\.frame), windows: drawingWindows, pid: reader.app.pid),
              nativeMenuDrawingWindows(pid: reader.app.pid) == drawingWindows,
              let focusedElement,
              CFGetTypeID(focusedElement) == AXUIElementGetTypeID(),
              scopedFocusTargets.contains(where: { CFEqual($0, focusedElement) }),
              let focused = reader.attribute(application, kAXFocusedWindowAttribute,
                  required: true), CFGetTypeID(focused) == AXUIElementGetTypeID(),
              entry.path.last?.retained.matches(focused) == true,
              ProcessStamp.read(pid: reader.app.pid).map({ $0 == entry.process }) == true,
              reader.budget() else { return nil }
        let context = RowPopupMenuContext(context_id: entry.menuContext?.context_id
                ?? "row-popup-menu-\(UUID().uuidString.lowercased())",
            source_session_id: sessionID, opener: entry.anchor,
            menu_fingerprint: menuFingerprint, menu_frame: menuObject.frame,
            drawing_window: drawing)
        guard (try? context.validate()) != nil else { return nil }
        return context
    }

    private func completeChildren(_ element: AXUIElement, reader: AXReader) -> [AXUIElement]? {
        let children = reader.children(element, attribute: kAXChildrenAttribute,
            maximum: 512, required: true)
        guard reader.budget() else { return nil }
        return children
    }

    private func directFactsMatch(_ object: UiObject, actual: AXUIElement,
                                  reader: AXReader) -> Bool {
        var pid: pid_t = 0
        guard reader.budget(), reader.beforeQuery(actual),
              AXUIElementGetPid(actual, &pid) == .success,
              pid > 0, UInt32(pid) == reader.app.pid,
              reader.string(actual, kAXRoleAttribute, required: true) == object.role,
              reader.string(actual, kAXSubroleAttribute) == object.subrole,
              reader.frame(actual) == object.frame,
              reader.string(actual, kAXTitleAttribute) == object.title,
              reader.string(actual, kAXDescriptionAttribute) == object.description,
              reader.budget() else { return false }
        return true
    }

    private func menuWindowRelation(_ element: AXUIElement, root: AXUIElement,
                                    reader: AXReader) -> Bool {
        guard reader.budget() else { return false }
        var raw: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &raw)
        if status == .noValue { return true }
        guard status == .success, let raw, CFGetTypeID(raw) == AXUIElementGetTypeID(),
              CFEqual(raw, root), reader.budget() else { return false }
        return true
    }

    private func focusedWindowForNotification(_ element: AXUIElement,
                                               process: ProcessStamp) -> CFTypeRef? {
        var pid: pid_t = 0
        guard let expectedPID = entry?.anchor.process.pid,
              AXUIElementGetPid(element, &pid) == .success,
              pid > 0, UInt32(pid) == expectedPID,
              ProcessStamp.read(pid: UInt32(pid)) == process else { return nil }
        var role: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success,
              let role = role as? String else { return nil }
        if role == kAXWindowRole { return element }
        guard role == kAXApplicationRole else { return nil }
        let application = AXUIElementCreateApplication(pid)
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(application, kAXFocusedWindowAttribute as CFString,
                  &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID(),
              ProcessStamp.read(pid: UInt32(pid)) == process else { return nil }
        return focused
    }

    private func element(_ id: String, reader: AXReader) -> AXUIElement? {
        reader.observedElements.filter({ $0.id == id }).rowPopupOnly?.element
    }
}

func rowPopupWatchReadEligible(_ reading: AXSessionRead, scope: RowPopupScopeRequest,
                               windowID: String) -> Bool {
    let structure = reading.read.structure
    guard let projection = structure.row_popup_edit,
          projection.profile_id == scope.profile_id,
          (projection.anchor != nil) != (projection.menu_context != nil),
          (try? projection.validate()) != nil,
          reading.identity_boundary != nil, reading.observer_root_available,
          !structure.complete, structure.incomplete_reason == scopedTableRowsOmittedReason,
          structure.active_layer == windowID,
          structure.windows.filter({ $0.window_id == windowID }).count == 1,
          let window = structure.windows.filter({ $0.window_id == windowID }).rowPopupOnly,
          window.kind == "window", !window.modal,
          window.owner_bundle_id == structure.app.bundle_id,
          let search = structure.table_scope_search,
          search.requested_scope == scope.tableScope, search.process_id == structure.app.pid,
          search.window_id == windowID, case .complete = search.state,
          search.candidates.count == 1,
          let candidate = search.candidates.first,
          let viewport = structure.table_viewports.filter({
              $0.table_instance_ref == candidate.table_instance_ref
          }).rowPopupOnly,
          viewport.scroll_container_instance_ref == candidate.scroll_container_instance_ref,
          viewport.visible_rows_complete, viewport.columns_complete,
          viewport.visible_rows.allSatisfy({ $0.cells_complete }),
          reading.read.secureFrames.isEmpty,
          !structure.objects.contains(where: { $0.secure }) else { return false }
    let process: KernelProcessIdentity
    if let context = projection.menu_context {
        process = context.opener.process
    } else if let anchor = projection.anchor {
        process = anchor.process
    } else { return false }
    guard process.pid == structure.app.pid,
          process.start_seconds > 0,
          structure.objects.filter({ $0.role == kAXWindowRole && $0.window_id == windowID
              && $0.subrole == kAXStandardWindowSubrole && $0.frame == window.frame }).count == 1 else {
        return false
    }
    return true
}

/// Eligibility for the same resident AX watch after LIST-04 has retired its
/// pixel stream. A valid row-popup menu is the only allowed unresolved-menu
/// case; other reads need the same exact scoped census and no privacy failure.
func rowPopupAXContinuationReadEligible(_ reading: AXSessionRead,
                                        scope: RowPopupScopeRequest,
                                        windowID: String,
                                        windowFrame: Rect,
                                        identityBoundary: SourceIdentityBoundary,
                                        process: ProcessStamp) -> Bool {
    let structure = reading.read.structure
    guard reading.observer_root_available,
          reading.identity_boundary.map({ $0 == identityBoundary }) == true,
          ProcessStamp.read(pid: structure.app.pid).map({ $0 == process }) == true,
          NSRunningApplication(processIdentifier: pid_t(structure.app.pid))
              .flatMap({ $0.bundleIdentifier }).map({ $0 == structure.app.bundle_id }) == true,
          structure.app.bundle_id == "com.lingxi.computer-user.mvp-fixture",
          structure.complete == false,
          structure.incomplete_reason == scopedTableRowsOmittedReason,
          structure.active_layer == windowID,
          structure.windows.count == 1,
          let window = structure.windows.rowPopupOnly,
          window.window_id == windowID, window.frame == windowFrame,
          window.kind == "window", !window.modal,
          window.owner_bundle_id == structure.app.bundle_id,
          structure.objects.filter({ $0.role == kAXWindowRole && $0.window_id == windowID
              && $0.subrole == kAXStandardWindowSubrole && $0.frame == windowFrame }).count == 1,
          let search = structure.table_scope_search,
          search.requested_scope == scope.tableScope,
          search.process_id == structure.app.pid,
          search.window_id == windowID,
          case .complete = search.state,
          search.candidates.count == 1,
          let candidate = search.candidates.first,
          let viewport = structure.table_viewports.filter({
              $0.table_instance_ref == candidate.table_instance_ref
          }).rowPopupOnly,
          viewport.scroll_container_instance_ref == candidate.scroll_container_instance_ref,
          viewport.visible_rows_complete, viewport.columns_complete,
          viewport.visible_rows.allSatisfy({ $0.cells_complete }),
          reading.read.secureFrames.isEmpty,
          !structure.objects.contains(where: { $0.secure }),
          structure.menu_context == nil, structure.menu_anchors.isEmpty,
          deriveRowPopupEditorFacts(scope: scope, structure: structure,
              originWindowID: windowID) != nil else { return false }

    if let projection = structure.row_popup_edit {
        guard rowPopupWatchReadEligible(reading, scope: scope, windowID: windowID) else { return false }
        if projection.menu_context != nil {
            return reading.read.privacyRejection == .modalOrMenuUnresolved
                || reading.read.privacyRejection == nil
        }
        return reading.read.privacyRejection == nil
    }
    return reading.read.privacyRejection == nil
}

func runRowPopupScopeWireTests() throws -> [String] {
    let table: [String: Any] = [
        "scroll_path": [
            ["role": "ax_scroll_area", "label": "Preferences content"],
            ["role": "ax_scroll_area", "label": "Records"],
        ],
        "column_headers": ["Record", "Status", "Updated"],
    ]
    let popupScope: [String: Any] = [
        "application": "Interaction Fixture",
        "profile_id": "list04-record-status-en-v1",
        "target": ["table_scope": table, "conditions": [[
            "column_name": "Record", "value": ["type": "text", "value": "North team record 01"],
        ]]],
        "value_column": "Status", "editor_semantic": "record-status-en", "editor_label": "Status",
        "allowed_choices": ["Open", "Reviewed"], "desired_choice": "Reviewed",
        "no_unrelated_rows": true, "no_unrelated_controls": true,
    ]
    func fields(scope: Any? = nil, tableScope: Any? = nil,
                command: String = "watch") -> [String: Any] {
        ["protocol_version": 1, "command": command,
         "bundle_id": "com.lingxi.computer-user.mvp-fixture", "pid": 42,
         "output_dir": "/tmp/source-assets", "timeout_ms": 1000, "interval_ms": 1000,
         "clock_origin_unix_ms": 10, "session_epoch": 5, "watch_id": "watch-list04",
         "surface": ["id": "main", "epoch": 5],
         "text_policy": ["kind": "registered_editor", "window_id": "window-7"],
         "table_scope": tableScope ?? table, "row_popup_scope": scope ?? popupScope]
    }
    func rejection(_ fields: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: fields) else { return "invalid_test_json" }
        do {
            _ = try SourceMain.decodeRequest(data)
            return nil
        } catch let failure as NativeFailure {
            return failure.description
        } catch {
            return "unexpected_error"
        }
    }
    try requireTest(rejection(fields()) == nil,
        "valid LIST-04 request is admitted only by its exact fixed native watch profile")

    var extra = popupScope
    extra["row_instance_ref"] = "must-not-cross-read"
    try requireTest(rejection(fields(scope: extra)) != nil,
        "LIST-04 Source request rejects Source object identity fields")
    var wrongChoice = popupScope
    wrongChoice["allowed_choices"] = ["Open", "Reviewed", "Deleted"]
    try requireTest(rejection(fields(scope: wrongChoice)) != nil,
        "LIST-04 Source request rejects an expanded editor choice set")
    var wrongTarget = popupScope
    wrongTarget["target"] = ["table_scope": table, "conditions": [[
        "column_name": "Status", "value": ["type": "text", "value": "Open"],
    ]]]
    try requireTest(rejection(fields(scope: wrongTarget)) != nil,
        "LIST-04 Source request cannot target mutable Status as row identity")
    var differentTable = table
    differentTable["column_headers"] = ["Record", "Status"]
    try requireTest(rejection(fields(tableScope: differentTable)) != nil,
        "LIST-04 request rejects disagreement between native and frozen table scopes")
    try requireTest(rejection(fields(command: "observe")) != nil,
        "LIST-04 row popup authority is limited to the registered native watch")

    let windowFrame = Rect(CGRect(x: 0, y: 0, width: 400, height: 300))
    let popupFrame = Rect(CGRect(x: 24, y: 40, width: 120, height: 28))
    let popupFingerprint = MenuFingerprint(app: "com.lingxi.computer-user.mvp-fixture", app_pid: 42,
        window_id: "window-7", ancestor_roles: [kAXWindowRole, kAXScrollAreaRole, "AXGroup"],
        group: nil, role: kAXPopUpButtonRole, subrole: nil, label: "status",
        sibling_index: 1, frame: [24, 40, 120, 28], scroll_container: "preferences content")
    let anchor = RowPopupAnchor(anchor_id: "row-popup-anchor", source_session_id: "watch-list04",
        anchor_revision: 1,
        process: KernelProcessIdentity(pid: 42, start_seconds: 1_700_000_000, start_micros: 123_456),
        origin_window_id: "window-7", origin_window_frame: windowFrame,
        popup_fingerprint: popupFingerprint, popup_frame: popupFrame,
        verified_source_sequence: 8, verified_observed_ms: 20)
    var laterAnchorStamp = anchor
    laterAnchorStamp.verified_source_sequence = 10
    laterAnchorStamp.verified_observed_ms = 24
    try requireTest((try? anchor.validate()) != nil && anchor.sameIdentity(laterAnchorStamp),
        "LIST-04 opener identity survives only its changing same-watch read stamps")
    let wrongPopupFingerprint = MenuFingerprint(app: popupFingerprint.app,
        app_pid: popupFingerprint.app_pid, window_id: popupFingerprint.window_id,
        ancestor_roles: popupFingerprint.ancestor_roles, group: nil, role: "AXButton",
        subrole: nil, label: "status", sibling_index: 1, frame: popupFingerprint.frame,
        scroll_container: "preferences content")
    let wrongPopup = RowPopupAnchor(anchor_id: anchor.anchor_id,
        source_session_id: anchor.source_session_id, anchor_revision: anchor.anchor_revision,
        process: anchor.process, origin_window_id: anchor.origin_window_id,
        origin_window_frame: anchor.origin_window_frame, popup_fingerprint: wrongPopupFingerprint,
        popup_frame: anchor.popup_frame, verified_source_sequence: anchor.verified_source_sequence,
        verified_observed_ms: anchor.verified_observed_ms)
    try requireTest((try? wrongPopup.validate()) == nil,
        "LIST-04 opener rejects a non-popup native editor control")
    let menuFrame = Rect(CGRect(x: 24, y: 68, width: 120, height: 60))
    let menuFingerprint = MenuFingerprint(app: popupFingerprint.app, app_pid: 42,
        window_id: "window-7", ancestor_roles: popupFingerprint.ancestor_roles + [kAXPopUpButtonRole],
        group: nil, role: kAXMenuRole, subrole: nil, label: "status choices",
        sibling_index: 0, frame: [24, 68, 120, 60], scroll_container: nil)
    let context = RowPopupMenuContext(context_id: "row-popup-menu", source_session_id: "watch-list04",
        opener: anchor, menu_fingerprint: menuFingerprint, menu_frame: menuFrame,
        drawing_window: MenuDrawingWindow(window_id: 99, owner_pid: 42, layer: 101, frame: menuFrame))
    let menuProjection = RowPopupEditProjection(profile_id: "list04-record-status-en-v1",
        anchor: nil, menu_context: context)
    let unrelatedMenu = RowPopupMenuContext(context_id: context.context_id,
        source_session_id: context.source_session_id, opener: context.opener,
        menu_fingerprint: MenuFingerprint(app: popupFingerprint.app, app_pid: 42,
        window_id: "window-7", ancestor_roles: popupFingerprint.ancestor_roles,
        group: nil, role: kAXMenuRole, subrole: nil, label: "status choices",
        sibling_index: 0, frame: menuFingerprint.frame, scroll_container: nil),
        menu_frame: context.menu_frame, drawing_window: context.drawing_window)
    try requireTest((try? menuProjection.validate()) != nil && (try? unrelatedMenu.validate()) == nil,
        "LIST-04 menu stage is bound to the exact popup ancestry and drawing window")
    try requireTest((try? RowPopupEditProjection(profile_id: "list04-record-status-en-v1",
        anchor: anchor, menu_context: context).validate()) == nil,
        "LIST-04 Source projection rejects two simultaneous popup stages")
    return ["row_popup_request_exact_profile", "row_popup_request_no_source_identity",
            "row_popup_request_finite_choices", "row_popup_request_invariant_row_identity",
            "row_popup_request_scope_agreement", "row_popup_request_watch_only",
            "row_popup_anchor_stamp_identity", "row_popup_anchor_exact_editor",
            "row_popup_menu_exact_ancestry", "row_popup_projection_one_stage"]
}

