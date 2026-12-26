import AppKit
import ApplicationServices
import CoreFoundation
import CoreGraphics

private enum NativeRowRevisitNavigationReadError: Error {
    case unavailable
}

struct NativeRowRevisitNavigationExecutionPin: Sendable, Equatable {
    let scope: NativeRowRevisitNavigationScope
    let processStamp: DeviceProcessStamp

    init?(scope: NativeRowRevisitNavigationScope, processStamp: DeviceProcessStamp) {
        guard scope.valid, processStamp.seconds > 0, processStamp.micros < 1_000_000 else { return nil }
        self.scope = scope
        self.processStamp = processStamp
    }
}

/// Worker-local references and value facts for one current LIST-01 page pair.
/// No Source row or table subtree is read by this route.
struct NativeRowRevisitNavigationSnapshot {
    let context: NativeDeviceContextRowRevisitNavigationV1
    let processStamp: DeviceProcessStamp
    let targetFingerprint: NativeBindingFingerprint
    let application: AXUIElement
    let window: AXUIElement
    let target: AXUIElement
    let applicationWindows: [AXUIElement]
    let directChildren: [AXUIElement]
    let focusedApplication: AXUIElement
    let focusedWindow: AXUIElement

    func sameWorkerGraph(as other: NativeRowRevisitNavigationSnapshot) -> Bool {
        func same(_ left: [AXUIElement], _ right: [AXUIElement]) -> Bool {
            left.count == right.count && zip(left, right).allSatisfy { CFEqual($0.0, $0.1) }
        }
        return context == other.context && processStamp == other.processStamp
            && targetFingerprint == other.targetFingerprint
            && CFEqual(application, other.application) && CFEqual(window, other.window)
            && CFEqual(target, other.target)
            && CFEqual(focusedApplication, other.focusedApplication)
            && CFEqual(focusedWindow, other.focusedWindow)
            && same(applicationWindows, other.applicationWindows)
            && same(directChildren, other.directChildren)
    }
}

/// Rebinds a fixed LIST-01 page transition from a complete bounded census of
/// the current normal AXWindow's direct children. The Away page never causes a
/// row-table traversal; only the exact radio target and this direct-child list
/// are inspected.
final class NativeRowRevisitNavigationReader {
    private let request: NativeProbe
    private let expected: NativeDeviceContextRowRevisitNavigationV1
    private let scope: NativeRowRevisitNavigationScope
    private let pin: NativeRowRevisitNavigationExecutionPin
    private let deadlineMS: UInt64
    private let pid: Int32
    private let windowNumber: UInt32

    init?(request: NativeProbe, pin: NativeRowRevisitNavigationExecutionPin,
          deadlineMS: UInt64) {
        guard request.validRowRevisitNavigationRequest,
              case .rowRevisitNavigationV1(let scope) = request.current_proof.continuity.scope,
              let expected = request.context_witness.rowRevisitNavigation,
              scope == pin.scope, expected.valid(for: scope),
              expected.source.process.stamp == pin.processStamp,
              let pid = Int32(exactly: expected.app.pid), pid > 0,
              let windowNumber = Self.windowNumber(expected.window.window_id),
              request.original_proof.fingerprint.app_pid == expected.app.pid,
              request.original_proof.fingerprint.app == expected.app.bundle_id,
              request.original_proof.fingerprint.window_id == expected.window.window_id else { return nil }
        self.request = request
        self.expected = expected
        self.scope = scope
        self.pin = pin
        self.deadlineMS = deadlineMS
        self.pid = pid
        self.windowNumber = windowNumber
    }

    func read() -> NativeRowRevisitNavigationSnapshot? {
        guard monotonicMS() < deadlineMS, AXIsProcessTrusted(),
              let runningApp = NSRunningApplication(processIdentifier: pid),
              !runningApp.isTerminated, runningApp.isActive,
              runningApp.bundleIdentifier == expected.app.bundle_id,
              let frontmost = NSWorkspace.shared.frontmostApplication,
              frontmost.processIdentifier == pid,
              frontmost.bundleIdentifier == expected.app.bundle_id, frontmost.isActive,
              DeviceProcessStamp.read(pid) == pin.processStamp else { return nil }

        do {
            let application = AXUIElementCreateApplication(pid)
            try prepare(application)
            guard try text(application, kAXRoleAttribute, maximum: 64) == kAXApplicationRole else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }
            let applicationWindows = try list(application, kAXWindowsAttribute, maximum: 32)
            guard !applicationWindows.isEmpty,
                  expected.window.window_id == "window-\(windowNumber)" else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }
            var matchingWindows: [AXUIElement] = []
            for candidate in applicationWindows {
                guard try text(candidate, kAXRoleAttribute, maximum: 64) == kAXWindowRole,
                      try optionalText(candidate, kAXSubroleAttribute, maximum: 128) == kAXStandardWindowSubrole,
                      try frame(candidate)?.matches(expected.window.frame) == true else { continue }
                matchingWindows.append(candidate)
            }
            guard matchingWindows.count == 1, let window = matchingWindows.first else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }

            let rootTitle = try optionalText(window, kAXTitleAttribute, maximum: 512)
            let rootDescription = try optionalText(window, kAXDescriptionAttribute, maximum: 512)
            guard expected.window.title == nil,
                  bindingLabel(rootTitle ?? rootDescription ?? "") == expected.root.label,
                  try text(window, kAXRoleAttribute, maximum: 64) == kAXWindowRole,
                  try optionalText(window, kAXSubroleAttribute, maximum: 128) == kAXStandardWindowSubrole,
                  try strictBoolean(window, kAXModalAttribute) == false,
                  try strictBoolean(window, kAXFocusedAttribute) == true,
                  let rootFrame = try frame(window), rootFrame.matches(expected.window.frame) else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }
            let focus = try focusedWindow(application: application, expected: window)
            guard try activeCGWindowMatches(frame: rootFrame) else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }

            let directChildren = try readDirectChildren(of: window)
            let childFacts = try directChildren.map(readChildFact)
            guard childFacts.count == Int(expected.children.count),
                  childFacts == expected.children,
                  childFacts.filter({ $0.object.role == kAXRadioButtonRole }).count == 2,
                  Int(expected.target_child_index) < directChildren.count,
                  let expectedTarget = expected.target else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }
            let target = directChildren[Int(expected.target_child_index)]
            let targetFact = childFacts[Int(expected.target_child_index)]
            guard targetFact == expectedTarget,
                  CFEqual(try element(target, kAXParentAttribute), window) else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }

            let bindingReader = NativeBindingReader(pid: pid,
                bundle: expected.app.bundle_id, windowID: windowNumber,
                window: window, deadline: deadlineMS, allowedRoles: [kAXRadioButtonRole])
            guard let targetFingerprint = bindingReader.read(target),
                  targetFingerprint == request.original_proof.fingerprint else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }
            guard DeviceProcessStamp.read(pid) == pin.processStamp,
                  monotonicMS() < deadlineMS else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }

            let current = NativeDeviceContextRowRevisitNavigationV1(
                transition: expected.transition, app: expected.app,
                window: NativeDeviceContextWindow(window_id: expected.window.window_id,
                    title: nil, frame: expected.window.frame, kind: .window, modal: false,
                    owner_bundle_id: expected.app.bundle_id),
                root: NativeDeviceContextObject(role: kAXWindowRole,
                    subrole: kAXStandardWindowSubrole, label: bindingLabel(rootTitle ?? rootDescription ?? ""),
                    frame: expected.root.frame),
                source: expected.source, children: childFacts,
                target_child_index: expected.target_child_index)
            guard current.valid(for: scope),
                  try isStillCurrent(application: application, window: window,
                      applicationWindows: applicationWindows, directChildren: directChildren,
                      focusedApplication: focus.application, expectedFocusedWindow: focus.window,
                      rootFrame: rootFrame),
                  DeviceProcessStamp.read(pid) == pin.processStamp else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }

            return NativeRowRevisitNavigationSnapshot(context: current,
                processStamp: pin.processStamp, targetFingerprint: targetFingerprint,
                application: application, window: window, target: target,
                applicationWindows: applicationWindows, directChildren: directChildren,
                focusedApplication: focus.application, focusedWindow: focus.window)
        } catch {
            return nil
        }
    }

    func revalidate(_ original: NativeRowRevisitNavigationSnapshot)
        -> NativeRowRevisitNavigationSnapshot? {
        guard let current = read(), original.sameWorkerGraph(as: current) else { return nil }
        return current
    }

    func pressActionIsAvailable(on target: AXUIElement) -> Bool {
        do {
            try prepare(target)
            var raw: CFArray?
            guard AXUIElementCopyActionNames(target, &raw) == .success,
                  monotonicMS() < deadlineMS,
                  let actions = raw as? [String], actions.count <= 32,
                  Set(actions).count == actions.count,
                  actions.contains(kAXPressAction as String) else { return false }
            return true
        } catch { return false }
    }

    private func readDirectChildren(of window: AXUIElement) throws -> [AXUIElement] {
        try prepare(window)
        var count = 0
        guard AXUIElementGetAttributeValueCount(window, kAXChildrenAttribute as CFString, &count) == .success,
              (2...64).contains(count), monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        try prepare(window)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(window, kAXChildrenAttribute as CFString,
                0, count, &raw) == .success,
              let raw, let children = raw as? [AXUIElement], children.count == count,
              children.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !hasDuplicates(children), monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        for child in children {
            try prepare(child)
            guard CFEqual(try element(child, kAXParentAttribute), window) else {
                throw NativeRowRevisitNavigationReadError.unavailable
            }
        }
        try prepare(window)
        var afterCount = 0
        guard AXUIElementGetAttributeValueCount(window, kAXChildrenAttribute as CFString,
                &afterCount) == .success,
              afterCount == count, monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        return children
    }

    private func readChildFact(_ child: AXUIElement) throws -> NativeDeviceContextRowRevisitChild {
        try prepare(child)
        guard let role = try optionalText(child, kAXRoleAttribute, maximum: 64) else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        let subrole = try optionalText(child, kAXSubroleAttribute, maximum: 128)
        guard let frame = try frame(child), inside(frame, expected.window.frame) else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        // Match Source's privacy classification. This fixture has no registered
        // text policy, so all text-entry roles are sensitive by default.
        let secure = role == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole
            || [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role)
        let isRadio = role == kAXRadioButtonRole
        let title: String?
        let description: String?
        if secure {
            title = nil
            description = nil
        } else {
            title = try optionalText(child, kAXTitleAttribute, maximum: 512)
            description = try optionalText(child, kAXDescriptionAttribute, maximum: 512)
        }
        let enabled: Bool?
        let selected: Bool?
        if isRadio {
            enabled = try strictBoolean(child, kAXEnabledAttribute)
            selected = try selectedBoolean(child, role: role, secure: secure)
        } else {
            enabled = nil
            selected = nil
        }
        let hasScroll = hasScrollState(role: role, secure: secure)
        let pressAction = try hasPressAction(child, secure: secure)
        return NativeDeviceContextRowRevisitChild(
            object: NativeDeviceContextObject(role: role, subrole: subrole,
                label: bindingLabel(title ?? description ?? ""), frame: frame), secure: secure,
            enabled: enabled, in_view: intersects(frame, expected.window.frame), group: nil,
            has_scroll: hasScroll, selected: selected, press_action: pressAction)
    }

    private func hasPressAction(_ child: AXUIElement, secure: Bool) throws -> Bool {
        guard !secure else { return false }
        try prepare(child)
        var raw: CFArray?
        let result = AXUIElementCopyActionNames(child, &raw)
        guard monotonicMS() < deadlineMS else { throw NativeRowRevisitNavigationReadError.unavailable }
        if result == .attributeUnsupported || result == .notImplemented || result == .noValue { return false }
        guard result == .success, let actions = raw as? [String], actions.count <= 32,
              Set(actions).count == actions.count,
              actions.allSatisfy({ $0.utf8.count <= 64 && !$0.unicodeScalars.contains { $0.properties.generalCategory == .control } }) else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        return actions.contains(kAXPressAction as String)
    }

    private func selectedBoolean(_ child: AXUIElement, role: String, secure: Bool) throws -> Bool? {
        guard !secure, let raw = try attribute(child, kAXValueAttribute) else { return nil }
        if CFGetTypeID(raw) == CFBooleanGetTypeID(), let value = raw as? NSNumber {
            return value.boolValue
        }
        guard [kAXRadioButtonRole, kAXCheckBoxRole].contains(role),
              CFGetTypeID(raw) == CFNumberGetTypeID(), let value = raw as? NSNumber,
              value.doubleValue == 0 || value.doubleValue == 1 else { return nil }
        return value.doubleValue == 1
    }

    /// Mirrors Source's bounded direct-child summary: AXScrollArea is itself
    /// an observed scroll capability, while no descendants are inspected.
    private func hasScrollState(role: String, secure: Bool) -> Bool {
        guard !secure else { return false }
        return role == kAXScrollAreaRole
    }

    private func focusedWindow(application: AXUIElement, expected window: AXUIElement)
        throws -> (application: AXUIElement, window: AXUIElement) {
        let system = AXUIElementCreateSystemWide()
        try prepareMessaging(system)
        var focusedValue: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(system, kAXFocusedApplicationAttribute as CFString,
            &focusedValue)
        guard result == .success, let focusedValue,
              CFGetTypeID(focusedValue) == AXUIElementGetTypeID(),
              monotonicMS() < deadlineMS else { throw NativeRowRevisitNavigationReadError.unavailable }
        let focusedApp = unsafeDowncast(focusedValue, to: AXUIElement.self)
        try prepare(focusedApp)
        var focusedPID: pid_t = 0
        guard AXUIElementGetPid(focusedApp, &focusedPID) == .success,
              focusedPID == pid, monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        let focusedWindow = try element(focusedApp, kAXFocusedWindowAttribute)
        guard CFEqual(focusedWindow, window), monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        return (focusedApp, focusedWindow)
    }

    private func isStillCurrent(application: AXUIElement, window: AXUIElement,
                                 applicationWindows: [AXUIElement], directChildren: [AXUIElement],
                                 focusedApplication: AXUIElement, expectedFocusedWindow: AXUIElement,
                                 rootFrame: HitRect) throws -> Bool {
        let currentRootTitle = try optionalText(window, kAXTitleAttribute, maximum: 512)
        let currentRootDescription = try optionalText(window, kAXDescriptionAttribute, maximum: 512)
        let currentWindows = try list(application, kAXWindowsAttribute, maximum: 32)
        guard sameReferences(applicationWindows, currentWindows),
              currentWindows.filter({ CFEqual($0, window) }).count == 1,
              sameReferences(directChildren, try readDirectChildren(of: window)),
              CFEqual(try element(application, kAXFocusedWindowAttribute), window),
              let currentFocus = try? focusedWindow(application: application, expected: window),
              CFEqual(currentFocus.application, focusedApplication),
              CFEqual(currentFocus.window, expectedFocusedWindow),
              bindingLabel(currentRootTitle ?? currentRootDescription ?? "") == expected.root.label,
              try text(window, kAXRoleAttribute, maximum: 64) == kAXWindowRole,
              try optionalText(window, kAXSubroleAttribute, maximum: 128) == kAXStandardWindowSubrole,
              try frame(window)?.matches(rootFrame) == true,
              try strictBoolean(window, kAXModalAttribute) == false,
              try activeCGWindowMatches(frame: rootFrame),
              let runningApp = NSRunningApplication(processIdentifier: pid),
              !runningApp.isTerminated, runningApp.isActive,
              runningApp.bundleIdentifier == expected.app.bundle_id,
              let frontmost = NSWorkspace.shared.frontmostApplication,
              frontmost.processIdentifier == pid, frontmost.isActive,
              frontmost.bundleIdentifier == expected.app.bundle_id else { return false }
        return true
    }

    private func list(_ owner: AXUIElement, _ attribute: String, maximum: Int) throws -> [AXUIElement] {
        try prepare(owner)
        var count = 0
        guard AXUIElementGetAttributeValueCount(owner, attribute as CFString, &count) == .success,
              (1...maximum).contains(count), monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        try prepare(owner)
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(owner, attribute as CFString, 0, count, &raw) == .success,
              let raw, let values = raw as? [AXUIElement], values.count == count,
              values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              !hasDuplicates(values), monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        for value in values { try sameProcess(value) }
        return values
    }

    private func activeCGWindowMatches(frame: HitRect) throws -> Bool {
        guard monotonicMS() < deadlineMS,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                  kCGNullWindowID) as? [[String: Any]], windows.count <= 4096 else { return false }
        guard !windows.contains(where: {
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
                && ($0[kCGWindowLayer as String] as? NSNumber)?.int32Value == 101
                && (($0[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0
        }) else { return false }
        let matchingIndices = windows.enumerated().compactMap { index, raw -> Int? in
            guard (raw[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  (raw[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowNumber,
                  (raw[kCGWindowLayer as String] as? NSNumber)?.int32Value == 0,
                  let bounds = raw[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  HitRect(rect).matches(frame) else { return nil }
            return index
        }
        guard matchingIndices.count == 1, let targetIndex = matchingIndices.first else { return false }
        let ownerWindowAboveTarget = windows.prefix(targetIndex).contains { raw in
            (raw[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
                && (raw[kCGWindowLayer as String] as? NSNumber)?.int32Value == 0
                && (raw[kCGWindowNumber as String] as? NSNumber)?.uint32Value != windowNumber
        }
        return !ownerWindowAboveTarget && monotonicMS() < deadlineMS
    }

    private func frame(_ element: AXUIElement) throws -> HitRect? {
        guard let rawPosition = try attribute(element, kAXPositionAttribute),
              CFGetTypeID(rawPosition) == AXValueGetTypeID(),
              let rawSize = try attribute(element, kAXSizeAttribute),
              CFGetTypeID(rawSize) == AXValueGetTypeID() else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        var point = CGPoint.zero, size = CGSize.zero
        guard AXValueGetValue(rawPosition as! AXValue, .cgPoint, &point),
              AXValueGetValue(rawSize as! AXValue, .cgSize, &size) else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        let rect = HitRect(CGRect(origin: point, size: size))
        guard rect.valid else { throw NativeRowRevisitNavigationReadError.unavailable }
        return rect
    }

    private func element(_ owner: AXUIElement, _ key: String) throws -> AXUIElement {
        guard let raw = try attribute(owner, key), CFGetTypeID(raw) == AXUIElementGetTypeID() else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        return unsafeDowncast(raw, to: AXUIElement.self)
    }

    private func attribute(_ owner: AXUIElement, _ key: String) throws -> CFTypeRef? {
        try prepare(owner)
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(owner, key as CFString, &value)
        guard monotonicMS() < deadlineMS else { throw NativeRowRevisitNavigationReadError.unavailable }
        if result == .attributeUnsupported || result == .noValue {
            guard value == nil else { throw NativeRowRevisitNavigationReadError.unavailable }
            return nil
        }
        guard result == .success, let value else { throw NativeRowRevisitNavigationReadError.unavailable }
        return value
    }

    private func optionalText(_ owner: AXUIElement, _ key: String, maximum: Int) throws -> String? {
        guard let raw = try attribute(owner, key) else { return nil }
        guard CFGetTypeID(raw) == CFStringGetTypeID(), let value = raw as? String,
              value.utf8.count <= maximum,
              !value.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        return value
    }

    private func text(_ owner: AXUIElement, _ key: String, maximum: Int) throws -> String {
        guard let value = try optionalText(owner, key, maximum: maximum) else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        return value
    }

    private func strictBoolean(_ owner: AXUIElement, _ key: String) throws -> Bool? {
        guard let raw = try attribute(owner, key) else { return nil }
        guard CFGetTypeID(raw) == CFBooleanGetTypeID(), let number = raw as? NSNumber else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
        return number.boolValue
    }

    private func prepare(_ element: AXUIElement) throws {
        let now = monotonicMS()
        guard now < deadlineMS,
              AXUIElementSetMessagingTimeout(element, Float(min(25, deadlineMS - now)) / 1000) == .success,
              monotonicMS() < deadlineMS else { throw NativeRowRevisitNavigationReadError.unavailable }
        try sameProcess(element)
    }

    private func prepareMessaging(_ element: AXUIElement) throws {
        let now = monotonicMS()
        guard now < deadlineMS,
              AXUIElementSetMessagingTimeout(element, Float(min(25, deadlineMS - now)) / 1000) == .success,
              monotonicMS() < deadlineMS else { throw NativeRowRevisitNavigationReadError.unavailable }
    }

    private func sameProcess(_ element: AXUIElement) throws {
        var owner: pid_t = 0
        guard monotonicMS() < deadlineMS,
              AXUIElementGetPid(element, &owner) == .success,
              owner == pid, monotonicMS() < deadlineMS else {
            throw NativeRowRevisitNavigationReadError.unavailable
        }
    }

    private func hasDuplicates(_ elements: [AXUIElement]) -> Bool {
        elements.enumerated().contains { index, element in
            elements.prefix(index).contains(where: { CFEqual($0, element) })
        }
    }

    private func sameReferences(_ left: [AXUIElement], _ right: [AXUIElement]) -> Bool {
        left.count == right.count && zip(left, right).allSatisfy { CFEqual($0.0, $0.1) }
    }

    private func inside(_ inner: HitRect, _ outer: HitRect) -> Bool {
        inner.valid && outer.valid && inner.x >= outer.x && inner.y >= outer.y
            && inner.x + inner.width <= outer.x + outer.width
            && inner.y + inner.height <= outer.y + outer.height
    }

    /// Uses Source's half-open overlap rule; touching an edge is not visible.
    private func intersects(_ inner: HitRect, _ outer: HitRect) -> Bool {
        inner.valid && outer.valid && inner.x < outer.x + outer.width
            && outer.x < inner.x + inner.width
            && inner.y < outer.y + outer.height
            && outer.y < inner.y + inner.height
    }

    private static func windowNumber(_ value: String) -> UInt32? {
        guard value.hasPrefix("window-"),
              let number = UInt32(value.dropFirst("window-".count)), number > 0,
              value == "window-\(number)" else { return nil }
        return number
    }
}
