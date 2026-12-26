import Foundation
import ApplicationServices

enum NativeRowRevisitTransition: String, Codable, Sendable, Equatable {
    case homeToAway = "home_to_away"
    case awayToHome = "away_to_home"
}

/// Frozen public LIST-01 authorization. No Source AX reference is transported
/// to the worker, and a return transition still needs its completed-away ledger.
struct NativeRowRevisitNavigationScope: Codable, Sendable, Equatable {
    let profile_id: String
    let target: NativeDeviceContextRowTargetSpec
    let transition: NativeRowRevisitTransition

    private enum CodingKeys: String, CodingKey { case profile_id, target, transition }

    init(profile_id: String, target: NativeDeviceContextRowTargetSpec,
         transition: NativeRowRevisitTransition) {
        self.profile_id = profile_id
        self.target = target
        self.transition = transition
    }

    init(from decoder: Decoder) throws {
        try requireRowRevisitKeys(decoder, exactly: ["profile_id", "target", "transition"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try requireRowRevisitTargetKeys(values.superDecoder(forKey: .target))
        profile_id = try values.decode(String.self, forKey: .profile_id)
        target = try values.decode(NativeDeviceContextRowTargetSpec.self, forKey: .target)
        transition = try values.decode(NativeRowRevisitTransition.self, forKey: .transition)
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(profile_id, forKey: .profile_id)
        try values.encode(target, forKey: .target)
        try values.encode(transition, forKey: .transition)
    }

    var chinese: Bool { profile_id == "list01-saved-views-zh-v1" }
    var homeLabel: String { chinese ? "设置" : "Settings" }
    var awayLabel: String { chinese ? "概览" : "Overview" }

    var valid: Bool {
        guard ["list01-saved-views-en-v1", "list01-saved-views-zh-v1"].contains(profile_id),
              target.valid,
              target.table_scope.scroll_path.count == 2,
              target.table_scope.scroll_path[0].label == (chinese ? "偏好设置内容" : "Preferences content"),
              target.table_scope.scroll_path[1].label == (chinese ? "已保存视图" : "Saved views"),
              target.table_scope.column_headers == [chinese ? "条目" : "Entry"],
              target.conditions.count == 1,
              target.conditions[0].column_name == (chinese ? "条目" : "Entry"),
              case .text(let value) = target.conditions[0].value else { return false }
        return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

struct NativeDeviceContextRowRevisitChild: Codable, Sendable, Equatable {
    let object: NativeDeviceContextObject
    let secure: Bool
    let enabled: Bool?
    let in_view: Bool
    let group: String?
    let has_scroll: Bool
    let selected: Bool?
    let press_action: Bool

    private enum CodingKeys: String, CodingKey {
        case object, secure, enabled, in_view, group, has_scroll, selected, press_action
    }

    init(object: NativeDeviceContextObject, secure: Bool, enabled: Bool?, in_view: Bool,
         group: String?, has_scroll: Bool, selected: Bool?, press_action: Bool) {
        self.object = object
        self.secure = secure
        self.enabled = enabled
        self.in_view = in_view
        self.group = group
        self.has_scroll = has_scroll
        self.selected = selected
        self.press_action = press_action
    }

    init(from decoder: Decoder) throws {
        try requireRowRevisitKeys(decoder, exactly: ["object", "secure", "enabled", "in_view", "group",
            "has_scroll", "selected", "press_action"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try requireRowRevisitObjectKeys(values.superDecoder(forKey: .object))
        object = try values.decode(NativeDeviceContextObject.self, forKey: .object)
        secure = try values.decode(Bool.self, forKey: .secure)
        enabled = try values.decodeIfPresent(Bool.self, forKey: .enabled)
        in_view = try values.decode(Bool.self, forKey: .in_view)
        group = try values.decodeIfPresent(String.self, forKey: .group)
        has_scroll = try values.decode(Bool.self, forKey: .has_scroll)
        selected = try values.decodeIfPresent(Bool.self, forKey: .selected)
        press_action = try values.decode(Bool.self, forKey: .press_action)
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(object, forKey: .object)
        try values.encode(secure, forKey: .secure)
        try values.encode(enabled, forKey: .enabled)
        try values.encode(in_view, forKey: .in_view)
        try values.encode(group, forKey: .group)
        try values.encode(has_scroll, forKey: .has_scroll)
        try values.encode(selected, forKey: .selected)
        try values.encode(press_action, forKey: .press_action)
    }

    var valid: Bool {
        !secure && !object.role.isEmpty && object.role.utf8.count <= 64
            && !object.role.unicodeScalars.contains { $0.properties.generalCategory == .control }
            && (object.subrole.map({ !$0.isEmpty && $0.utf8.count <= 128 }) ?? true)
            && (object.subrole.map({ !$0.unicodeScalars.contains { $0.properties.generalCategory == .control } }) ?? true)
            && object.label.utf8.count <= 256
            && !object.label.unicodeScalars.contains { $0.properties.generalCategory == .control }
            && bindingLabel(object.label) == object.label && object.frame.valid
            && (group.map({ $0.utf8.count <= 256 && bindingLabel($0) == $0
                && !$0.unicodeScalars.contains { $0.properties.generalCategory == .control } }) ?? true)
    }
}

/// Complete direct-window-child facts for a single navigation press. Table
/// descendants are deliberately absent; Home table verification is Host-owned.
struct NativeDeviceContextRowRevisitNavigationV1: Codable, Sendable, Equatable {
    let transition: NativeRowRevisitTransition
    let app: NativeDeviceContextApp
    let window: NativeDeviceContextWindow
    let root: NativeDeviceContextObject
    let source: NativeDeviceSourceWindowContext
    let children: [NativeDeviceContextRowRevisitChild]
    let target_child_index: UInt8

    private enum CodingKeys: String, CodingKey {
        case transition, app, window, root, source, children, target_child_index
    }

    init(transition: NativeRowRevisitTransition, app: NativeDeviceContextApp,
         window: NativeDeviceContextWindow, root: NativeDeviceContextObject,
         source: NativeDeviceSourceWindowContext, children: [NativeDeviceContextRowRevisitChild],
         target_child_index: UInt8) {
        self.transition = transition
        self.app = app
        self.window = window
        self.root = root
        self.source = source
        self.children = children
        self.target_child_index = target_child_index
    }

    init(from decoder: Decoder) throws {
        try requireRowRevisitKeys(decoder, exactly: ["transition", "app", "window", "root", "source",
            "children", "target_child_index"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try requireRowRevisitKeys(values.superDecoder(forKey: .app), exactly: ["bundle_id", "pid"])
        try requireRowRevisitWindowKeys(values.superDecoder(forKey: .window))
        try requireRowRevisitObjectKeys(values.superDecoder(forKey: .root))
        try requireRowRevisitSourceKeys(values.superDecoder(forKey: .source))
        transition = try values.decode(NativeRowRevisitTransition.self, forKey: .transition)
        app = try values.decode(NativeDeviceContextApp.self, forKey: .app)
        window = try values.decode(NativeDeviceContextWindow.self, forKey: .window)
        root = try values.decode(NativeDeviceContextObject.self, forKey: .root)
        source = try values.decode(NativeDeviceSourceWindowContext.self, forKey: .source)
        children = try values.decode([NativeDeviceContextRowRevisitChild].self, forKey: .children)
        target_child_index = try values.decode(UInt8.self, forKey: .target_child_index)
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(transition, forKey: .transition)
        try values.encode(app, forKey: .app)
        try values.encode(window, forKey: .window)
        try values.encode(root, forKey: .root)
        try values.encode(source, forKey: .source)
        try values.encode(children, forKey: .children)
        try values.encode(target_child_index, forKey: .target_child_index)
    }

    static let maximumSerializedBytes = 4_096

    var validShape: Bool {
        app.pid > 0 && app.pid <= UInt32(Int32.max)
            && nativeID(app.bundle_id)
            && Self.canonicalWindowID(window.window_id)
            && window.kind == .window && !window.modal
            && window.title == nil && window.owner_bundle_id == app.bundle_id
            && window.frame.valid
            && root.role == kAXWindowRole && root.subrole == kAXStandardWindowSubrole
            && root.label.utf8.count <= 256 && bindingLabel(root.label) == root.label
            && !root.label.unicodeScalars.contains { $0.properties.generalCategory == .control }
            && root.frame == window.frame
            && source.valid && source.process.pid == app.pid
            && source.origin_window_id == window.window_id
            && source.origin_window_frame == window.frame
            && app.bundle_id == "com.lingxi.computer-user.mvp-fixture"
            && source.verified_source_sequence > 0 && source.verified_observed_ms > 0
            && source.verified_observed_ms <= 9_007_199_254_740_991
            && (2...64).contains(children.count)
            && Int(target_child_index) < children.count
            && children.allSatisfy(\.valid)
            && children.allSatisfy({ Self.inside($0.object.frame, window.frame) })
            && children.filter({ $0.object.role == kAXRadioButtonRole }).count == 2
            && children.allSatisfy({
                $0.object.role == kAXRadioButtonRole || ($0.enabled == nil && $0.selected == nil)
            })
            && serializedSizeWithinLimit
    }

    func valid(for scope: NativeRowRevisitNavigationScope) -> Bool {
        guard validShape, scope.valid, transition == scope.transition else { return false }
        let home = children.enumerated().filter {
            $0.element.object.role == kAXRadioButtonRole
                && $0.element.object.label == bindingLabel(scope.homeLabel)
        }
        let away = children.enumerated().filter {
            $0.element.object.role == kAXRadioButtonRole
                && $0.element.object.label == bindingLabel(scope.awayLabel)
        }
        guard home.count == 1, away.count == 1,
              let h = home.first, let a = away.first,
              h.element.enabled == true, h.element.in_view, h.element.press_action,
              h.element.group == nil, !h.element.has_scroll,
              a.element.enabled == true, a.element.in_view, a.element.press_action,
              a.element.group == nil, !a.element.has_scroll,
              h.element.object.subrole == nil, a.element.object.subrole == nil else { return false }
        switch transition {
        case .homeToAway:
            return h.element.selected == true && a.element.selected == false
                && Int(target_child_index) == a.offset
        case .awayToHome:
            return h.element.selected == false && a.element.selected == true
                && Int(target_child_index) == h.offset
        }
    }

    var target: NativeDeviceContextRowRevisitChild? {
        guard Int(target_child_index) < children.count else { return nil }
        return children[Int(target_child_index)]
    }

    var serializedSizeWithinLimit: Bool {
        guard let data = try? JSONEncoder().encode(self) else { return false }
        return data.count <= Self.maximumSerializedBytes
    }

    private static func inside(_ inner: HitRect, _ outer: HitRect) -> Bool {
        inner.valid && outer.valid && inner.x >= outer.x && inner.y >= outer.y
            && inner.x + inner.width <= outer.x + outer.width
            && inner.y + inner.height <= outer.y + outer.height
    }

    private static func canonicalWindowID(_ value: String) -> Bool {
        guard value.hasPrefix("window-"),
              let number = UInt32(value.dropFirst("window-".count)), number > 0 else { return false }
        return value == "window-\(number)"
    }
}

private func requireRowRevisitKeys(_ decoder: Decoder, exactly names: Set<String>) throws {
    let container = try decoder.container(keyedBy: RowRevisitCodingKey.self)
    let actual = Set(container.allKeys.map(\.stringValue))
    guard actual == names else {
        throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
            debugDescription: "row revisit value contains missing or unexpected fields"))
    }
}

private func rowRevisitKey(_ name: String) -> RowRevisitCodingKey {
    RowRevisitCodingKey(stringValue: name)!
}

private func requireRowRevisitFrameKeys(_ decoder: Decoder) throws {
    try requireRowRevisitKeys(decoder, exactly: ["x", "y", "width", "height"])
}

private func requireRowRevisitObjectKeys(_ decoder: Decoder) throws {
    try requireRowRevisitKeys(decoder, exactly: ["role", "subrole", "label", "frame"])
    let values = try decoder.container(keyedBy: RowRevisitCodingKey.self)
    try requireRowRevisitFrameKeys(values.superDecoder(forKey: rowRevisitKey("frame")))
}

private func requireRowRevisitWindowKeys(_ decoder: Decoder) throws {
    try requireRowRevisitKeys(decoder, exactly: ["window_id", "title", "frame", "kind", "modal", "owner_bundle_id"])
    let values = try decoder.container(keyedBy: RowRevisitCodingKey.self)
    try requireRowRevisitFrameKeys(values.superDecoder(forKey: rowRevisitKey("frame")))
}

private func requireRowRevisitSourceKeys(_ decoder: Decoder) throws {
    try requireRowRevisitKeys(decoder, exactly: ["source_session_id", "session_epoch", "process",
        "origin_window_id", "origin_window_frame", "verified_source_sequence", "verified_observed_ms"])
    let values = try decoder.container(keyedBy: RowRevisitCodingKey.self)
    try requireRowRevisitKeys(values.superDecoder(forKey: rowRevisitKey("process")),
        exactly: ["pid", "start_seconds", "start_micros"])
    try requireRowRevisitFrameKeys(values.superDecoder(forKey: rowRevisitKey("origin_window_frame")))
}

private func requireRowRevisitTargetKeys(_ decoder: Decoder) throws {
    try requireRowRevisitKeys(decoder, exactly: ["table_scope", "conditions"])
    let target = try decoder.container(keyedBy: RowRevisitCodingKey.self)
    let tableDecoder = try target.superDecoder(forKey: rowRevisitKey("table_scope"))
    try requireRowRevisitKeys(tableDecoder, exactly: ["scroll_path", "column_headers"])
    let table = try tableDecoder.container(keyedBy: RowRevisitCodingKey.self)
    var path = try table.nestedUnkeyedContainer(forKey: rowRevisitKey("scroll_path"))
    while !path.isAtEnd {
        try requireRowRevisitKeys(path.superDecoder(), exactly: ["role", "label"])
    }
    var conditions = try target.nestedUnkeyedContainer(forKey: rowRevisitKey("conditions"))
    while !conditions.isAtEnd {
        let conditionDecoder = try conditions.superDecoder()
        try requireRowRevisitKeys(conditionDecoder, exactly: ["column_name", "value"])
        let condition = try conditionDecoder.container(keyedBy: RowRevisitCodingKey.self)
        try requireRowRevisitKeys(condition.superDecoder(forKey: rowRevisitKey("value")),
            exactly: ["type", "value"])
    }
}

private struct RowRevisitCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int? = nil
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}
