import AppKit
import ApplicationServices
import CoreFoundation
import CoreGraphics

private enum NativeModalParentActivationReadError: Error {
    case unavailable
}

private struct NativeModalParentActivationForeignFocus {
    let element: AXUIElement
    let pid: UInt32
    let bundleID: String

    func matches(_ other: NativeModalParentActivationForeignFocus) -> Bool {
        pid == other.pid && bundleID == other.bundleID && CFEqual(element, other.element)
    }
}

private struct NativeModalParentActivationWindowFact: Equatable {
    let id: UInt32
    let layer: Int32
    let frame: HitRect
    let zIndex: UInt32
}

/// All AX references remain local to this synchronous Device read. The value
/// context contains only the configured parent, its attached sheet and the
/// Source sequence being independently checked.
struct NativeModalParentActivationSnapshot {
    let context: NativeDeviceContextModalParentActivationV1
    let processStamp: DeviceProcessStamp
    let parent: AXUIElement
    let sheet: AXUIElement
    let parentChildren: [AXUIElement]
    let census: [AXUIElement]
    fileprivate let foreignFocus: NativeModalParentActivationForeignFocus

    func sameWorkerGraph(as other: NativeModalParentActivationSnapshot) -> Bool {
        func same(_ lhs: [AXUIElement], _ rhs: [AXUIElement]) -> Bool {
            lhs.count == rhs.count && zip(lhs, rhs).allSatisfy { CFEqual($0.0, $0.1) }
        }
        return context == other.context && processStamp == other.processStamp
            && CFEqual(parent, other.parent) && CFEqual(sheet, other.sheet)
            && same(parentChildren, other.parentChildren) && same(census, other.census)
            && foreignFocus.matches(other.foreignFocus)
    }
}

/// Independently rebinds one fixed inactive modal parent and its attached
/// sheet. It never queries or raises an arbitrary focused window and never
/// emits the private sheet census contents.
final class NativeModalParentActivationReader {
    private let expected: NativeDeviceContextModalParentActivationV1
    private let pin: NativeModalParentActivationExecutionPin
    private let deadlineMS: UInt64
    private let pid: Int32
    private let parentWindowNumber: UInt32
    private let sheetWindowNumber: UInt32

    init?(expected: NativeDeviceContextModalParentActivationV1,
          pin: NativeModalParentActivationExecutionPin, deadlineMS: UInt64) {
        guard pin.scope.valid, expected.valid(for: pin.scope), expected.serializedSizeWithinLimit,
              let pid = Int32(exactly: expected.app.pid), pid > 0,
              let parentID = Self.windowNumber(pin.scope.parent_window_id),
              let sheetID = Self.windowNumber(expected.sheet.window_id),
              expected.parent.window_id == pin.scope.parent_window_id,
              expected.sheet.parent_window_id == pin.scope.parent_window_id,
              expected.process.stamp == pin.processStamp else { return nil }
        self.expected = expected
        self.pin = pin
        self.deadlineMS = deadlineMS
        self.pid = pid
        self.parentWindowNumber = parentID
        self.sheetWindowNumber = sheetID
    }

    func read() -> NativeModalParentActivationSnapshot? {
        guard monotonicMS() < deadlineMS, AXIsProcessTrusted(),
              let application = NSRunningApplication(processIdentifier: pid),
              !application.isTerminated, !application.isActive,
              application.bundleIdentifier == expected.app.bundle_id,
              DeviceProcessStamp.read(pid) == pin.processStamp else { return nil }

        do {
            let focusBefore = try foreignGlobalFocus()
            let appElement = AXUIElementCreateApplication(pid)
            try prepare(appElement)
            guard try text(appElement, kAXRoleAttribute, maximum: 64) == kAXApplicationRole else {
                throw NativeModalParentActivationReadError.unavailable
            }
            let roots = try list(appElement, kAXWindowsAttribute, maximum: 32)
            guard roots.count == 1, let parent = roots.first,
                  try text(parent, kAXRoleAttribute, maximum: 64) == kAXWindowRole,
                  try optionalText(parent, kAXSubroleAttribute, maximum: 128) == kAXStandardWindowSubrole,
                  let parentFrame = try frame(parent), parentFrame.matches(expected.parent.frame),
                  try nonModal(parent) else {
                throw NativeModalParentActivationReadError.unavailable
            }

            let parentChildren = try children(parent, role: kAXWindowRole, maximum: 128)
            var sheets: [AXUIElement] = []
            for child in parentChildren {
                guard let role = try optionalText(child, kAXRoleAttribute, maximum: 64) else {
                    throw NativeModalParentActivationReadError.unavailable
                }
                if role == kAXSheetRole { sheets.append(child) }
                if ["AXDialog", "AXPopover", kAXMenuRole, kAXMenuBarRole].contains(role) {
                    throw NativeModalParentActivationReadError.unavailable
                }
            }
            guard sheets.count == 1, let sheet = sheets.first,
                  CFEqual(try element(sheet, kAXParentAttribute), parent),
                  try text(sheet, kAXRoleAttribute, maximum: 64) == kAXSheetRole,
                  try optionalText(sheet, kAXSubroleAttribute, maximum: 128).map({ $0.isEmpty }) ?? true,
                  try text(sheet, kAXTitleAttribute, maximum: 512) == pin.scope.allowed_scope.modalLabel,
                  let sheetFrame = try frame(sheet), sheetFrame.matches(expected.sheet.frame),
                  try modalAXModalState(sheet) == expected.sheet.ax_modal,
                  try nonModal(sheet) else {
                throw NativeModalParentActivationReadError.unavailable
            }

            let windowsBefore = try targetWindows()
            guard windowsBefore.count == 2,
                  let parentWindow = windowsBefore.first(where: { $0.id == parentWindowNumber }),
                  let sheetWindow = windowsBefore.first(where: { $0.id == sheetWindowNumber }),
                  parentWindow.layer == 0, sheetWindow.layer == 0,
                  parentWindow.frame.matches(parentFrame), sheetWindow.frame.matches(sheetFrame),
                  parentWindow.zIndex == expected.parent.z_index,
                  sheetWindow.zIndex == expected.sheet.z_index,
                  sheetWindow.zIndex < parentWindow.zIndex else {
                throw NativeModalParentActivationReadError.unavailable
            }

            let census = try privateCensus(sheet: sheet, frame: sheetFrame,
                allowed: pin.scope.allowed_scope)
            guard census.elements.count == Int(expected.census.scanned_nodes),
                  census.interactiveControls == Int(expected.census.interactive_controls),
                  census.matchingControls == Int(expected.census.matching_scope_controls),
                  census.secureNodes == Int(expected.census.secure_nodes),
                  census.interactiveControls == 1, census.matchingControls == 1,
                  census.secureNodes == 0 else {
                throw NativeModalParentActivationReadError.unavailable
            }

            let parentChildrenAfter = try children(parent, role: kAXWindowRole, maximum: 128)
            let rootsAfter = try list(appElement, kAXWindowsAttribute, maximum: 32)
            let windowsAfter = try targetWindows()
            let focusAfter = try foreignGlobalFocus()
            guard rootsAfter.count == 1, CFEqual(rootsAfter[0], parent),
                  parentChildrenAfter.count == parentChildren.count,
                  zip(parentChildren, parentChildrenAfter).allSatisfy({ CFEqual($0.0, $0.1) }),
                  parentChildrenAfter.filter({ CFEqual($0, sheet) }).count == 1,
                  windowsAfter == windowsBefore, focusBefore.matches(focusAfter),
                  let currentApplication = NSRunningApplication(processIdentifier: pid),
                  !currentApplication.isTerminated, !currentApplication.isActive,
                  currentApplication.bundleIdentifier == expected.app.bundle_id,
                  DeviceProcessStamp.read(pid) == pin.processStamp,
                  monotonicMS() < deadlineMS else {
                throw NativeModalParentActivationReadError.unavailable
            }

            return NativeModalParentActivationSnapshot(context: expected,
                processStamp: pin.processStamp, parent: parent, sheet: sheet,
                parentChildren: parentChildren, census: census.elements, foreignFocus: focusAfter)
        } catch {
            return nil
        }
    }

    func revalidate(_ original: NativeModalParentActivationSnapshot) -> NativeModalParentActivationSnapshot? {
        guard let current = read(), original.sameWorkerGraph(as: current) else { return nil }
        return current
    }

    private struct Census {
        let elements: [AXUIElement]
        let interactiveControls: Int
        let matchingControls: Int
        let secureNodes: Int
    }

    private func privateCensus(sheet: AXUIElement, frame sheetFrame: HitRect,
                               allowed: NativeModalAllowedScope) throws -> Census {
        let knownRoles: Set<String> = [kAXSheetRole, kAXGroupRole, kAXStaticTextRole, "AXImage",
            kAXButtonRole, kAXPopUpButtonRole, kAXMenuRole, kAXMenuItemRole, "AXCheckBox",
            "AXRadioButton", "AXTextField", "AXTextArea", "AXLink"]
        let interactiveRoles: Set<String> = [kAXButtonRole, kAXPopUpButtonRole, "AXCheckBox",
            "AXRadioButton", "AXTextField", "AXTextArea", "AXComboBox", "AXSlider",
            "AXSwitch", "AXDisclosureTriangle", "AXLink"]
        let permittedText = registeredText(for: allowed)
        let roots = try children(sheet, role: kAXSheetRole, maximum: 128)
        var elements: [AXUIElement] = []
        var visited: [AXUIElement] = [sheet]
        var interactiveCount = 0
        var matchingCount = 0
        var secureCount = 0

        func walk(_ item: AXUIElement, parent: AXUIElement, depth: Int) throws {
            guard depth <= 16, elements.count < 128, monotonicMS() < deadlineMS,
                  !visited.contains(where: { CFEqual($0, item) }) else {
                throw NativeModalParentActivationReadError.unavailable
            }
            visited.append(item)
            try prepare(item)
            guard CFEqual(try self.element(item, kAXParentAttribute), parent),
                  let role = try optionalText(item, kAXRoleAttribute, maximum: 64),
                  knownRoles.contains(role),
                  let rect = try frame(item), inside(rect, sheetFrame) else {
                throw NativeModalParentActivationReadError.unavailable
            }
            let subrole = try optionalText(item, kAXSubroleAttribute, maximum: 128)
            let title = try optionalText(item, kAXTitleAttribute, maximum: 512)
            let description = try optionalText(item, kAXDescriptionAttribute, maximum: 512)
            guard [title, description].compactMap({ $0 }).allSatisfy({ permittedText.contains($0) }) else {
                throw NativeModalParentActivationReadError.unavailable
            }
            let secure = role == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole
            if secure { secureCount += 1 }
            guard !secure, role != kAXMenuRole, role != kAXMenuItemRole else {
                throw NativeModalParentActivationReadError.unavailable
            }

            let actions = try actionNames(item)
            let isInteractive = interactiveRoles.contains(role) || !actions.isEmpty
            if isInteractive { interactiveCount += 1 }
            if try matchesRegisteredControl(role: role, title: title, description: description,
                element: item, frame: rect, sheetFrame: sheetFrame,
                actions: actions, allowed: allowed) {
                matchingCount += 1
            }
            elements.append(item)
            for child in try children(item, role: role, maximum: 128) {
                try walk(child, parent: item, depth: depth + 1)
            }
        }

        for root in roots { try walk(root, parent: sheet, depth: 1) }
        guard !elements.isEmpty, elements.count <= 128 else {
            throw NativeModalParentActivationReadError.unavailable
        }
        return Census(elements: elements, interactiveControls: interactiveCount,
            matchingControls: matchingCount, secureNodes: secureCount)
    }

    private func matchesRegisteredControl(role: String, title: String?, description: String?,
                                          element: AXUIElement, frame: HitRect, sheetFrame: HitRect,
                                          actions: [String], allowed: NativeModalAllowedScope) throws -> Bool {
        guard role == allowed.controlRole, inside(frame, sheetFrame),
              try strictBoolean(element, kAXEnabledAttribute) == true else { return false }
        if allowed.isCategory {
            guard description == allowed.controlLabel,
                  title == nil || title == allowed.controlLabel || allowed.choices.contains(title ?? ""),
                  let rawValue = try attribute(element, kAXValueAttribute),
                  CFGetTypeID(rawValue) == CFStringGetTypeID(),
                  let selected = rawValue as? String, allowed.choices.contains(selected),
                  actions.contains(kAXShowMenuAction as String) else { return false }
        } else {
            let labels = [title, description].compactMap { value -> String? in
                guard let value, !value.isEmpty,
                      value == value.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
                return value
            }
            guard labels.contains(allowed.controlLabel),
                  labels.allSatisfy({ $0 == allowed.controlLabel }),
                  try attribute(element, kAXValueAttribute) == nil,
                  actions.contains(kAXPressAction as String) else { return false }
        }
        return true
    }

    private func registeredText(for allowed: NativeModalAllowedScope) -> Set<String> {
        var values = Set([allowed.modalLabel, allowed.controlLabel] + allowed.choices)
        switch allowed.modalLabel {
        case "Session notice": values.insert("This notice blocks the page until you continue.")
        case "会话提示": values.insert("此提示会阻挡页面，继续后才能返回页面。")
        case "Create reminder": values.insert("Choose a reminder category.")
        case "创建提醒": values.insert("选择提醒类别。")
        case "Confirm preferences": values.insert("Review the current selection.")
        case "确认偏好设置": values.insert("查看当前选择。")
        default: break
        }
        return values
    }

    private func targetWindows() throws -> [NativeModalParentActivationWindowFact] {
        guard monotonicMS() < deadlineMS,
              let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                    kCGNullWindowID) as? [[String: Any]], raw.count <= 4096 else {
            throw NativeModalParentActivationReadError.unavailable
        }
        var result: [NativeModalParentActivationWindowFact] = []
        for (index, value) in raw.enumerated() {
            guard (value[kCGWindowOwnerPID as String] as? NSNumber)?.uint32Value == expected.app.pid else {
                continue
            }
            guard let id = (value[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id > 0,
                  let layer = (value[kCGWindowLayer as String] as? NSNumber)?.int32Value,
                  let bounds = value[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else {
                throw NativeModalParentActivationReadError.unavailable
            }
            guard result.count < 32, index <= Int(UInt32.max) else {
                throw NativeModalParentActivationReadError.unavailable
            }
            let frame = HitRect(rect)
            guard frame.valid else { throw NativeModalParentActivationReadError.unavailable }
            result.append(NativeModalParentActivationWindowFact(id: id, layer: layer,
                frame: frame, zIndex: UInt32(index)))
        }
        return result
    }

    private func foreignGlobalFocus() throws -> NativeModalParentActivationForeignFocus {
        let system = AXUIElementCreateSystemWide()
        try prepareMessaging(system)
        guard let focusedValue = try attribute(system, kAXFocusedApplicationAttribute),
              CFGetTypeID(focusedValue) == AXUIElementGetTypeID() else {
            throw NativeModalParentActivationReadError.unavailable
        }
        let focused = unsafeDowncast(focusedValue, to: AXUIElement.self)
        try prepareMessaging(focused)
        var focusedPID: pid_t = 0
        guard monotonicMS() < deadlineMS,
              AXUIElementGetPid(focused, &focusedPID) == .success,
              monotonicMS() < deadlineMS,
              focusedPID > 0, UInt32(focusedPID) != expected.app.pid,
              let foreignApp = NSRunningApplication(processIdentifier: focusedPID),
              !foreignApp.isTerminated, foreignApp.isActive,
              let bundleID = foreignApp.bundleIdentifier, nativeID(bundleID),
              let frontmost = NSWorkspace.shared.frontmostApplication,
              frontmost.processIdentifier == focusedPID, frontmost.bundleIdentifier == bundleID,
              frontmost.isActive else {
            throw NativeModalParentActivationReadError.unavailable
        }
        return NativeModalParentActivationForeignFocus(element: focused,
            pid: UInt32(focusedPID), bundleID: bundleID)
    }

    private func children(_ owner: AXUIElement, role: String, maximum: Int) throws -> [AXUIElement] {
        try prepare(owner)
        var count = 0
        let result = AXUIElementGetAttributeValueCount(owner, kAXChildrenAttribute as CFString, &count)
        guard monotonicMS() < deadlineMS else { throw NativeModalParentActivationReadError.unavailable }
        if result == .attributeUnsupported || result == .noValue {
            let leaves: Set<String> = [kAXButtonRole, kAXPopUpButtonRole, kAXMenuItemRole,
                kAXStaticTextRole, "AXImage", "AXTextField", "AXTextArea", "AXCheckBox",
                "AXRadioButton", "AXLink"]
            guard leaves.contains(role) else { throw NativeModalParentActivationReadError.unavailable }
            return []
        }
        guard result == .success, count >= 0, count <= maximum else {
            throw NativeModalParentActivationReadError.unavailable
        }
        if count == 0 { return [] }
        try prepare(owner)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(owner, kAXChildrenAttribute as CFString,
                0, count, &raw) == .success,
              let raw, let values = raw as? [AXUIElement], values.count == count,
              values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !containsDuplicate(values), monotonicMS() < deadlineMS else {
            throw NativeModalParentActivationReadError.unavailable
        }
        for value in values { try sameProcess(value) }
        return values
    }

    private func list(_ owner: AXUIElement, _ name: String, maximum: Int) throws -> [AXUIElement] {
        try prepare(owner)
        var count = 0
        guard AXUIElementGetAttributeValueCount(owner, name as CFString, &count) == .success,
              count >= 0, count <= maximum else {
            throw NativeModalParentActivationReadError.unavailable
        }
        if count == 0 { return [] }
        try prepare(owner)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(owner, name as CFString, 0, count, &raw) == .success,
              let raw, let values = raw as? [AXUIElement], values.count == count,
              values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !containsDuplicate(values), monotonicMS() < deadlineMS else {
            throw NativeModalParentActivationReadError.unavailable
        }
        for value in values { try sameProcess(value) }
        return values
    }

    private func containsDuplicate(_ values: [AXUIElement]) -> Bool {
        values.enumerated().contains { index, value in
            values.prefix(index).contains(where: { CFEqual($0, value) })
        }
    }

    private func element(_ owner: AXUIElement, _ name: String) throws -> AXUIElement {
        guard let value = try attribute(owner, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
            throw NativeModalParentActivationReadError.unavailable
        }
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    private func attribute(_ owner: AXUIElement, _ name: String) throws -> CFTypeRef? {
        try prepare(owner)
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(owner, name as CFString, &value)
        guard monotonicMS() < deadlineMS else { throw NativeModalParentActivationReadError.unavailable }
        if result == .attributeUnsupported || result == .noValue {
            guard value == nil else { throw NativeModalParentActivationReadError.unavailable }
            return nil
        }
        guard result == .success, let value else { throw NativeModalParentActivationReadError.unavailable }
        return value
    }

    private func text(_ owner: AXUIElement, _ name: String, maximum: Int) throws -> String {
        guard let value = try attribute(owner, name), CFGetTypeID(value) == CFStringGetTypeID(),
              let result = value as? String, safeText(result, maximum) else {
            throw NativeModalParentActivationReadError.unavailable
        }
        return result
    }

    private func optionalText(_ owner: AXUIElement, _ name: String, maximum: Int) throws -> String? {
        guard let value = try attribute(owner, name) else { return nil }
        guard CFGetTypeID(value) == CFStringGetTypeID(), let result = value as? String,
              safeText(result, maximum) else { throw NativeModalParentActivationReadError.unavailable }
        return result
    }

    private func safeText(_ value: String, _ maximum: Int) -> Bool {
        value.utf8.count <= maximum
            && !value.unicodeScalars.contains { $0.properties.generalCategory == .control }
    }

    private func frame(_ item: AXUIElement) throws -> HitRect? {
        guard let position = try attribute(item, kAXPositionAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(),
              let size = try attribute(item, kAXSizeAttribute),
              CFGetTypeID(size) == AXValueGetTypeID() else {
            throw NativeModalParentActivationReadError.unavailable
        }
        var point = CGPoint.zero, dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else {
            throw NativeModalParentActivationReadError.unavailable
        }
        let value = HitRect(CGRect(origin: point, size: dimensions))
        guard value.valid else { throw NativeModalParentActivationReadError.unavailable }
        return value
    }

    private func strictBoolean(_ owner: AXUIElement, _ name: String) throws -> Bool? {
        guard let raw = try attribute(owner, name) else { return nil }
        guard CFGetTypeID(raw) == CFBooleanGetTypeID(), let number = raw as? NSNumber else {
            throw NativeModalParentActivationReadError.unavailable
        }
        return number.boolValue
    }

    private func nonModal(_ owner: AXUIElement) throws -> Bool {
        guard let value = try attribute(owner, kAXModalAttribute) else { return true }
        guard CFGetTypeID(value) == CFBooleanGetTypeID(), let number = value as? NSNumber else {
            throw NativeModalParentActivationReadError.unavailable
        }
        return !number.boolValue
    }

    private func modalAXModalState(_ owner: AXUIElement) throws -> NativeModalAxModalState {
        guard let value = try attribute(owner, kAXModalAttribute) else { return .absent }
        guard CFGetTypeID(value) == CFBooleanGetTypeID(), let number = value as? NSNumber,
              !number.boolValue else { throw NativeModalParentActivationReadError.unavailable }
        return .falseValue
    }

    private func actionNames(_ item: AXUIElement) throws -> [String] {
        try prepare(item)
        var raw: CFArray?
        let result = AXUIElementCopyActionNames(item, &raw)
        guard monotonicMS() < deadlineMS else { throw NativeModalParentActivationReadError.unavailable }
        if result == .attributeUnsupported || result == .notImplemented || result == .noValue { return [] }
        guard result == .success, let names = raw as? [String], names.count <= 32,
              Set(names).count == names.count,
              names.allSatisfy({ safeText($0, 64) }) else {
            throw NativeModalParentActivationReadError.unavailable
        }
        return names
    }

    private func inside(_ inner: HitRect, _ outer: HitRect) -> Bool {
        inner.valid && outer.valid && inner.x >= outer.x && inner.y >= outer.y
            && inner.x + inner.width <= outer.x + outer.width
            && inner.y + inner.height <= outer.y + outer.height
    }

    private func prepare(_ item: AXUIElement) throws {
        let now = monotonicMS()
        guard now < deadlineMS,
              AXUIElementSetMessagingTimeout(item, Float(min(25, deadlineMS - now)) / 1000) == .success,
              monotonicMS() < deadlineMS else { throw NativeModalParentActivationReadError.unavailable }
        try sameProcess(item)
    }

    private func prepareMessaging(_ item: AXUIElement) throws {
        let now = monotonicMS()
        guard now < deadlineMS,
              AXUIElementSetMessagingTimeout(item, Float(min(25, deadlineMS - now)) / 1000) == .success,
              monotonicMS() < deadlineMS else { throw NativeModalParentActivationReadError.unavailable }
    }

    private func sameProcess(_ item: AXUIElement) throws {
        var owner: pid_t = 0
        guard monotonicMS() < deadlineMS,
              AXUIElementGetPid(item, &owner) == .success,
              owner == pid, monotonicMS() < deadlineMS else {
            throw NativeModalParentActivationReadError.unavailable
        }
    }

    private static func windowNumber(_ value: String) -> UInt32? {
        guard value.hasPrefix("window-"),
              let number = UInt32(value.dropFirst("window-".count)), number > 0,
              value == "window-\(number)" else { return nil }
        return number
    }
}
