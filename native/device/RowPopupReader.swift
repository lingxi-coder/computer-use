import AppKit
import ApplicationServices
import CoreFoundation

private enum NativeRowPopupReadError: Error { case unavailable }

/// One bounded independent Device read for LIST-04. AX proxies stay in this
/// worker-local snapshot and are never serialized or retained in GuardState.
struct NativeRowPopupSnapshot {
    let context: NativeDeviceContextRowPopupEditV1
    let processStamp: DeviceProcessStamp
    let window: AXUIElement
    let table: AXUIElement
    let scrollPath: [AXUIElement]
    let columns: [AXUIElement]
    let rows: [AXUIElement]
    let targetRow: AXUIElement
    let statusCell: AXUIElement
    let popup: AXUIElement
    let menu: AXUIElement?
    let menuItem: AXUIElement?

    func sameWorkerGraph(as other: NativeRowPopupSnapshot) -> Bool {
        func same(_ left: [AXUIElement], _ right: [AXUIElement]) -> Bool {
            left.count == right.count && zip(left, right).allSatisfy { CFEqual($0.0, $0.1) }
        }
        return context == other.context && processStamp == other.processStamp
            && CFEqual(window, other.window) && CFEqual(table, other.table)
            && same(scrollPath, other.scrollPath) && same(columns, other.columns)
            && same(rows, other.rows) && CFEqual(targetRow, other.targetRow)
            && CFEqual(statusCell, other.statusCell) && CFEqual(popup, other.popup)
            && ((menu == nil && other.menu == nil)
                || (menu != nil && other.menu != nil && CFEqual(menu!, other.menu!)))
            && ((menuItem == nil && other.menuItem == nil)
                || (menuItem != nil && other.menuItem != nil && CFEqual(menuItem!, other.menuItem!)))
    }
}

final class NativeRowPopupReader {
    private let request: NativeProbe
    private let deadline: UInt64
    private let context: NativeDeviceContextRowPopupEditV1
    private let editScope: NativeRowPopupEditScope
    private let pid: Int32
    private let bundle: String
    private let windowID: UInt32

    init?(request: NativeProbe, deadline: UInt64) {
        guard request.validRowPopupContextRequest,
              let context = request.context_witness.rowPopupEdit,
              case .rowPopupEdit(let editScope) = request.current_proof.continuity.scope,
              let pid = Int32(exactly: request.original_proof.fingerprint.app_pid),
              let windowID = UInt32(request.original_proof.fingerprint.window_id.dropFirst("window-".count)),
              pid > 0, windowID > 0 else { return nil }
        self.request = request
        // `request.command_end_ms` is Source/authority-clock time, while this
        // reader compares against DispatchTime uptime. The admitted ticket has
        // already converted the deadline into the local uptime domain.
        self.deadline = deadline
        self.context = context
        self.editScope = editScope
        self.pid = pid
        self.bundle = request.original_proof.fingerprint.app
        self.windowID = windowID
    }

    func read() -> NativeRowPopupSnapshot? {
        guard monotonicMS() < deadline, context.valid(for: editScope), AXIsProcessTrusted(),
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              app.bundleIdentifier == bundle, app.isActive,
              let processStamp = DeviceProcessStamp.read(pid),
              processStamp == contextProcessStamp else { return nil }
        do {
            let (window, table) = try readWindowReference()
            let viewportPoint = CGPoint(x: context.viewport_frame.x + context.viewport_frame.width / 2,
                y: context.viewport_frame.y + context.viewport_frame.height / 2)
            let tableHit = try hit(viewportPoint)
            let tablePath = try path(toWindow: tableHit, window: window)
            guard let tableNode = tablePath.last(where: { $0.role == kAXTableRole }),
                  tablePath.filter({ $0.role == kAXTableRole }).count == 1,
                  let windowNode = tablePath.first, windowNode.role == kAXWindowRole,
                  CFEqual(windowNode.element, window),
                  CFEqual(tableNode.element, table) else {
                throw NativeRowPopupReadError.unavailable
            }
            let scrollNodes = tablePath.filter { $0.role == kAXScrollAreaRole }
            guard scrollNodes.count == context.table_scope.scroll_path.count,
                  scrollNodes.map({ $0.label }) == context.table_scope.scroll_path.map({ bindingLabel($0.label) }),
                  scrollNodes.map({ $0.label }) == context.scroll_path.map(\.label),
                  scrollNodes.map(\.frame) == context.scroll_path.map(\.frame),
                  scrollNodes.count == 2,
                  scrollNodes.allSatisfy({ $0.frame.contains(context.viewport_frame) }),
                  NativeRowBindingValidation.viewportFrameMatches(window: windowNode.frame,
                      scrollPath: scrollNodes.map(\.frame), expected: context.viewport_frame),
                  tableNode.frame == context.table.frame,
                  tableNode.label == context.table.label,
                  tableNode.frame.rect.intersects(context.viewport_frame.rect),
                  try activeWindowMatches(window, frame: windowNode.frame, expectedMenu: expectedDrawingWindow) else {
                throw NativeRowPopupReadError.unavailable
            }

            let columns = try readColumns(table: table, window: window)
            guard columns.map(\.value) == context.ordered_columns else {
                throw NativeRowPopupReadError.unavailable
            }
            let rows = try readRows(table: table, window: window, columns: columns)
            guard rows.facts == context.visible_rows else { throw NativeRowPopupReadError.unavailable }
            let selectorMatches = rows.facts.filter { $0.selector_values == context.selector_columns.map(\.expected_value) }
            let selectedRows = rows.facts.filter(\.selected)
            guard selectorMatches.count == 1, selectedRows.count == 1,
                  selectedRows[0].ax_index == selectorMatches[0].ax_index,
                  let targetIndex = UInt32(exactly: selectorMatches[0].ax_index),
                  let targetRow = rows.refs.first(where: { (try? rowIndex($0)) == targetIndex }),
                  let statusColumn = columns.first(where: { $0.value.header == editScope.value_column }),
                  let statusCell = try readCell(row: targetRow, rowIndex: targetIndex,
                      column: statusColumn.value.ax_index, window: window),
                  statusCell.value.value == context.status_cell.value,
                  statusCell.value.frame == context.status_cell.frame,
                  context.status_cell.row_ax_index == targetIndex else {
                throw NativeRowPopupReadError.unavailable
            }

            let popupPoint = CGPoint(x: context.popup.frame.x + context.popup.frame.width / 2,
                y: context.popup.frame.y + context.popup.frame.height / 2)
            let popup = try hit(popupPoint)
            let popupPath = try path(toWindow: popup, window: window)
            let popupFacts = try readPopup(popup, path: popupPath, window: window)
            try requireUniqueStatusPopup(popup, under: scrollNodes[0].element, window: window)
            guard popupFacts.value == context.popup,
                  popupFacts.nearestScrollContainer == context.popup.nearest_scroll_container,
                  context.status_cell.value == popupFacts.value.current_value,
                  case .text(let oldValue) = popupFacts.value.current_value,
                  editScope.allowed_choices.contains(oldValue), oldValue != editScope.desired_choice else {
                throw NativeRowPopupReadError.unavailable
            }

            var menu: AXUIElement?
            var menuItem: AXUIElement?
            if case .choice(let expectedMenu, let expectedFrame, let expectedDrawing, let expectedItems) = context.stage {
                let read = try readMenu(window: window, popup: popup, expectedFingerprint: expectedMenu,
                    expectedFrame: expectedFrame, expectedDrawing: expectedDrawing, expectedItems: expectedItems)
                menu = read.menu
                menuItem = read.item
            }

            let actual = NativeDeviceContextRowPopupEditV1(stage: context.stage,
                app: context.app, window: context.window, table: context.table,
                scroll_path: context.scroll_path, viewport_frame: context.viewport_frame,
                table_scope: context.table_scope, ordered_columns: context.ordered_columns,
                selector_columns: context.selector_columns, visible_rows: rows.facts,
                status_cell: statusCell.value, popup: popupFacts.value)
            guard actual.valid(for: editScope), actual == context,
                  DeviceProcessStamp.read(pid) == processStamp,
                  let currentApp = NSRunningApplication(processIdentifier: pid),
                  !currentApp.isTerminated, currentApp.bundleIdentifier == bundle,
                  currentApp.isActive, AXIsProcessTrusted(), monotonicMS() < deadline else {
                throw NativeRowPopupReadError.unavailable
            }
            return NativeRowPopupSnapshot(context: actual, processStamp: processStamp,
                window: window, table: table, scrollPath: scrollNodes.map(\.element),
                columns: columns.map(\.element), rows: rows.refs, targetRow: targetRow,
                statusCell: statusCell.element, popup: popup, menu: menu, menuItem: menuItem)
        } catch {
            return nil
        }
    }

    func revalidate(_ original: NativeRowPopupSnapshot) -> NativeRowPopupSnapshot? {
        guard let latest = read(), original.sameWorkerGraph(as: latest) else { return nil }
        return latest
    }

    private var contextProcessStamp: DeviceProcessStamp {
        if case .opener(let anchor, _) = request.current_proof.row_popup_scope! { return anchor.process.stamp }
        return request.current_proof.row_popup_scope!.anchor.process.stamp
    }

    private var expectedDrawingWindow: NativeMenuDrawingWindow? {
        if case .choice(_, _, let drawing, _) = context.stage { return drawing }
        return nil
    }

    private struct PathNode {
        let element: AXUIElement
        let role: String
        let subrole: String?
        let label: String
        let frame: HitRect
        let parent: AXUIElement?
    }

    private struct Column {
        let element: AXUIElement
        let value: NativeDeviceContextRowColumn
    }

    private struct Rows {
        let facts: [NativeDeviceContextRowPopupRow]
        let refs: [AXUIElement]
    }

    private struct Cell {
        let element: AXUIElement
        let value: NativeDeviceContextRowPopupCell
    }

    private func readWindowReference() throws -> (AXUIElement, AXUIElement) {
        let appElement = AXUIElementCreateApplication(pid)
        try prepare(appElement)
        let windows = try list(appElement, kAXWindowsAttribute, limit: 32)
        let matches = try windows.filter { candidate in
            guard try text(candidate, kAXRoleAttribute, max: 64) == kAXWindowRole,
                  try optionalText(candidate, kAXSubroleAttribute, max: 128) == kAXStandardWindowSubrole,
                  try optionalText(candidate, kAXTitleAttribute, max: 512).map(bindingLabel) == context.window.title,
                  try readFrame(candidate).matches(context.window.frame),
                  try strictBool(candidate, kAXModalAttribute) == false else { return false }
            return true
        }
        guard matches.count == 1, let window = matches.first else {
            throw NativeRowPopupReadError.unavailable
        }
        let cg = try cgWindow(id: windowID, layer: 0)
        guard cg.frame.matches(context.window.frame),
              try strictBool(window, kAXModalAttribute) == false else {
            throw NativeRowPopupReadError.unavailable
        }
        return (window, try findTable(in: window))
    }

    private func findTable(in window: AXUIElement) throws -> AXUIElement {
        let roots = try list(window, kAXChildrenAttribute, limit: 128)
        var stack = roots.map { ($0, 1) }
        var visited: [AXUIElement] = []
        var matches: [AXUIElement] = []
        while let (node, depth) = stack.popLast() {
            guard depth <= 16, visited.count < 512, monotonicMS() < deadline,
                  !visited.contains(where: { CFEqual($0, node) }) else { throw NativeRowPopupReadError.unavailable }
            visited.append(node)
            let role = try text(node, kAXRoleAttribute, max: 64)
            let title = try optionalText(node, kAXTitleAttribute, max: 512)
            let description = try optionalText(node, kAXDescriptionAttribute, max: 512)
            if role == kAXTableRole, bindingLabel(title ?? description ?? "") == context.table.label {
                let path = try path(toWindow: node, window: window)
                let scroll = path.filter { $0.role == kAXScrollAreaRole }
                if scroll.map({ $0.label }) == context.table_scope.scroll_path.map({ bindingLabel($0.label) }) {
                    matches.append(node)
                }
            }
            if role == kAXTableRole { continue }
            if let children = try optionalList(node, kAXChildrenAttribute, limit: 128) {
                stack.append(contentsOf: children.map { ($0, depth + 1) })
            }
        }
        guard matches.count == 1 else { throw NativeRowPopupReadError.unavailable }
        return matches[0]
    }

    private func readColumns(table: AXUIElement, window: AXUIElement) throws -> [Column] {
        let refs = try list(table, kAXColumnsAttribute, limit: 64)
        guard !refs.isEmpty else { throw NativeRowPopupReadError.unavailable }
        var seen = Set<UInt8>()
        var values: [Column] = []
        for column in refs {
            guard try text(column, kAXRoleAttribute, max: 64) == kAXColumnRole,
                  CFEqual(try element(column, kAXParentAttribute), table),
                  CFEqual(try element(column, kAXWindowAttribute), window),
                  let rawIndex = try optional(column, kAXIndexAttribute),
                  let index = NativeRowBindingValidation.rowAXIndex(rawIndex),
                  let columnIndex = UInt8(exactly: index), Int(columnIndex) < 64,
                  seen.insert(columnIndex).inserted else { throw NativeRowPopupReadError.unavailable }
            let header = try element(column, kAXHeaderAttribute)
            let label = try rawPublicLabel(header, maximum: 256)
            values.append(Column(element: column, value: NativeDeviceContextRowColumn(
                ax_index: columnIndex, header: label, frame: try readFrame(column))))
        }
        guard values.map({ $0.value.ax_index }) == values.map({ $0.value.ax_index }).sorted(),
              values.map({ $0.value.header }) == context.ordered_columns.map(\.header) else {
            throw NativeRowPopupReadError.unavailable
        }
        return values
    }

    private func readRows(table: AXUIElement, window: AXUIElement, columns: [Column]) throws -> Rows {
        let rowRefs = try list(table, kAXVisibleRowsAttribute, limit: 32)
        guard !rowRefs.isEmpty else { throw NativeRowPopupReadError.unavailable }
        var previous: UInt32?
        var seen = Set<UInt32>()
        var facts: [NativeDeviceContextRowPopupRow] = []
        var refs: [AXUIElement] = []
        for row in rowRefs {
            guard try text(row, kAXRoleAttribute, max: 64) == kAXRowRole,
                  try optionalText(row, kAXSubroleAttribute, max: 128) == "AXTableRow",
                  CFEqual(try element(row, kAXParentAttribute), table),
                  CFEqual(try element(row, kAXWindowAttribute), window),
                  let rawIndex = try optional(row, kAXIndexAttribute),
                  let index = NativeRowBindingValidation.rowAXIndex(rawIndex),
                  seen.insert(index).inserted, previous.map({ $0 < index }) ?? true else {
                throw NativeRowPopupReadError.unavailable
            }
            previous = index
            let frame = try readFrame(row)
            guard context.table.frame.contains(frame), frame.rect.intersects(context.viewport_frame.rect) else {
                throw NativeRowPopupReadError.unavailable
            }
            let selected = try strictBool(row, kAXSelectedAttribute)
            let cells = try list(row, kAXChildrenAttribute, limit: 128)
            var cellsByColumn: [UInt8: AXUIElement] = [:]
            for cell in cells {
                guard try text(cell, kAXRoleAttribute, max: 64) == kAXCellRole,
                      CFEqual(try element(cell, kAXParentAttribute), row),
                      CFEqual(try element(cell, kAXWindowAttribute), window),
                      let rowRange = try optional(cell, kAXRowIndexRangeAttribute),
                      rowIndexRange(rowRange) == index,
                      let columnRange = try optional(cell, kAXColumnIndexRangeAttribute),
                      let columnIndex = columnIndexRange(columnRange),
                      columns.contains(where: { $0.value.ax_index == columnIndex }),
                      cellsByColumn.updateValue(cell, forKey: columnIndex) == nil else {
                    throw NativeRowPopupReadError.unavailable
                }
            }
            let selectorValues = try context.selector_columns.map { selector -> NativeRowSelectorValue in
                guard let cell = cellsByColumn[selector.ax_index] else { throw NativeRowPopupReadError.unavailable }
                return try readCellValue(cell, window: window)
            }
            facts.append(NativeDeviceContextRowPopupRow(ax_index: index, frame: frame,
                selected: selected, selector_values: selectorValues))
            refs.append(row)
        }
        return Rows(facts: facts, refs: refs)
    }

    private func readCell(row: AXUIElement, rowIndex: UInt32, column: UInt8,
                          window: AXUIElement) throws -> Cell? {
        let cells = try list(row, kAXChildrenAttribute, limit: 128)
        var matches: [(AXUIElement, HitRect)] = []
        for cell in cells {
            guard try text(cell, kAXRoleAttribute, max: 64) == kAXCellRole,
                  CFEqual(try element(cell, kAXParentAttribute), row),
                  CFEqual(try element(cell, kAXWindowAttribute), window),
                  let rawRow = try optional(cell, kAXRowIndexRangeAttribute), rowIndexRange(rawRow) == rowIndex,
                  let rawColumn = try optional(cell, kAXColumnIndexRangeAttribute), columnIndexRange(rawColumn) == column else { continue }
            matches.append((cell, try readFrame(cell)))
        }
        guard matches.count == 1, let (cell, frame) = matches.first else { return nil }
        return Cell(element: cell, value: NativeDeviceContextRowPopupCell(row_ax_index: rowIndex,
            column_ax_index: column, header: editScope.value_column, frame: frame,
            value: try readCellValue(cell, window: window)))
    }

    private func readPopup(_ popup: AXUIElement, path: [PathNode], window: AXUIElement)
        throws -> (value: NativeDeviceContextRowPopupControl, nearestScrollContainer: String) {
        guard let last = path.last, CFEqual(last.element, popup), last.role == kAXPopUpButtonRole,
              last.label == context.popup.fingerprint.label,
              last.frame.matches(context.popup.frame),
              let nearestScroll = path.last(where: { $0.role == kAXScrollAreaRole }),
              nearestScroll.label == bindingLabel(editScope.target.table_scope.scroll_path[0].label),
              let parent = last.parent else { throw NativeRowPopupReadError.unavailable }
        let siblingRefs = try list(parent, kAXChildrenAttribute, limit: 256)
        let siblings = siblingRefs.filter { CFEqual($0, popup) }
        guard siblings.count == 1, let sibling = siblingRefs.firstIndex(where: { CFEqual($0, popup) }),
              UInt32(sibling) == context.popup.fingerprint.sibling_index,
              !siblingRefs.dropFirst(sibling + 1).contains(where: { CFEqual($0, popup) }) else {
            throw NativeRowPopupReadError.unavailable
        }
        let parentText = siblingRefs.filter { (try? text($0, kAXRoleAttribute, max: 64)) == "AXStaticText" }
        guard parentText.count == 1,
              try publicLabel(parentText[0], maximum: 256) == bindingLabel(editScope.editor_label),
              siblingRefs.count == 2 else { throw NativeRowPopupReadError.unavailable }
        let enabled = try strictBool(popup, kAXEnabledAttribute)
        let actions = try actionNames(popup)
        guard enabled, actions.contains(kAXShowMenuAction),
              let rawValue = try optional(popup, kAXValueAttribute),
              case .text(let currentValue)? = NativeRowSelectorValue.fromAXValue(rawValue) else {
            throw NativeRowPopupReadError.unavailable
        }
        let popupFrame = try readFrame(popup)
        guard popupFrame.rect.intersects(nearestScroll.frame.rect),
              popupFrame.rect.intersects(context.window.frame.rect) else { throw NativeRowPopupReadError.unavailable }
        let actualFingerprint = NativeDeviceContextFingerprint(app: bundle, app_pid: UInt32(pid),
            window_id: "window-\(windowID)", ancestor_roles: Array(path.dropLast().map(\.role)),
            group: nearestGroup(path), role: kAXPopUpButtonRole, subrole: last.subrole,
            label: last.label, sibling_index: UInt32(sibling), frame: popupFrame.rounded)
        let value = NativeDeviceContextRowPopupControl(fingerprint: actualFingerprint,
            frame: popupFrame, enabled: enabled, in_view: true,
            show_menu_action_available: actions.contains(kAXShowMenuAction),
            nearest_scroll_container: nearestScroll.label, current_value: .text(currentValue))
        guard actualFingerprint == context.popup.fingerprint else { throw NativeRowPopupReadError.unavailable }
        return (value, nearestScroll.label)
    }

    /// The editor is a standalone control in the frozen Preferences content,
    /// not a popup projected from a row or fixture-owned selection state. A
    /// point hit proves the current target identity; this bounded census also
    /// rejects a second public Status popup in the same active content scope.
    private func requireUniqueStatusPopup(_ expected: AXUIElement,
                                         under root: AXUIElement,
                                         window: AXUIElement) throws {
        let leafRoles: Set<String> = [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole,
            kAXPopUpButtonRole, kAXMenuButtonRole, kAXTextFieldRole, kAXTextAreaRole,
            kAXStaticTextRole, kAXImageRole, kAXColumnRole, kAXScrollBarRole,
            kAXProgressIndicatorRole, kAXBusyIndicatorRole]
        var stack = [(root, 0)]
        var visited: [AXUIElement] = []
        var matches: [AXUIElement] = []
        while let (node, depth) = stack.popLast() {
            guard depth <= 16, visited.count < 512, monotonicMS() < deadline,
                  !visited.contains(where: { CFEqual($0, node) }) else {
                throw NativeRowPopupReadError.unavailable
            }
            visited.append(node)
            try sameProcess(node)
            let role = try text(node, kAXRoleAttribute, max: 64)
            if role == kAXPopUpButtonRole,
               try publicLabel(node, maximum: 256) == bindingLabel(editScope.editor_label) {
                let nodePath = try path(toWindow: node, window: window)
                let scrollLabels = nodePath.filter { $0.role == kAXScrollAreaRole }.map(\.label)
                guard scrollLabels == [bindingLabel(editScope.target.table_scope.scroll_path[0].label)] else {
                    throw NativeRowPopupReadError.unavailable
                }
                matches.append(node)
            }
            if role == kAXMenuRole || role == kAXMenuItemRole { continue }
            if let children = try optionalList(node, kAXChildrenAttribute, limit: 128) {
                stack.append(contentsOf: children.map { ($0, depth + 1) })
            } else if !leafRoles.contains(role) {
                // A missing child list on a possible container would make a
                // uniqueness claim incomplete, so do not treat it as a leaf.
                throw NativeRowPopupReadError.unavailable
            }
        }
        guard matches.count == 1, let actual = matches.first, CFEqual(actual, expected) else {
            throw NativeRowPopupReadError.unavailable
        }
    }

    private func readMenu(window: AXUIElement, popup: AXUIElement,
                         expectedFingerprint: NativeDeviceContextFingerprint,
                         expectedFrame: HitRect, expectedDrawing: NativeMenuDrawingWindow,
                         expectedItems: [NativeDeviceContextRowPopupMenuItem]) throws
        -> (menu: AXUIElement, item: AXUIElement) {
        guard let targetExpected = expectedItems.first(where: {
                  $0.label == editScope.desired_choice && $0.enabled && $0.in_view
              }) else { throw NativeRowPopupReadError.unavailable }
        let targetCenter = CGPoint(x: targetExpected.frame.x + targetExpected.frame.width / 2,
            y: targetExpected.frame.y + targetExpected.frame.height / 2)
        let item = try hit(targetCenter)
        guard try text(item, kAXRoleAttribute, max: 64) == kAXMenuItemRole,
              try rawPublicLabel(item, maximum: 256) == editScope.desired_choice,
              try readFrame(item).matches(targetExpected.frame),
              let menu = try optionalElement(item, kAXParentAttribute),
              try text(menu, kAXRoleAttribute, max: 64) == kAXMenuRole,
              CFEqual(try element(menu, kAXParentAttribute), popup) else {
            throw NativeRowPopupReadError.unavailable
        }
        let menuPath = try path(toWindow: menu, window: window)
        let menuFingerprint = NativeDeviceContextFingerprint(app: bundle, app_pid: UInt32(pid),
            window_id: "window-\(windowID)", ancestor_roles: Array(menuPath.dropLast().map(\.role)),
            group: nearestGroup(menuPath), role: kAXMenuRole, subrole: menuPath.last?.subrole,
            label: menuPath.last?.label ?? "", sibling_index: try siblingIndex(menu),
            frame: expectedFrame.rounded)
        guard menuFingerprint == expectedFingerprint else { throw NativeRowPopupReadError.unavailable }
        let windowInfo = try cgWindow(id: expectedDrawing.window_id, layer: 101)
        guard windowInfo.frame == expectedDrawing.frame,
              expectedDrawing.owner_pid == UInt32(pid), expectedDrawing.frame == expectedFrame else {
            throw NativeRowPopupReadError.unavailable
        }
        let items = try list(menu, kAXChildrenAttribute, limit: 16)
        guard items.count == expectedItems.count else { throw NativeRowPopupReadError.unavailable }
        var actual: [NativeDeviceContextRowPopupMenuItem] = []
        var desiredItem: AXUIElement?
        for item in items {
            guard try text(item, kAXRoleAttribute, max: 64) == kAXMenuItemRole,
                  CFEqual(try element(item, kAXParentAttribute), menu),
                  let top = try optionalElement(item, kAXTopLevelUIElementAttribute), CFEqual(top, window) else {
                throw NativeRowPopupReadError.unavailable
            }
            let frame = try readFrame(item)
            let label = try rawPublicLabel(item, maximum: 256)
            let enabled = try strictBool(item, kAXEnabledAttribute)
            let inView = frame.rect.intersects(expectedFrame.rect)
            let itemPath = try path(toWindow: item, window: window)
            let fingerprint = NativeDeviceContextFingerprint(app: bundle, app_pid: UInt32(pid),
                window_id: "window-\(windowID)",
                ancestor_roles: Array(itemPath.dropLast().map(\.role)),
                group: nearestGroup(itemPath), role: kAXMenuItemRole,
                subrole: try optionalText(item, kAXSubroleAttribute, max: 128),
                label: bindingLabel(label), sibling_index: try siblingIndex(item), frame: frame.rounded)
            let proof = NativeDeviceContextRowPopupMenuItem(fingerprint: fingerprint,
                frame: frame, label: label, direct_child: true, enabled: enabled, in_view: inView)
            actual.append(proof)
            if label == editScope.desired_choice { desiredItem = item }
        }
        guard actual == expectedItems, let desiredItem, CFEqual(desiredItem, item),
              try actionNames(desiredItem).contains(kAXPressAction) else {
            throw NativeRowPopupReadError.unavailable
        }
        return (menu, desiredItem)
    }

    private func path(toWindow target: AXUIElement, window: AXUIElement) throws -> [PathNode] {
        var reversed: [PathNode] = []
        var current = target
        var seen: [AXUIElement] = []
        for _ in 0..<32 {
            guard !seen.contains(where: { CFEqual($0, current) }) else { throw NativeRowPopupReadError.unavailable }
            seen.append(current)
            try prepare(current)
            let role = try text(current, kAXRoleAttribute, max: 64)
            let subrole = try optionalText(current, kAXSubroleAttribute, max: 128)
            let label = try publicLabel(current, maximum: 512, allowEmpty: true)
            let frame = try readFrame(current)
            if CFEqual(current, window) {
                guard role == kAXWindowRole, subrole == kAXStandardWindowSubrole else { throw NativeRowPopupReadError.unavailable }
                reversed.append(PathNode(element: current, role: role, subrole: subrole,
                    label: label, frame: frame, parent: nil))
                return Array(reversed.reversed())
            }
            let parent = try element(current, kAXParentAttribute)
            reversed.append(PathNode(element: current, role: role, subrole: subrole,
                label: label, frame: frame, parent: parent))
            current = parent
        }
        throw NativeRowPopupReadError.unavailable
    }

    private func nearestGroup(_ path: [PathNode]) -> String? {
        path.reversed().first(where: { $0.role == kAXGroupRole || $0.role.hasSuffix("Group") })
            .map(\.label).flatMap { $0.isEmpty ? nil : $0 }
    }

    private func readCellValue(_ cell: AXUIElement, window: AXUIElement) throws -> NativeRowSelectorValue {
        if let raw = try optional(cell, kAXValueAttribute) {
            guard let value = NativeRowSelectorValue.fromAXValue(raw), value.valid else { throw NativeRowPopupReadError.unavailable }
            return value
        }
        let children = try list(cell, kAXChildrenAttribute, limit: 8)
        guard children.count == 1, let child = children.first,
              try text(child, kAXRoleAttribute, max: 64) == kAXStaticTextRole,
              CFEqual(try element(child, kAXParentAttribute), cell),
              CFEqual(try element(child, kAXWindowAttribute), window),
              let raw = try optional(child, kAXValueAttribute),
              let value = NativeRowSelectorValue.fromAXValue(raw), value.valid else {
            throw NativeRowPopupReadError.unavailable
        }
        return value
    }

    private func rowIndex(_ row: AXUIElement) throws -> UInt32 {
        guard let raw = try optional(row, kAXIndexAttribute),
              let index = NativeRowBindingValidation.rowAXIndex(raw) else { throw NativeRowPopupReadError.unavailable }
        return index
    }

    private func rowIndexRange(_ raw: CFTypeRef) -> UInt32? {
        guard CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var range = CFRange(location: 0, length: 0)
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range) else { return nil }
        return NativeRowBindingValidation.singletonRowIndexRange(location: range.location, length: range.length)
    }

    private func columnIndexRange(_ raw: CFTypeRef) -> UInt8? {
        guard CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var range = CFRange(location: 0, length: 0)
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range) else { return nil }
        return NativeRowBindingValidation.singletonColumnIndexRange(location: range.location, length: range.length)
    }

    private func hit(_ point: CGPoint) throws -> AXUIElement {
        let system = AXUIElementCreateSystemWide()
        try prepare(system)
        var raw: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &raw) == .success,
              let element = raw else { throw NativeRowPopupReadError.unavailable }
        try sameProcess(element)
        return element
    }

    private func activeWindowMatches(_ window: AXUIElement, frame: HitRect,
                                     expectedMenu: NativeMenuDrawingWindow?) throws -> Bool {
        let windows = try cgWindows()
        let roots = windows.filter { ($0.layer == 0 && $0.id == windowID && $0.frame.matches(frame)) }
        let menus = windows.filter { $0.layer == 101 }
        let menuMatches: Bool
        if let expectedMenu {
            menuMatches = menus.count == 1 && menus[0].id == expectedMenu.window_id
                && menus[0].frame == expectedMenu.frame
        } else {
            menuMatches = menus.isEmpty
        }
        guard roots.count == 1, menuMatches else { return false }
        let system = AXUIElementCreateSystemWide()
        try prepare(system)
        let focusedApp = try element(system, kAXFocusedApplicationAttribute)
        // The system-wide focused-application proxy must still belong to the
        // exact process captured by this request before following its window.
        try sameProcess(focusedApp)
        let focusedWindow = try element(focusedApp, kAXFocusedWindowAttribute)
        guard CFEqual(focusedWindow, window),
              let app = NSRunningApplication(processIdentifier: pid), app.isActive,
              !app.isTerminated, app.bundleIdentifier == bundle else { return false }
        return true
    }

    private struct CGWindowFact { let id: UInt32; let layer: Int; let frame: HitRect }
    private func cgWindows() throws -> [CGWindowFact] {
        guard monotonicMS() < deadline,
              let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            throw NativeRowPopupReadError.unavailable
        }
        return raw.compactMap { value in
            guard (value[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  ((value[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0,
                  let id = (value[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let layer = (value[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  let bounds = value[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
            return CGWindowFact(id: id, layer: layer, frame: HitRect(rect))
        }
    }

    private func cgWindow(id: UInt32, layer: Int) throws -> CGWindowFact {
        let matches = try cgWindows().filter { $0.id == id && $0.layer == layer }
        guard matches.count == 1, let first = matches.first else { throw NativeRowPopupReadError.unavailable }
        return first
    }

    private func siblingIndex(_ element: AXUIElement) throws -> UInt32 {
        let parent = try self.element(element, kAXParentAttribute)
        let children = try list(parent, kAXChildrenAttribute, limit: 256)
        let indices = children.enumerated().compactMap { index, item in CFEqual(item, element) ? index : nil }
        guard indices.count == 1 else { throw NativeRowPopupReadError.unavailable }
        return UInt32(indices[0])
    }

    private func publicLabel(_ element: AXUIElement, maximum: Int, allowEmpty: Bool = false) throws -> String {
        bindingLabel(try rawPublicLabel(element, maximum: maximum, allowEmpty: allowEmpty))
    }

    private func rawPublicLabel(_ element: AXUIElement, maximum: Int, allowEmpty: Bool = false) throws -> String {
        let title = try optionalText(element, kAXTitleAttribute, max: maximum)
        let description = try optionalText(element, kAXDescriptionAttribute, max: maximum)
        let value = try optionalString(element, kAXValueAttribute, max: maximum)
        let selected = title ?? description ?? value ?? ""
        guard (allowEmpty || !selected.isEmpty), selected.utf8.count <= maximum,
              !selected.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
            throw NativeRowPopupReadError.unavailable
        }
        return selected
    }

    private func actionNames(_ element: AXUIElement) throws -> [String] {
        try prepare(element)
        var raw: CFArray?
        guard AXUIElementCopyActionNames(element, &raw) == .success,
              let names = raw as? [String], names.count <= 16,
              monotonicMS() < deadline else { throw NativeRowPopupReadError.unavailable }
        return names
    }

    private func readFrame(_ element: AXUIElement) throws -> HitRect {
        guard let position = try optional(element, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
              let size = try optional(element, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else {
            throw NativeRowPopupReadError.unavailable
        }
        var point = CGPoint.zero, dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { throw NativeRowPopupReadError.unavailable }
        let frame = HitRect(CGRect(origin: point, size: dimensions))
        guard frame.valid else { throw NativeRowPopupReadError.unavailable }
        return frame
    }

    private func list(_ owner: AXUIElement, _ name: String, limit: Int) throws -> [AXUIElement] {
        try prepare(owner)
        var count = 0
        guard AXUIElementGetAttributeValueCount(owner, name as CFString, &count) == .success,
              NativeRowBindingValidation.validBoundedListCount(count, limit: limit),
              monotonicMS() < deadline else { throw NativeRowPopupReadError.unavailable }
        if count == 0 { return [] }
        try prepare(owner)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(owner, name as CFString, 0, count, &raw) == .success,
              let raw, CFGetTypeID(raw) == CFArrayGetTypeID(), CFArrayGetCount(raw) == count,
              let values = raw as? [AXUIElement], values.count == count,
              monotonicMS() < deadline,
              !values.enumerated().contains(where: { index, value in values.prefix(index).contains(where: { CFEqual($0, value) }) }) else {
            throw NativeRowPopupReadError.unavailable
        }
        for value in values { try sameProcess(value) }
        return values
    }

    private func optionalList(_ owner: AXUIElement, _ name: String, limit: Int) throws -> [AXUIElement]? {
        try prepare(owner)
        var raw: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(owner, name as CFString, &raw)
        if error == .attributeUnsupported || error == .noValue { return nil }
        guard error == .success, let raw, CFGetTypeID(raw) == CFArrayGetTypeID(),
              let values = raw as? [AXUIElement], values.count <= limit,
              monotonicMS() < deadline else { throw NativeRowPopupReadError.unavailable }
        for value in values { try sameProcess(value) }
        return values
    }

    private func optional(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
        try prepare(element)
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        guard monotonicMS() < deadline else { throw NativeRowPopupReadError.unavailable }
        if error == .attributeUnsupported || error == .noValue { return nil }
        guard error == .success, let value else { throw NativeRowPopupReadError.unavailable }
        return value
    }

    private func element(_ owner: AXUIElement, _ name: String) throws -> AXUIElement {
        guard let value = try optional(owner, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
            throw NativeRowPopupReadError.unavailable
        }
        let result = unsafeDowncast(value, to: AXUIElement.self)
        try sameProcess(result)
        return result
    }

    private func optionalElement(_ owner: AXUIElement, _ name: String) throws -> AXUIElement? {
        guard let value = try optional(owner, name) else { return nil }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { throw NativeRowPopupReadError.unavailable }
        let result = unsafeDowncast(value, to: AXUIElement.self)
        try sameProcess(result)
        return result
    }

    private func text(_ element: AXUIElement, _ name: String, max: Int) throws -> String {
        guard let value = try optional(element, name), CFGetTypeID(value) == CFStringGetTypeID(),
              let text = value as? String, text.utf8.count <= max,
              !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
            throw NativeRowPopupReadError.unavailable
        }
        return text
    }

    private func optionalText(_ element: AXUIElement, _ name: String, max: Int) throws -> String? {
        guard let value = try optional(element, name) else { return nil }
        guard CFGetTypeID(value) == CFStringGetTypeID(), let text = value as? String,
              text.utf8.count <= max,
              !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
            throw NativeRowPopupReadError.unavailable
        }
        return text
    }

    private func optionalString(_ element: AXUIElement, _ name: String, max: Int) throws -> String? {
        guard let value = try optional(element, name) else { return nil }
        guard let text = value as? String, text.utf8.count <= max,
              !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
            throw NativeRowPopupReadError.unavailable
        }
        return text
    }

    private func strictBool(_ element: AXUIElement, _ name: String) throws -> Bool {
        guard let value = try optional(element, name), CFGetTypeID(value) == CFBooleanGetTypeID(),
              let boolean = value as? NSNumber else { throw NativeRowPopupReadError.unavailable }
        return boolean.boolValue
    }

    private func prepare(_ element: AXUIElement) throws {
        let now = monotonicMS()
        guard now < deadline,
              AXUIElementSetMessagingTimeout(element, Float(min(25, deadline - now)) / 1000) == .success,
              monotonicMS() < deadline else { throw NativeRowPopupReadError.unavailable }
    }

    private func sameProcess(_ element: AXUIElement) throws {
        try prepare(element)
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid,
              monotonicMS() < deadline else { throw NativeRowPopupReadError.unavailable }
    }
}
