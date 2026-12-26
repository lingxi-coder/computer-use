import AppKit
import ApplicationServices
import CoreFoundation
import Foundation

private enum NativeViewportScrollReadError: Error {
    case unavailable
}

/// Worker-local graph for one LIST viewport preparation or scroll operation.
/// No AX reference is serialized, stored in GuardState, or passed to another
/// worker.
struct NativeViewportScrollSnapshot {
    let context: NativeDeviceContextTableViewportScrollV1
    let processStamp: DeviceProcessStamp
    let window: AXUIElement
    let pointHit: AXUIElement
    let table: AXUIElement
    let scrollPath: [AXUIElement]
    let columns: [AXUIElement]
    let headers: [AXUIElement]
    let rows: [AXUIElement]
    let cells: [AXUIElement]
    let scrollbars: [AXUIElement]

    func sameWorkerGraph(as other: NativeViewportScrollSnapshot) -> Bool {
        func same(_ lhs: [AXUIElement], _ rhs: [AXUIElement]) -> Bool {
            lhs.count == rhs.count && zip(lhs, rhs).allSatisfy { CFEqual($0.0, $0.1) }
        }
        return context == other.context && processStamp == other.processStamp
            && CFEqual(window, other.window) && CFEqual(pointHit, other.pointHit)
            && CFEqual(table, other.table) && same(scrollPath, other.scrollPath)
            && same(columns, other.columns) && same(headers, other.headers)
            && same(rows, other.rows) && same(cells, other.cells)
            && same(scrollbars, other.scrollbars)
    }
}

/// Independent live AX reader for the exact value-only LIST viewport witness.
/// Each read is bounded by the original ticket deadline and checks only the
/// selected app/window, one table, its exact scroll ancestry and visible rows.
final class NativeViewportScrollReader {
    private let request: NativeProbe
    private let deadline: UInt64
    private let context: NativeDeviceContextTableViewportScrollV1
    private let pid: Int32
    private let bundle: String
    private let windowID: UInt32

    init?(request: NativeProbe, deadline: UInt64) {
        guard request.validRowViewportScrollContextRequest,
              let context = request.context_witness.tableViewportScroll,
              let pidValue = Int32(exactly: request.original_proof.fingerprint.app_pid),
              let windowID = UInt32(request.original_proof.fingerprint.window_id.dropFirst("window-".count)),
              pidValue > 0, windowID > 0 else { return nil }
        self.request = request
        self.deadline = deadline
        self.context = context
        self.pid = pidValue
        self.bundle = request.original_proof.fingerprint.app
        self.windowID = windowID
    }

    func read() -> NativeViewportScrollSnapshot? {
        guard monotonicMS() < deadline, context.valid, AXIsProcessTrusted(),
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              app.bundleIdentifier == bundle, app.isActive,
              let processStamp = DeviceProcessStamp.read(pid) else { return nil }
        do {
            let centerX = context.viewport_frame.x + context.viewport_frame.width / 2
            let centerY = context.viewport_frame.y + context.viewport_frame.height / 2
            let system = AXUIElementCreateSystemWide()
            try prepare(system)
            var rawHit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(system, Float(centerX), Float(centerY), &rawHit) == .success,
                  let pointHit = rawHit else { throw NativeViewportScrollReadError.unavailable }
            try prepare(pointHit)
            try sameProcess(pointHit)
            guard context.viewport_frame.contains(x: centerX, y: centerY),
                  try readFrame(pointHit).contains(x: centerX, y: centerY) else {
                throw NativeViewportScrollReadError.unavailable
            }

            let path = try readPointPath(from: pointHit)
            guard let tableIndex = path.firstIndex(where: { $0.role == kAXTableRole }),
                  path.filter({ $0.role == kAXTableRole }).count == 1,
                  let nearestScrollIndex = path.indices.last(where: {
                      $0 < tableIndex && path[$0].role == kAXScrollAreaRole
                  }),
                  let windowNode = path.first,
                  windowNode.role == kAXWindowRole,
                  let windowElement = path.first?.element else {
                throw NativeViewportScrollReadError.unavailable
            }
            let tableElement = path[tableIndex].element
            let scrollNodes = path[..<tableIndex].filter { $0.role == kAXScrollAreaRole }
            guard !scrollNodes.isEmpty, scrollNodes.count == context.scroll_path.count,
                  nearestScrollIndex > 0,
                  let scrollParent = path[nearestScrollIndex].parent,
                  CFEqual(scrollParent, path[nearestScrollIndex - 1].element),
                  Array(path[..<nearestScrollIndex]).map(\.role)
                    == request.original_proof.fingerprint.ancestor_roles,
                  try siblingIndex(of: scrollNodes.last!.element, parent: scrollParent)
                    == request.original_proof.fingerprint.sibling_index,
                  CFEqual(scrollNodes.last!.element, path[nearestScrollIndex].element),
                  CFEqual(try element(tableElement, kAXParentAttribute), scrollNodes.last!.element),
                  path.dropFirst().allSatisfy({ node in
                      guard let ownerWindow = try? element(node.element, kAXWindowAttribute) else { return false }
                      return CFEqual(ownerWindow, windowElement)
                  }),
                  try activeWindowMatches(windowElement, frame: windowNode.frame) else {
                throw NativeViewportScrollReadError.unavailable
            }

            let windowFacts = try readWindow(windowElement, expected: context.window)
            let tableFacts = try readObject(tableElement, expectedRole: kAXTableRole)
            let scrollFacts = try scrollNodes.map { try readObject($0.element, expectedRole: kAXScrollAreaRole) }
            let publicScopeLabels = try scrollNodes.map {
                try text($0.element, kAXDescriptionAttribute, maximum: 256)
            }
            guard publicScopeLabels == context.table_scope.scroll_path.map(\.label),
                  scrollFacts.map(\.object) == context.scroll_path,
                  scrollFacts.last?.object == context.target.object,
                  NativeRowBindingValidation.viewportFrameMatches(
                    window: windowFacts.frame, scrollPath: scrollFacts.map { $0.object.frame },
                    expected: context.viewport_frame),
                  tableFacts.object.frame.rect.intersects(context.viewport_frame.rect) else {
                throw NativeViewportScrollReadError.unavailable
            }
            let group = try nearestGroup(in: Array(path[...nearestScrollIndex]))
            guard group == context.target.group else { throw NativeViewportScrollReadError.unavailable }
            let targetScroll = try readScrollState(scrollNodes.last!.element, window: windowElement)
            guard targetScroll.state == context.target.scroll,
                  targetScroll.verticalScrollbar != nil else { throw NativeViewportScrollReadError.unavailable }

            let columnsResult = try readColumns(table: tableElement, window: windowElement)
            guard columnsResult.columns.map(\.value) == context.ordered_columns,
                  NativeRowBindingValidation.orderedColumnsMatch(
                    columnsResult.snapshots, expected: context.ordered_columns) else {
                throw NativeViewportScrollReadError.unavailable
            }
            let rowsResult = try readVisibleRows(table: tableElement, window: windowElement,
                columns: columnsResult.columns, expectedColumns: context.ordered_columns,
                selectorColumns: context.selector_columns)
            guard rowsResult.rows == context.visible_rows else { throw NativeViewportScrollReadError.unavailable }

            let actual = NativeDeviceContextTableViewportScrollV1(
                app: NativeDeviceContextApp(bundle_id: bundle, pid: UInt32(pid)),
                window: windowFacts, table: tableFacts.object,
                target: NativeDeviceContextTarget(object: scrollFacts.last!.object,
                    group: group, scroll: targetScroll.state),
                scroll_path: scrollFacts.map(\.object), viewport_frame: context.viewport_frame,
                table_scope: context.table_scope,
                ordered_columns: columnsResult.columns.map(\.value),
                selector_columns: context.selector_columns,
                visible_rows: rowsResult.rows)
            guard actual.valid, actual == context,
                  DeviceProcessStamp.read(pid) == processStamp,
                  let currentApp = NSRunningApplication(processIdentifier: pid),
                  !currentApp.isTerminated, currentApp.bundleIdentifier == bundle,
                  currentApp.isActive, AXIsProcessTrusted(), monotonicMS() < deadline else {
                throw NativeViewportScrollReadError.unavailable
            }
            return NativeViewportScrollSnapshot(context: actual, processStamp: processStamp,
                window: windowElement, pointHit: pointHit, table: tableElement,
                scrollPath: scrollNodes.map(\.element), columns: columnsResult.columns.map(\.element),
                headers: columnsResult.columns.map(\.header), rows: rowsResult.rowRefs,
                cells: rowsResult.cellRefs,
                scrollbars: [targetScroll.horizontalScrollbar, targetScroll.verticalScrollbar].compactMap { $0 })
        } catch {
            return nil
        }
    }

    func revalidate(_ original: NativeViewportScrollSnapshot) -> NativeViewportScrollSnapshot? {
        guard let latest = read(), original.sameWorkerGraph(as: latest) else { return nil }
        return latest
    }

    private struct PathNode {
        let element: AXUIElement
        let role: String
        let subrole: String?
        let label: String
        let frame: HitRect
        let parent: AXUIElement?
    }

    private struct ObjectFacts {
        let object: NativeDeviceContextObject
    }

    private struct ColumnFacts {
        let element: AXUIElement
        let header: AXUIElement
        let value: NativeDeviceContextRowColumn
        let snapshot: NativeRowColumnSnapshot
    }

    private struct ColumnsResult {
        let columns: [ColumnFacts]
        var snapshots: [NativeRowColumnSnapshot] { columns.map(\.snapshot) }
    }

    private struct RowsResult {
        let rows: [NativeDeviceContextVisibleRow]
        let rowRefs: [AXUIElement]
        let cellRefs: [AXUIElement]
    }

    private struct ScrollFacts {
        let state: NativeDeviceContextScrollState
        let horizontalScrollbar: AXUIElement?
        let verticalScrollbar: AXUIElement?
    }

    private func readPointPath(from hit: AXUIElement) throws -> [PathNode] {
        var reversed: [PathNode] = []
        var current = hit
        var reachedWindow = false
        for _ in 0..<32 {
            try prepare(current)
            try sameProcess(current)
            let role = try text(current, kAXRoleAttribute, maximum: 64)
            let subrole = try optionalText(current, kAXSubroleAttribute, maximum: 128)
            let frame = try readFrame(current)
            if role == kAXWindowRole {
                guard subrole == kAXStandardWindowSubrole else { throw NativeViewportScrollReadError.unavailable }
                let title = try optionalText(current, kAXTitleAttribute, maximum: 512)
                let description = try optionalText(current, kAXDescriptionAttribute, maximum: 512)
                reversed.append(PathNode(element: current, role: role, subrole: subrole,
                    label: bindingLabel(title ?? description ?? ""), frame: frame, parent: nil))
                reachedWindow = true
                break
            }
            let parent = try element(current, kAXParentAttribute)
            reversed.append(PathNode(element: current, role: role, subrole: subrole,
                label: "", frame: frame, parent: parent))
            current = parent
        }
        guard reachedWindow, !reversed.isEmpty, reversed.count <= 32 else {
            throw NativeViewportScrollReadError.unavailable
        }
        let path = Array(reversed.reversed())
        guard path.first?.role == kAXWindowRole,
              path.filter({ $0.role == kAXTableRole }).count == 1 else {
            throw NativeViewportScrollReadError.unavailable
        }
        for index in 1..<path.count {
            guard let parent = path[index].parent,
                  CFEqual(parent, path[index - 1].element) else {
                throw NativeViewportScrollReadError.unavailable
            }
        }
        return path
    }

    private func activeWindowMatches(_ window: AXUIElement, frame: HitRect) throws -> Bool {
        guard monotonicMS() < deadline,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                  kCGNullWindowID) as? [[String: Any]] else { return false }
        let matches = windows.filter {
            guard ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID,
                  let bounds = $0[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return HitRect(rect) == frame
        }
        guard matches.count == 1 else { return false }
        let system = AXUIElementCreateSystemWide()
        try prepare(system)
        let focusedApp = try element(system, kAXFocusedApplicationAttribute)
        try sameProcess(focusedApp)
        let focusedWindow = try element(focusedApp, kAXFocusedWindowAttribute)
        guard CFEqual(focusedWindow, window), monotonicMS() < deadline,
              let app = NSRunningApplication(processIdentifier: pid) else { return false }
        return app.isActive && !app.isTerminated && app.bundleIdentifier == bundle
    }

    private func readWindow(_ window: AXUIElement,
                            expected: NativeDeviceContextWindow) throws -> NativeDeviceContextWindow {
        let role = try text(window, kAXRoleAttribute, maximum: 64)
        let subrole = try optionalText(window, kAXSubroleAttribute, maximum: 128)
        guard role == kAXWindowRole, subrole == kAXStandardWindowSubrole,
              let rawModal = try optional(window, kAXModalAttribute),
              CFGetTypeID(rawModal) == CFBooleanGetTypeID(),
              let modal = (rawModal as? NSNumber)?.boolValue, !modal else {
            throw NativeViewportScrollReadError.unavailable
        }
        let title = try optionalText(window, kAXTitleAttribute, maximum: 512)
        let frame = try readFrame(window)
        let value = NativeDeviceContextWindow(window_id: "window-\(windowID)",
            title: title.map(bindingLabel), frame: frame, kind: .window, modal: false,
            owner_bundle_id: bundle)
        guard value == expected else { throw NativeViewportScrollReadError.unavailable }
        return value
    }

    private func readObject(_ element: AXUIElement, expectedRole: String) throws -> ObjectFacts {
        let role = try text(element, kAXRoleAttribute, maximum: 64)
        guard role == expectedRole else { throw NativeViewportScrollReadError.unavailable }
        let subrole = try optionalText(element, kAXSubroleAttribute, maximum: 128)
        let title = try optionalText(element, kAXTitleAttribute, maximum: 512)
        let description = try optionalText(element, kAXDescriptionAttribute, maximum: 512)
        return ObjectFacts(object: NativeDeviceContextObject(role: role, subrole: subrole,
            label: bindingLabel(title ?? description ?? ""), frame: try readFrame(element)))
    }

    private func nearestGroup(in path: [PathNode]) throws -> String? {
        for node in path.reversed() where node.role == kAXGroupRole || node.role.hasSuffix("Group") {
            let title = try optionalText(node.element, kAXTitleAttribute, maximum: 512)
            let description = try optionalText(node.element, kAXDescriptionAttribute, maximum: 512)
            let label = bindingLabel(title ?? description ?? "")
            if !label.isEmpty { return label }
        }
        return nil
    }

    private func readColumns(table: AXUIElement, window: AXUIElement) throws -> ColumnsResult {
        let elements = try list(table, kAXColumnsAttribute, limit: NativeRowBindingValidation.maximumColumns)
        guard !elements.isEmpty else { throw NativeViewportScrollReadError.unavailable }
        var result: [ColumnFacts] = []
        var seen = Set<UInt8>()
        for column in elements {
            try sameProcess(column)
            guard try text(column, kAXRoleAttribute, maximum: 64) == kAXColumnRole,
                  CFEqual(try element(column, kAXParentAttribute), table),
                  CFEqual(try element(column, kAXWindowAttribute), window),
                  let indexRaw = try optional(column, kAXIndexAttribute),
                  let index32 = NativeRowBindingValidation.rowAXIndex(indexRaw),
                  let index = UInt8(exactly: index32), Int(index) < NativeRowBindingValidation.maximumColumns,
                  seen.insert(index).inserted else { throw NativeViewportScrollReadError.unavailable }
            let header = try element(column, kAXHeaderAttribute)
            try sameProcess(header)
            let role = try text(header, kAXRoleAttribute, maximum: 64)
            guard [kAXStaticTextRole, kAXButtonRole].contains(role),
                  CFEqual(try element(header, kAXWindowAttribute), window) else {
                throw NativeViewportScrollReadError.unavailable
            }
            let title = try optionalText(header, kAXTitleAttribute, maximum: 256)
            let description = try optionalText(header, kAXDescriptionAttribute, maximum: 256)
            let value = try optionalString(header, kAXValueAttribute, maximum: 256)
            guard let label = title ?? description ?? value,
                  !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw NativeViewportScrollReadError.unavailable
            }
            let frame = try readFrame(column)
            let descriptor = NativeDeviceContextRowColumn(ax_index: index,
                header: bindingLabel(label), frame: frame)
            let snapshot = NativeRowColumnSnapshot(element: column, axIndex: index,
                frame: frame, header: header, headerLabel: descriptor.header)
            result.append(ColumnFacts(element: column, header: header, value: descriptor, snapshot: snapshot))
        }
        guard result.map({ $0.value.ax_index }) == result.map({ $0.value.ax_index }).sorted() else {
            throw NativeViewportScrollReadError.unavailable
        }
        return ColumnsResult(columns: result)
    }

    private func readVisibleRows(table: AXUIElement, window: AXUIElement,
                                 columns: [ColumnFacts],
                                 expectedColumns: [NativeDeviceContextRowColumn],
                                 selectorColumns: [NativeDeviceContextRowSelectorColumn]) throws -> RowsResult {
        let rows = try list(table, kAXVisibleRowsAttribute, limit: NativeRowBindingValidation.maximumVisibleRows)
        guard !rows.isEmpty, rows.count <= NativeRowBindingValidation.maximumVisibleRows else {
            throw NativeViewportScrollReadError.unavailable
        }
        let columnIndices = Set(columns.map { $0.value.ax_index })
        var rowFacts: [NativeDeviceContextVisibleRow] = []
        var rowRefs: [AXUIElement] = []
        var cellRefs: [AXUIElement] = []
        var previousIndex: UInt32?
        var totalCells = 0
        for row in rows {
            try sameProcess(row)
            guard try text(row, kAXRoleAttribute, maximum: 64) == kAXRowRole,
                  try optionalText(row, kAXSubroleAttribute, maximum: 128) == "AXTableRow",
                  CFEqual(try element(row, kAXParentAttribute), table),
                  CFEqual(try element(row, kAXWindowAttribute), window),
                  let rawIndex = try optional(row, kAXIndexAttribute),
                  let index = NativeRowBindingValidation.rowAXIndex(rawIndex),
                  previousIndex.map({ $0 < index }) ?? true else { throw NativeViewportScrollReadError.unavailable }
            previousIndex = index
            let frame = try readFrame(row)
            guard let rowCellLimit = NativeRowBindingValidation.rowCellListLimit(currentTotal: totalCells) else {
                throw NativeViewportScrollReadError.unavailable
            }
            let cells = try list(row, kAXChildrenAttribute, limit: rowCellLimit)
            guard !cells.isEmpty,
                  let newTotal = NativeRowBindingValidation.accumulatedCellCount(
                    currentTotal: totalCells, rowCount: cells.count) else { throw NativeViewportScrollReadError.unavailable }
            totalCells = newTotal
            cellRefs.append(contentsOf: cells)
            var cellsByColumn: [UInt8: AXUIElement] = [:]
            for cell in cells {
                try sameProcess(cell)
                guard try text(cell, kAXRoleAttribute, maximum: 64) == kAXCellRole,
                      try optionalText(cell, kAXSubroleAttribute, maximum: 128) != "AXSecureTextField",
                      CFEqual(try element(cell, kAXParentAttribute), row),
                      CFEqual(try element(cell, kAXWindowAttribute), window),
                      let rawRowRange = try optional(cell, kAXRowIndexRangeAttribute),
                      NativeRowBindingValidation.rowIndexRange(rawRowRange) == index,
                      let rawColumnRange = try optional(cell, kAXColumnIndexRangeAttribute),
                      let columnIndex = NativeRowBindingValidation.columnIndexRange(rawColumnRange),
                      columnIndices.contains(columnIndex), cellsByColumn.index(forKey: columnIndex) == nil else {
                    throw NativeViewportScrollReadError.unavailable
                }
                cellsByColumn[columnIndex] = cell
            }
            let values = try selectorColumns.map { selector -> NativeRowSelectorValue in
                guard let cell = cellsByColumn[selector.ax_index] else { throw NativeViewportScrollReadError.unavailable }
                return try readCellValue(cell, window: window)
            }
            rowFacts.append(NativeDeviceContextVisibleRow(ax_index: index,
                frame: frame, selector_values: values))
            rowRefs.append(row)
        }
        guard !columns.isEmpty, columns.map({ $0.value }) == expectedColumns else {
            throw NativeViewportScrollReadError.unavailable
        }
        return RowsResult(rows: rowFacts, rowRefs: rowRefs, cellRefs: cellRefs)
    }

    private func readCellValue(_ cell: AXUIElement, window: AXUIElement) throws -> NativeRowSelectorValue {
        if let raw = try optional(cell, kAXValueAttribute) {
            guard let result = NativeRowSelectorValue.fromAXValue(raw), result.valid else {
                throw NativeViewportScrollReadError.unavailable
            }
            return result
        }
        let children = try list(cell, kAXChildrenAttribute, limit: NativeRowBindingValidation.maximumValueChildren)
        guard children.count == 1, let child = children.first,
              try text(child, kAXRoleAttribute, maximum: 64) == kAXStaticTextRole,
              try optionalText(child, kAXSubroleAttribute, maximum: 128) != "AXSecureTextField",
              CFEqual(try element(child, kAXParentAttribute), cell),
              CFEqual(try element(child, kAXWindowAttribute), window),
              let raw = try optional(child, kAXValueAttribute),
              let result = NativeRowSelectorValue.fromAXValue(raw), result.valid else {
            throw NativeViewportScrollReadError.unavailable
        }
        return result
    }

    private func readScrollState(_ scrollArea: AXUIElement, window: AXUIElement) throws -> ScrollFacts {
        let horizontal = try readScrollAxis(scrollArea, attribute: kAXHorizontalScrollBarAttribute,
            required: false, window: window)
        let vertical = try readScrollAxis(scrollArea, attribute: kAXVerticalScrollBarAttribute,
            required: true, window: window)
        guard let verticalAxis = vertical.axis else { throw NativeViewportScrollReadError.unavailable }
        let state = NativeDeviceContextScrollState(horizontal: horizontal.axis, vertical: verticalAxis)
        guard state.valid, state.vertical?.valid == true else { throw NativeViewportScrollReadError.unavailable }
        return ScrollFacts(state: state, horizontalScrollbar: horizontal.element,
            verticalScrollbar: vertical.element)
    }

    private func readScrollAxis(_ scrollArea: AXUIElement, attribute: String,
                                required: Bool, window: AXUIElement) throws -> (axis: NativeDeviceContextScrollAxis?, element: AXUIElement?) {
        guard let raw = try optional(scrollArea, attribute) else {
            if required { throw NativeViewportScrollReadError.unavailable }
            return (nil, nil)
        }
        guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { throw NativeViewportScrollReadError.unavailable }
        let scrollbar = unsafeDowncast(raw, to: AXUIElement.self)
        try sameProcess(scrollbar)
        guard try text(scrollbar, kAXRoleAttribute, maximum: 64) == kAXScrollBarRole,
              CFEqual(try element(scrollbar, kAXWindowAttribute), window),
              let rawValue = try optional(scrollbar, kAXValueAttribute),
              CFGetTypeID(rawValue) == CFNumberGetTypeID(),
              let valueNumber = rawValue as? NSNumber else { throw NativeViewportScrollReadError.unavailable }
        let minRaw = try optional(scrollbar, kAXMinValueAttribute)
        let maxRaw = try optional(scrollbar, kAXMaxValueAttribute)
        let min = try optionalNumber(minRaw)
        let max = try optionalNumber(maxRaw)
        let axis = NativeDeviceContextScrollAxis(value: valueNumber.doubleValue, min: min, max: max)
        guard axis.valid else { throw NativeViewportScrollReadError.unavailable }
        return (axis, scrollbar)
    }

    private func optionalNumber(_ raw: CFTypeRef?) throws -> Double? {
        guard let raw else { return nil }
        guard CFGetTypeID(raw) == CFNumberGetTypeID(), let number = raw as? NSNumber,
              number.doubleValue.isFinite else { throw NativeViewportScrollReadError.unavailable }
        return number.doubleValue
    }

    private func readFrame(_ element: AXUIElement) throws -> HitRect {
        guard let rawPosition = try optional(element, kAXPositionAttribute),
              CFGetTypeID(rawPosition) == AXValueGetTypeID(),
              let rawSize = try optional(element, kAXSizeAttribute),
              CFGetTypeID(rawSize) == AXValueGetTypeID() else { throw NativeViewportScrollReadError.unavailable }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(rawPosition, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeDowncast(rawSize, to: AXValue.self), .cgSize, &size) else {
            throw NativeViewportScrollReadError.unavailable
        }
        let frame = HitRect(CGRect(origin: point, size: size))
        guard frame.valid else { throw NativeViewportScrollReadError.unavailable }
        return frame
    }

    private func list(_ element: AXUIElement, _ name: String, limit: Int) throws -> [AXUIElement] {
        try prepare(element)
        var count = 0
        guard AXUIElementGetAttributeValueCount(element, name as CFString, &count) == .success,
              monotonicMS() < deadline,
              NativeRowBindingValidation.validBoundedListCount(count, limit: limit) else {
            throw NativeViewportScrollReadError.unavailable
        }
        try prepare(element)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(element, name as CFString, 0, count, &raw) == .success,
              monotonicMS() < deadline, let raw, CFGetTypeID(raw) == CFArrayGetTypeID(),
              CFArrayGetCount(raw) == count else { throw NativeViewportScrollReadError.unavailable }
        let values = raw as [AnyObject]
        guard values.count == count, values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }) else {
            throw NativeViewportScrollReadError.unavailable
        }
        let result = values.map { unsafeDowncast($0, to: AXUIElement.self) }
        for item in result { try prepare(item) }
        return result
    }

    /// Rebind the fingerprint's sibling index to the exact live AX parent.
    /// This stays value-only and checks no sibling labels or business text.
    private func siblingIndex(of target: AXUIElement, parent: AXUIElement) throws -> UInt32 {
        let children = try list(parent, kAXChildrenAttribute, limit: 256)
        var matchingIndex: UInt32?
        var targetOccurrences = 0
        for (offset, child) in children.enumerated() {
            try sameProcess(child)
            guard CFEqual(try element(child, kAXParentAttribute), parent),
                  let index = UInt32(exactly: offset) else {
                throw NativeViewportScrollReadError.unavailable
            }
            if CFEqual(child, target) {
                targetOccurrences += 1
                matchingIndex = index
            }
        }
        try prepare(parent)
        var finalCount = 0
        guard AXUIElementGetAttributeValueCount(parent, kAXChildrenAttribute as CFString,
                &finalCount) == .success,
              monotonicMS() < deadline, finalCount == children.count,
              targetOccurrences == 1, let matchingIndex else {
            throw NativeViewportScrollReadError.unavailable
        }
        return matchingIndex
    }

    private func element(_ element: AXUIElement, _ name: String) throws -> AXUIElement {
        guard let raw = try optional(element, name), CFGetTypeID(raw) == AXUIElementGetTypeID() else {
            throw NativeViewportScrollReadError.unavailable
        }
        let result = unsafeDowncast(raw, to: AXUIElement.self)
        try prepare(result)
        return result
    }

    private func optional(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
        try prepare(element)
        var raw: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, name as CFString, &raw)
        guard monotonicMS() < deadline else { throw NativeViewportScrollReadError.unavailable }
        if error == .noValue || error == .attributeUnsupported {
            guard raw == nil else { throw NativeViewportScrollReadError.unavailable }
            return nil
        }
        guard error == .success, let raw else { throw NativeViewportScrollReadError.unavailable }
        return raw
    }

    private func text(_ element: AXUIElement, _ name: String, maximum: Int) throws -> String {
        guard let raw = try optional(element, name), CFGetTypeID(raw) == CFStringGetTypeID(),
              let value = raw as? String, value.utf8.count <= maximum else {
            throw NativeViewportScrollReadError.unavailable
        }
        return value
    }

    private func optionalText(_ element: AXUIElement, _ name: String, maximum: Int) throws -> String? {
        guard let raw = try optional(element, name) else { return nil }
        guard CFGetTypeID(raw) == CFStringGetTypeID(),
              let value = raw as? String, value.utf8.count <= maximum else {
            throw NativeViewportScrollReadError.unavailable
        }
        return value
    }

    private func optionalString(_ element: AXUIElement, _ name: String, maximum: Int) throws -> String? {
        guard let raw = try optional(element, name) else { return nil }
        guard CFGetTypeID(raw) == CFStringGetTypeID(),
              let value = raw as? String, value.utf8.count <= maximum else {
            throw NativeViewportScrollReadError.unavailable
        }
        return value
    }

    private func prepare(_ element: AXUIElement) throws {
        guard let timeout = NativeRowBindingValidation.callTimeoutMilliseconds(
                now: monotonicMS(), deadline: deadline),
              AXUIElementSetMessagingTimeout(element, Float(timeout) / 1000) == .success,
              monotonicMS() < deadline else { throw NativeViewportScrollReadError.unavailable }
    }

    private func sameProcess(_ element: AXUIElement) throws {
        var owner: pid_t = 0
        guard monotonicMS() < deadline,
              AXUIElementGetPid(element, &owner) == .success, owner == pid,
              monotonicMS() < deadline else { throw NativeViewportScrollReadError.unavailable }
    }
}
