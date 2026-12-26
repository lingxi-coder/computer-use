import AppKit
import ApplicationServices
import CoreFoundation
import CoreGraphics

private enum NativeModalReadError: Error { case unavailable }

/// A worker-local snapshot for one registered modal read. Its AX references
/// never leave this invocation and are compared by CF identity on reread.
struct NativeModalSnapshot {
    let context: NativeDeviceContextModalV1
    let processStamp: DeviceProcessStamp
    let parent: AXUIElement
    let sheet: AXUIElement
    let control: AXUIElement
    let inputTarget: AXUIElement
    let menu: AXUIElement?
    let menuItems: [AXUIElement]
    let census: [AXUIElement]
    let parentChildren: [AXUIElement]

    func sameWorkerGraph(as other: NativeModalSnapshot) -> Bool {
        func same(_ left: [AXUIElement], _ right: [AXUIElement]) -> Bool {
            left.count == right.count && zip(left, right).allSatisfy { CFEqual($0.0, $0.1) }
        }
        return context == other.context && processStamp == other.processStamp
            && CFEqual(parent, other.parent) && CFEqual(sheet, other.sheet)
            && CFEqual(control, other.control) && CFEqual(inputTarget, other.inputTarget)
            && ((menu == nil && other.menu == nil)
                || (menu != nil && other.menu != nil && CFEqual(menu!, other.menu!)))
            && same(menuItems, other.menuItems) && same(census, other.census)
            && same(parentChildren, other.parentChildren)
    }
}

/// Independently rebinds the current focused fixture sheet and its one exact
/// control. Menu-item input is admitted only through a fresh finite child
/// census anchored to the popup opener recorded by NativeAuthorityLedger.
final class NativeModalContextReader {
    private let deadline: UInt64
    private let pin: NativeModalExecutionPin
    private let allowed: NativeModalAllowedScope
    private let expected: NativeDeviceContextModalV1
    private let pid: Int32
    private let bundle: String
    private let parentNumber: UInt32
    private let sheetNumber: UInt32

    init?(request: NativeProbe, deadline: UInt64, pin: NativeModalExecutionPin) {
        guard request.validModalContextRequest,
              case .modalV1(let allowed) = request.current_proof.continuity.scope,
              let expected = request.context_witness.modalSheet,
              let pid = Int32(exactly: request.original_proof.fingerprint.app_pid),
              let parentNumber = Self.windowNumber(pin.parentWindowID),
              let sheetNumber = Self.windowNumber(expected.sheet.window.window_id),
              expected.valid(for: allowed, pinnedParentWindowID: pin.parentWindowID),
              expected.app.pid == UInt32(pid), expected.app.bundle_id == request.original_proof.fingerprint.app,
              request.original_proof.fingerprint.window_id == expected.sheet.window.window_id,
              Self.expectedProcessStamp(request.current_proof.modal_scope).map({ $0 == pin.processStamp }) ?? true,
              pid > 0, parentNumber > 0, sheetNumber > 0 else { return nil }
        self.deadline = deadline
        self.pin = pin
        self.allowed = allowed
        self.expected = expected
        self.pid = pid
        self.bundle = expected.app.bundle_id
        self.parentNumber = parentNumber
        self.sheetNumber = sheetNumber
    }

    func read() -> NativeModalSnapshot? {
        guard monotonicMS() < deadline, AXIsProcessTrusted(),
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              app.isActive, app.bundleIdentifier == bundle,
              DeviceProcessStamp.read(pid) == pin.processStamp else { return nil }
        do {
            let application = AXUIElementCreateApplication(pid)
            try prepare(application)
            guard try text(application, kAXRoleAttribute, max: 64) == kAXApplicationRole else {
                throw NativeModalReadError.unavailable
            }
            let roots = try list(application, kAXWindowsAttribute, limit: 32)
            guard roots.count == 1, let parent = roots.first,
                  try text(parent, kAXRoleAttribute, max: 64) == kAXWindowRole,
                  try optionalText(parent, kAXSubroleAttribute, max: 128) == kAXStandardWindowSubrole,
                  try optionalText(parent, kAXTitleAttribute, max: 512) == expected.parent.title,
                  let parentAXFrame = try readFrame(parent),
                  parentAXFrame.matches(expected.parent.frame),
                  try isNonModal(parent) else {
                throw NativeModalReadError.unavailable
            }
            let parentChildren = try children(parent, role: kAXWindowRole, maximum: 128)
            var sheets: [AXUIElement] = []
            for child in parentChildren {
                guard let role = try optionalText(child, kAXRoleAttribute, max: 64) else {
                    throw NativeModalReadError.unavailable
                }
                if role == kAXSheetRole { sheets.append(child) }
                if ["AXDialog", "AXPopover", kAXMenuRole, kAXMenuBarRole].contains(role) {
                    throw NativeModalReadError.unavailable
                }
            }
            guard sheets.count == 1, let sheet = sheets.first,
                  CFEqual(try element(sheet, kAXParentAttribute), parent),
                  try text(sheet, kAXRoleAttribute, max: 64) == kAXSheetRole,
                  try optionalText(sheet, kAXSubroleAttribute, max: 128).map({ $0.isEmpty }) ?? true,
                  try text(sheet, kAXTitleAttribute, max: 512) == allowed.modalLabel,
                  let sheetFrame = try readFrame(sheet), sheetFrame == expected.sheet.window.frame,
                  try isNonModal(sheet),
                  try strictBoolean(sheet, kAXFocusedAttribute) == true,
                  CFEqual(try element(application, kAXFocusedWindowAttribute), sheet),
                  try exactSystemFocus(application, sheet: sheet) else {
                throw NativeModalReadError.unavailable
            }
            let parentCG = try cgWindow(id: parentNumber, layer: 0)
            let sheetCG = try cgWindow(id: sheetNumber, layer: 0)
            guard parentCG.frame == expected.parent.frame,
                  sheetCG.frame == sheetFrame,
                  sheetCG.zIndex < parentCG.zIndex else {
                throw NativeModalReadError.unavailable
            }

            let tree = try census(sheet: sheet, frame: sheetFrame)
            let controlCandidates = tree.candidates
            guard controlCandidates.count == 1, let control = controlCandidates.first,
                  try text(control, kAXRoleAttribute, max: 64) == allowed.controlRole else {
                throw NativeModalReadError.unavailable
            }
            let actualControl = try readControl(control, parent: parent, sheet: sheet, sheetFrame: sheetFrame)
            guard actualControl == expected.controls[0] else { throw NativeModalReadError.unavailable }

            let sheetWindow = NativeDeviceContextWindow(window_id: "window-\(sheetNumber)",
                title: allowed.modalLabel, frame: sheetFrame, kind: .sheet, modal: true,
                owner_bundle_id: bundle)
            let parentWindow = NativeDeviceContextWindow(window_id: pin.parentWindowID,
                title: nil, frame: parentCG.frame, kind: .window, modal: false,
                owner_bundle_id: bundle)
            let sheetModal: NativeModalAxModalState = (try modalState(sheet)) == nil ? .absent : .falseValue
            let sheetProjection = NativeDeviceContextModalSheet(window: sheetWindow,
                parent_window_id: pin.parentWindowID, ax_modal: sheetModal, focused: true)
            let controlFingerprint = actualControl.fingerprint
            var actualMenu: AXUIElement?
            var actualItems: [AXUIElement] = []
            var inputTarget = control
            let stage: NativeDeviceContextModalStage
            switch expected.stage {
            case .button:
                guard tree.menus.isEmpty, tree.menuItems.isEmpty,
                      try strictForegroundWindows(expectedMenuID: nil) else {
                    throw NativeModalReadError.unavailable
                }
                stage = .button(target: controlFingerprint)
            case .categoryOpener:
                guard allowed.isCategory, tree.menus.isEmpty, tree.menuItems.isEmpty,
                      try strictForegroundWindows(expectedMenuID: nil) else {
                    throw NativeModalReadError.unavailable
                }
                stage = .categoryOpener(target: controlFingerprint)
            case .categoryChoice(let expectedOpener, let expectedMenu, let expectedMenuFrame,
                                 let expectedDrawingWindow, let expectedItems):
                guard allowed.isCategory, tree.menus.count == 1,
                      let menu = tree.menus.first,
                      expectedOpener == controlFingerprint,
                      CFEqual(try element(menu, kAXParentAttribute), control),
                      tree.menuItems.count == allowed.choices.count,
                      expectedItems.count == tree.menuItems.count else {
                    throw NativeModalReadError.unavailable
                }
                let menuReader = bindingReader(window: sheet, parent: parent,
                    windowNumber: sheetNumber, targetRoles: [kAXMenuRole, kAXMenuItemRole])
                guard let menuFingerprint = try readFingerprint(menu, using: menuReader, menu: true),
                      let menuFrame = try readFrame(menu) else { throw NativeModalReadError.unavailable }
                let drawing = try cgMenuDrawingWindow(frame: menuFrame, windowID: expectedDrawingWindow.window_id)
                guard try strictForegroundWindows(expectedMenuID: drawing.window_id) else {
                    throw NativeModalReadError.unavailable
                }
                var itemFacts: [NativeDeviceContextModalMenuItem] = []
                var itemLabels: [String] = []
                for item in tree.menuItems {
                    guard CFEqual(try element(item, kAXParentAttribute), menu),
                          try text(item, kAXRoleAttribute, max: 64) == kAXMenuItemRole,
                          let label = try optionalText(item, kAXTitleAttribute, max: 256)
                              ?? optionalText(item, kAXDescriptionAttribute, max: 256),
                          allowed.choices.contains(label),
                          let frame = try readFrame(item), frame.valid,
                          modalContains(sheetFrame, frame), modalContains(menuFrame, frame),
                          let enabled = try strictBoolean(item, kAXEnabledAttribute),
                          let fingerprint = try readFingerprint(item, using: menuReader, menu: true) else {
                        throw NativeModalReadError.unavailable
                    }
                    itemLabels.append(label)
                    itemFacts.append(NativeDeviceContextModalMenuItem(fingerprint: fingerprint,
                        label: bindingLabel(label), frame: frame, direct_child: true,
                        enabled: enabled, in_view: true))
                    actualItems.append(item)
                }
                guard Set(itemLabels) == Set(allowed.choices),
                      tree.menuDescendants.count == allowed.choices.count + 1,
                      itemFacts == expectedItems,
                      expectedMenu == menuFingerprint,
                      expectedMenuFrame == menuFrame,
                      expectedDrawingWindow == drawing,
                      let desired = allowed.desiredChoice,
                      let chosenIndex = itemFacts.firstIndex(where: { $0.label == bindingLabel(desired) }),
                      actualItems.indices.contains(chosenIndex) else { throw NativeModalReadError.unavailable }
                actualMenu = menu
                inputTarget = actualItems[chosenIndex]
                stage = .categoryChoice(opener: controlFingerprint, menu: menuFingerprint,
                    menuFrame: menuFrame, drawingWindow: drawing, items: itemFacts)
            }
            let context = NativeDeviceContextModalV1(stage: stage,
                app: NativeDeviceContextApp(bundle_id: bundle, pid: UInt32(pid)),
                parent: parentWindow, sheet: sheetProjection,
                focused_window_id: sheetWindow.window_id, controls_complete: true,
                controls: [actualControl], verified_source_sequence: expected.verified_source_sequence,
                verified_observed_ms: expected.verified_observed_ms)
            guard context == expected,
                  context.valid(for: allowed, pinnedParentWindowID: pin.parentWindowID),
                  DeviceProcessStamp.read(pid) == pin.processStamp,
                  let currentApp = NSRunningApplication(processIdentifier: pid), !currentApp.isTerminated,
                  currentApp.isActive, currentApp.bundleIdentifier == bundle,
                  AXIsProcessTrusted(), monotonicMS() < deadline else {
                throw NativeModalReadError.unavailable
            }
            return NativeModalSnapshot(context: context, processStamp: pin.processStamp,
                parent: parent, sheet: sheet, control: control, inputTarget: inputTarget, menu: actualMenu,
                menuItems: actualItems, census: tree.elements, parentChildren: parentChildren)
        } catch {
            return nil
        }
    }

    func revalidate(_ original: NativeModalSnapshot) -> NativeModalSnapshot? {
        guard let latest = read(), original.sameWorkerGraph(as: latest) else { return nil }
        return latest
    }

    private struct Tree {
        let elements: [AXUIElement]
        let candidates: [AXUIElement]
        let menus: [AXUIElement]
        let menuItems: [AXUIElement]
        let menuDescendants: [AXUIElement]
    }

    private func census(sheet: AXUIElement, frame sheetFrame: HitRect) throws -> Tree {
        let knownRoles: Set<String> = [kAXSheetRole, kAXGroupRole, kAXStaticTextRole, "AXImage",
            kAXButtonRole, kAXPopUpButtonRole, kAXMenuRole, kAXMenuItemRole, "AXCheckBox",
            "AXRadioButton", "AXTextField", "AXTextArea", "AXLink"]
        let interactiveRoles: Set<String> = [kAXButtonRole, kAXPopUpButtonRole, "AXCheckBox",
            "AXRadioButton", "AXTextField", "AXTextArea", "AXLink"]
        let roots = try children(sheet, role: kAXSheetRole, maximum: 128)
        var elements: [AXUIElement] = []
        var candidates: [AXUIElement] = []
        var menus: [AXUIElement] = []
        var menuItems: [AXUIElement] = []
        var menuDescendants: [AXUIElement] = []
        var visited: [AXUIElement] = [sheet]
        var stack = roots.reversed().map { ($0, sheet, 1, false) }
        while let (element, parent, depth, insideMenu) = stack.popLast() {
            guard depth <= 16, elements.count < 128, monotonicMS() < deadline,
                  !visited.contains(where: { CFEqual($0, element) }) else { throw NativeModalReadError.unavailable }
            visited.append(element)
            try prepare(element)
            guard CFEqual(try self.element(element, kAXParentAttribute), parent),
                  let role = try optionalText(element, kAXRoleAttribute, max: 64),
                  knownRoles.contains(role),
                  let frame = try readFrame(element), modalContains(sheetFrame, frame),
                  try optionalText(element, kAXSubroleAttribute, max: 128).map({ safeText($0, 128) }) ?? true,
                  try optionalText(element, kAXTitleAttribute, max: 512).map({ safeText($0, 512) }) ?? true,
                  try optionalText(element, kAXDescriptionAttribute, max: 512).map({ safeText($0, 512) }) ?? true else {
                throw NativeModalReadError.unavailable
            }
            let isMenu = role == kAXMenuRole
            let underMenu = insideMenu || isMenu
            if isMenu { menus.append(element) }
            if underMenu { menuDescendants.append(element) }
            if role == kAXMenuItemRole { menuItems.append(element) }
            let actions = try publicActions(element)
            if !underMenu && (interactiveRoles.contains(role) || !actions.isEmpty) {
                candidates.append(element)
            }
            if role == kAXMenuItemRole && !insideMenu { throw NativeModalReadError.unavailable }
            elements.append(element)
            for child in try children(element, role: role, maximum: 128).reversed() {
                stack.append((child, element, depth + 1, underMenu))
            }
        }
        return Tree(elements: elements, candidates: candidates, menus: menus,
            menuItems: menuItems, menuDescendants: menuDescendants)
    }

    private func readControl(_ control: AXUIElement, parent: AXUIElement, sheet: AXUIElement,
                             sheetFrame: HitRect) throws -> NativeDeviceContextModalControl {
        let role = try text(control, kAXRoleAttribute, max: 64)
        let title = try optionalText(control, kAXTitleAttribute, max: 256)
        let description = try optionalText(control, kAXDescriptionAttribute, max: 256)
        guard let frame = try readFrame(control), modalContains(sheetFrame, frame),
              try strictBoolean(control, kAXEnabledAttribute) == true else { throw NativeModalReadError.unavailable }
        let binding = bindingReader(window: sheet, parent: parent, windowNumber: sheetNumber,
            targetRoles: [kAXButtonRole, kAXPopUpButtonRole])
        guard let actual = binding.readContext(control) else { throw NativeModalReadError.unavailable }
        var typedFingerprint = actual.fingerprint
        var value: NativeRowSelectorValue?
        if allowed.isCategory {
            guard role == kAXPopUpButtonRole, description == allowed.controlLabel,
                  let raw = try optionalAttribute(control, kAXValueAttribute),
                  CFGetTypeID(raw) == CFStringGetTypeID(), let current = raw as? String,
                  safeText(current, 256), allowed.choices.contains(current),
                  title == nil || title == current || title == allowed.controlLabel else {
                throw NativeModalReadError.unavailable
            }
            typedFingerprint.label = bindingLabel(description!)
            value = .text(current)
        } else {
            guard role == kAXButtonRole,
                  bindingLabel(title ?? description ?? "") == bindingLabel(allowed.controlLabel),
                  try optionalAttribute(control, kAXValueAttribute) == nil else {
                throw NativeModalReadError.unavailable
            }
        }
        guard typedFingerprint.scroll_container == nil,
              let deviceFingerprint = deviceFingerprint(typedFingerprint) else { throw NativeModalReadError.unavailable }
        return NativeDeviceContextModalControl(fingerprint: deviceFingerprint, frame: frame,
            enabled: true, in_view: true, secure: false, actions: try publicActions(control), value: value)
    }

    private func readFingerprint(_ element: AXUIElement, using reader: NativeBindingReader,
                                 menu: Bool) throws -> NativeDeviceContextFingerprint? {
        let binding = menu ? reader.readMenuElement(element) : reader.read(element)
        guard let binding, binding.scroll_container == nil else { return nil }
        return deviceFingerprint(binding)
    }

    private func bindingReader(window: AXUIElement, parent: AXUIElement, windowNumber: UInt32,
                               targetRoles: Set<String>) -> NativeBindingReader {
        NativeBindingReader(pid: pid, bundle: bundle, windowID: windowNumber,
            window: window, deadline: deadline, allowedRoles: targetRoles, sheetParent: parent)
    }

    private func publicActions(_ element: AXUIElement) throws -> [String] {
        try prepare(element)
        var raw: CFArray?
        let error = AXUIElementCopyActionNames(element, &raw)
        guard monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
        var result: [String] = []
        if error == .success, let names = raw as? [String], names.count <= 16 {
            if names.contains(kAXPressAction as String) { result.append("press") }
            if names.contains(kAXShowMenuAction as String) { result.append("show_menu") }
        } else if error != .notImplemented && error != .attributeUnsupported {
            throw NativeModalReadError.unavailable
        }
        var settable = DarwinBoolean(false)
        let setError = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
        guard monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
        if setError == .success, settable.boolValue { result.append("set_value") }
        else if setError != .attributeUnsupported && setError != .noValue && setError != .success {
            throw NativeModalReadError.unavailable
        }
        return result
    }

    private struct CGWindowFact {
        let id: UInt32
        let ownerPID: Int32
        let layer: Int32
        let zIndex: UInt32
        let frame: HitRect
    }

    private func cgWindow(id: UInt32, layer: Int32) throws -> CGWindowFact {
        let facts = try cgWindows().filter { $0.id == id && $0.layer == layer }
        guard facts.count == 1, let fact = facts.first else { throw NativeModalReadError.unavailable }
        return fact
    }

    private func cgMenuDrawingWindow(frame: HitRect, windowID: UInt32) throws -> NativeMenuDrawingWindow {
        let matches = try cgWindows().filter { $0.id == windowID && $0.layer == 101 && $0.frame == frame }
        guard matches.count == 1, let fact = matches.first, fact.ownerPID == pid else {
            throw NativeModalReadError.unavailable
        }
        return NativeMenuDrawingWindow(window_id: fact.id, owner_pid: UInt32(pid),
            layer: fact.layer, frame: fact.frame)
    }

    private func strictForegroundWindows(expectedMenuID: UInt32?) throws -> Bool {
        let facts = try cgWindows()
        let layerZero = facts.filter { $0.layer == 0 }
        let menus = facts.filter { $0.layer == 101 }
        guard layerZero.count == 2,
              layerZero.contains(where: { $0.id == parentNumber }),
              layerZero.contains(where: { $0.id == sheetNumber }),
              facts.count == layerZero.count + menus.count else { return false }
        if let expectedMenuID {
            return menus.count == 1 && menus[0].id == expectedMenuID
                && menus[0].ownerPID == pid
        }
        return menus.isEmpty
    }

    private func cgWindows() throws -> [CGWindowFact] {
        guard monotonicMS() < deadline,
              let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                    kCGNullWindowID) as? [[String: Any]] else { throw NativeModalReadError.unavailable }
        let owned = raw.filter {
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
                && (($0[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0
        }
        guard owned.count <= 32 else { throw NativeModalReadError.unavailable }
        var facts: [CGWindowFact] = []
        for (index, value) in owned.enumerated() {
            guard let id = (value[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id > 0,
                  let layer = (value[kCGWindowLayer as String] as? NSNumber)?.int32Value,
                  let bounds = value[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else {
                throw NativeModalReadError.unavailable
            }
            facts.append(CGWindowFact(id: id, ownerPID: pid, layer: layer,
                zIndex: UInt32(index), frame: HitRect(rect)))
        }
        return facts
    }

    private func exactSystemFocus(_ app: AXUIElement, sheet: AXUIElement) throws -> Bool {
        let system = AXUIElementCreateSystemWide()
        try prepare(system)
        guard let focusedApp = try optionalElement(system, kAXFocusedApplicationAttribute) else { return false }
        try sameProcess(focusedApp)
        guard CFEqual(focusedApp, app),
              let focusedWindow = try optionalElement(focusedApp, kAXFocusedWindowAttribute) else { return false }
        return CFEqual(focusedWindow, sheet)
    }

    private func modalState(_ element: AXUIElement) throws -> Bool? {
        guard let raw = try optionalAttribute(element, kAXModalAttribute) else { return nil }
        guard CFGetTypeID(raw) == CFBooleanGetTypeID(), let value = raw as? NSNumber else {
            throw NativeModalReadError.unavailable
        }
        return value.boolValue
    }

    private func isNonModal(_ element: AXUIElement) throws -> Bool {
        guard let value = try modalState(element) else { return true }
        return !value
    }

    private func children(_ owner: AXUIElement, role: String, maximum: Int) throws -> [AXUIElement] {
        try prepare(owner)
        var count = 0
        let result = AXUIElementGetAttributeValueCount(owner, kAXChildrenAttribute as CFString, &count)
        guard monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
        if result == .attributeUnsupported || result == .noValue {
            let leaves: Set<String> = [kAXButtonRole, kAXPopUpButtonRole, kAXMenuItemRole,
                kAXStaticTextRole, "AXImage", "AXTextField", "AXTextArea", "AXCheckBox",
                "AXRadioButton", "AXLink"]
            guard leaves.contains(role) else { throw NativeModalReadError.unavailable }
            return []
        }
        guard result == .success, count >= 0, count <= maximum,
              monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
        if count == 0 { return [] }
        try prepare(owner)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(owner, kAXChildrenAttribute as CFString, 0, count, &raw) == .success,
              let raw, let values = raw as? [AXUIElement], values.count == count,
              values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !containsDuplicate(values), monotonicMS() < deadline else {
            throw NativeModalReadError.unavailable
        }
        for value in values { try sameProcess(value) }
        return values
    }

    private func list(_ owner: AXUIElement, _ attributeName: String, limit: Int) throws -> [AXUIElement] {
        try prepare(owner)
        var count = 0
        guard AXUIElementGetAttributeValueCount(owner, attributeName as CFString, &count) == .success,
              count >= 0, count <= limit, monotonicMS() < deadline else {
            throw NativeModalReadError.unavailable
        }
        if count == 0 { return [] }
        try prepare(owner)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(owner, attributeName as CFString, 0, count, &raw) == .success,
              let raw, let values = raw as? [AXUIElement], values.count == count,
              values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !containsDuplicate(values), monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
        for value in values { try sameProcess(value) }
        return values
    }

    private func containsDuplicate(_ elements: [AXUIElement]) -> Bool {
        elements.enumerated().contains { index, element in
            elements.prefix(index).contains(where: { CFEqual($0, element) })
        }
    }

    private func optionalElement(_ owner: AXUIElement, _ name: String) throws -> AXUIElement? {
        guard let value = try optionalAttribute(owner, name) else { return nil }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { throw NativeModalReadError.unavailable }
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    private func element(_ owner: AXUIElement, _ name: String) throws -> AXUIElement {
        guard let value = try optionalElement(owner, name) else { throw NativeModalReadError.unavailable }
        return value
    }

    private func optionalAttribute(_ owner: AXUIElement, _ name: String) throws -> CFTypeRef? {
        try prepare(owner)
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(owner, name as CFString, &value)
        guard monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
        if result == .attributeUnsupported || result == .noValue {
            guard value == nil else { throw NativeModalReadError.unavailable }
            return nil
        }
        guard result == .success, let value else { throw NativeModalReadError.unavailable }
        return value
    }

    private func strictBoolean(_ element: AXUIElement, _ name: String) throws -> Bool? {
        guard let value = try optionalAttribute(element, name) else { return nil }
        guard CFGetTypeID(value) == CFBooleanGetTypeID(), let number = value as? NSNumber else {
            throw NativeModalReadError.unavailable
        }
        return number.boolValue
    }

    private func text(_ element: AXUIElement, _ name: String, max: Int) throws -> String {
        guard let value = try optionalAttribute(element, name), CFGetTypeID(value) == CFStringGetTypeID(),
              let string = value as? String, safeText(string, max) else { throw NativeModalReadError.unavailable }
        return string
    }

    private func optionalText(_ element: AXUIElement, _ name: String, max: Int) throws -> String? {
        guard let value = try optionalAttribute(element, name) else { return nil }
        guard CFGetTypeID(value) == CFStringGetTypeID(), let string = value as? String,
              safeText(string, max) else { throw NativeModalReadError.unavailable }
        return string
    }

    private func safeText(_ text: String, _ max: Int) -> Bool {
        text.utf8.count <= max && !text.unicodeScalars.contains {
            $0.properties.generalCategory == .control
        }
    }

    private func readFrame(_ element: AXUIElement) throws -> HitRect? {
        guard let position = try optionalAttribute(element, kAXPositionAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(),
              let size = try optionalAttribute(element, kAXSizeAttribute),
              CFGetTypeID(size) == AXValueGetTypeID() else { throw NativeModalReadError.unavailable }
        var point = CGPoint.zero, dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { throw NativeModalReadError.unavailable }
        let frame = HitRect(CGRect(origin: point, size: dimensions))
        guard frame.valid else { throw NativeModalReadError.unavailable }
        return frame
    }

    private func prepare(_ element: AXUIElement) throws {
        let now = monotonicMS()
        guard now < deadline,
              AXUIElementSetMessagingTimeout(element, Float(min(25, deadline - now)) / 1000) == .success,
              monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
        try sameProcess(element)
    }

    private func sameProcess(_ element: AXUIElement) throws {
        var owner: pid_t = 0
        guard monotonicMS() < deadline, AXUIElementGetPid(element, &owner) == .success,
              owner == pid, monotonicMS() < deadline else { throw NativeModalReadError.unavailable }
    }

    private func modalContains(_ outer: HitRect, _ inner: HitRect) -> Bool {
        outer.valid && inner.valid && inner.x >= outer.x && inner.y >= outer.y
            && inner.x + inner.width <= outer.x + outer.width
            && inner.y + inner.height <= outer.y + outer.height
    }

    private func deviceFingerprint(_ binding: NativeBindingFingerprint) -> NativeDeviceContextFingerprint? {
        guard binding.valid, binding.scroll_container == nil else { return nil }
        // The native binding reader terminates at AXSheet. This MODAL-only
        // projection restores its already-proven AXWindow parent role, after
        // read() verified the exact sheet→parent relationship.
        guard binding.ancestor_roles.first == kAXSheetRole else { return nil }
        var ancestors = binding.ancestor_roles
        ancestors.insert(kAXWindowRole, at: 0)
        return NativeDeviceContextFingerprint(app: binding.app, app_pid: binding.app_pid,
            window_id: binding.window_id, ancestor_roles: ancestors,
            group: binding.group, role: binding.role, subrole: binding.subrole,
            label: binding.label, sibling_index: binding.sibling_index, frame: binding.frame)
    }

    private static func expectedProcessStamp(_ scope: NativeModalBindingScope?) -> DeviceProcessStamp? {
        guard let scope else { return nil }
        switch scope {
        case .button: return nil
        case .categoryOpener(let anchor, _): return anchor.process.stamp
        case .categoryChoice(let context, _): return context.opener.process.stamp
        }
    }

    private static func windowNumber(_ id: String) -> UInt32? {
        guard id.hasPrefix("window-"), let value = UInt32(id.dropFirst("window-".count)),
              value > 0, id == "window-\(value)" else { return nil }
        return value
    }
}
