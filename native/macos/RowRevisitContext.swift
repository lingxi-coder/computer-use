import Foundation

/// Closed, immutable LIST-01 Source request. The host supplies the complete
/// scope; Source validates its fixed profile and never infers a row from UI
/// state or from a private fixture identifier.
struct RowRevisitScopeRequest: Codable, Sendable, Equatable {
    let profile_id: String
    let target: RowRevisitTargetRequest
    let revisit: RowRevisitEndpointsRequest

    private enum CodingKeys: String, CodingKey { case profile_id, target, revisit }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["profile_id", "target", "revisit"], name: "row_revisit_scope")
        profile_id = try container.decode(String.self, forKey: RowRevisitKey("profile_id"))
        target = try container.decode(RowRevisitTargetRequest.self, forKey: RowRevisitKey("target"))
        revisit = try container.decode(RowRevisitEndpointsRequest.self, forKey: RowRevisitKey("revisit"))
        guard valid else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row_revisit_scope is not one exact registered LIST-01 profile"))
        }
    }

    var valid: Bool {
        let english = profile_id == "list01-saved-views-en-v1"
        let chinese = profile_id == "list01-saved-views-zh-v1"
        guard english || chinese else { return false }
        let outer = english ? "Preferences content" : "偏好设置内容"
        let inner = english ? "Saved views" : "已保存视图"
        let entry = english ? "Entry" : "条目"
        let suffix: String
        if target.conditions.count == 1,
           target.conditions[0].column_name == entry,
           target.conditions[0].value.type == "text",
           let extracted = rowRevisitSuffix(target.conditions[0].value.value,
                prefix: english ? "Quarterly review " : "季度回顾 ") {
            suffix = extracted
        } else {
            return false
        }
        let rowName = english ? "Quarterly review \(suffix)" : "季度回顾 \(suffix)"
        let homeSemantic = english ? "page-settings" : "page-settings-zh"
        let homeLabel = english ? "Settings" : "设置"
        let awaySemantic = english ? "page-overview" : "page-overview-zh"
        let awayLabel = english ? "Overview" : "概览"
        return target.table_scope.scroll_path == [
                RowRevisitScrollPath(role: "ax_scroll_area", label: outer),
                RowRevisitScrollPath(role: "ax_scroll_area", label: inner)
            ]
            && target.table_scope.column_headers == [entry]
            && target.conditions[0].value.value == rowName
            && revisit.home.matches(semantic: homeSemantic, label: homeLabel)
            && revisit.away.matches(semantic: awaySemantic, label: awayLabel)
    }

    var tableScope: TableScopeSearchRequest {
        TableScopeSearchRequest(scroll_path: target.table_scope.scroll_path.map {
            TableScopeSearchStep(role: $0.role, label: $0.label)
        }, column_headers: target.table_scope.column_headers)
    }

    var homeLabel: String { profile_id == "list01-saved-views-en-v1" ? "Settings" : "设置" }
    var awayLabel: String { profile_id == "list01-saved-views-en-v1" ? "Overview" : "概览" }
}

struct RowRevisitTargetRequest: Codable, Sendable, Equatable {
    let table_scope: RowRevisitTableScopeRequest
    let conditions: [RowRevisitConditionRequest]

    private enum CodingKeys: String, CodingKey { case table_scope, conditions }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["table_scope", "conditions"], name: "row_revisit target")
        table_scope = try container.decode(RowRevisitTableScopeRequest.self,
            forKey: RowRevisitKey("table_scope"))
        conditions = try container.decode([RowRevisitConditionRequest].self,
            forKey: RowRevisitKey("conditions"))
        guard table_scope.valid, conditions.count == 1, conditions.allSatisfy(\.valid) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row_revisit target is outside its bounded shape"))
        }
    }
}

struct RowRevisitTableScopeRequest: Codable, Sendable, Equatable {
    let scroll_path: [RowRevisitScrollPath]
    let column_headers: [String]

    private enum CodingKeys: String, CodingKey { case scroll_path, column_headers }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["scroll_path", "column_headers"], name: "row_revisit table scope")
        scroll_path = try container.decode([RowRevisitScrollPath].self,
            forKey: RowRevisitKey("scroll_path"))
        column_headers = try container.decode([String].self,
            forKey: RowRevisitKey("column_headers"))
        guard valid else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row_revisit table scope is not exact"))
        }
    }

    var valid: Bool {
        scroll_path.count == 2 && scroll_path.allSatisfy(\.valid)
            && column_headers.count == 1
            && column_headers.allSatisfy { rowRevisitText($0, maxBytes: 256) }
    }
}

struct RowRevisitScrollPath: Codable, Sendable, Equatable {
    let role: String
    let label: String

    private enum CodingKeys: String, CodingKey { case role, label }

    init(role: String, label: String) {
        self.role = role
        self.label = label
    }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["role", "label"], name: "row_revisit scroll path item")
        role = try container.decode(String.self, forKey: RowRevisitKey("role"))
        label = try container.decode(String.self, forKey: RowRevisitKey("label"))
        guard valid else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row_revisit scroll path item is invalid"))
        }
    }

    var valid: Bool { role == "ax_scroll_area" && rowRevisitText(label, maxBytes: 256) }
}

struct RowRevisitConditionRequest: Codable, Sendable, Equatable {
    let column_name: String
    let value: RowRevisitExpectedText

    private enum CodingKeys: String, CodingKey { case column_name, value }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["column_name", "value"], name: "row_revisit condition")
        column_name = try container.decode(String.self, forKey: RowRevisitKey("column_name"))
        value = try container.decode(RowRevisitExpectedText.self, forKey: RowRevisitKey("value"))
        guard valid else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row_revisit condition is invalid"))
        }
    }

    var valid: Bool { rowRevisitText(column_name, maxBytes: 256) && value.valid }
}

struct RowRevisitExpectedText: Codable, Sendable, Equatable {
    let type: String
    let value: String

    private enum CodingKeys: String, CodingKey { case type, value }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["type", "value"], name: "row_revisit expected value")
        type = try container.decode(String.self, forKey: RowRevisitKey("type"))
        value = try container.decode(String.self, forKey: RowRevisitKey("value"))
        guard valid else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "row_revisit expected value is invalid"))
        }
    }

    var valid: Bool { type == "text" && rowRevisitText(value, maxBytes: 2_048) }
}

struct RowRevisitEndpointsRequest: Codable, Sendable, Equatable {
    let home: RowRevisitEndpointRequest
    let away: RowRevisitEndpointRequest

    private enum CodingKeys: String, CodingKey { case home, away }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["home", "away"], name: "row_revisit endpoints")
        home = try container.decode(RowRevisitEndpointRequest.self, forKey: RowRevisitKey("home"))
        away = try container.decode(RowRevisitEndpointRequest.self, forKey: RowRevisitKey("away"))
    }
}

struct RowRevisitEndpointRequest: Codable, Sendable, Equatable {
    let semantic_target: String
    let label: String
    let group: String?
    let role_hint: String?
    /// Valid LIST-01 endpoints serialize this as null. A non-null value cannot
    /// widen the fixed page-radio contract.
    let row: String?

    private enum CodingKeys: String, CodingKey { case semantic_target, label, group, role_hint, row }

    init(from decoder: Decoder) throws {
        let container = try rowRevisitExactContainer(decoder,
            expected: ["semantic_target", "label", "group", "role_hint", "row"],
            name: "row_revisit endpoint")
        semantic_target = try container.decode(String.self,
            forKey: RowRevisitKey("semantic_target"))
        label = try container.decode(String.self, forKey: RowRevisitKey("label"))
        group = try container.decodeIfPresent(String.self, forKey: RowRevisitKey("group"))
        role_hint = try container.decodeIfPresent(String.self, forKey: RowRevisitKey("role_hint"))
        row = try container.decodeIfPresent(String.self, forKey: RowRevisitKey("row"))
    }

    func matches(semantic: String, label expectedLabel: String) -> Bool {
        semantic_target == semantic && label == expectedLabel && group == nil
            && role_hint == "AXRadioButton" && row == nil
    }
}

/// The bounded direct-child census is carried separately from ordinary tree
/// completeness. The reader sets both flags only after AXChildren count/copy
/// succeeded and a same-read follow-up confirmed the same ordered child list.
/// `children` contains each child's actual AXParent identity from that read.
struct RowRevisitNavigationChildCensus: Sendable, Equatable {
    let child_list_complete: Bool
    let membership_stable: Bool
    let reported_child_count: Int
    let children: [RowRevisitNavigationChild]

    var isClosed: Bool {
        child_list_complete && membership_stable
            && (2...64).contains(reported_child_count)
            && reported_child_count == children.count
    }
}

/// Counts from the complete direct-child census. This is not a request to
/// publish those unrelated nodes and never changes ordinary tree completeness.
struct RowRevisitNavigationCensus: Encodable, Sendable, Equatable {
    let complete: Bool
    let scanned_nodes: UInt8
    let matching_home: UInt8
    let matching_away: UInt8
    let radio_controls: UInt8
    let secure_nodes: UInt8

    var valid: Bool {
        complete && (2...64).contains(scanned_nodes)
            && matching_home == 1 && matching_away == 1
            && radio_controls == 2 && secure_nodes == 0
    }
}

enum RowRevisitPage: String, Encodable, Sendable, Equatable {
    case home
    case away
}

struct RowRevisitRawProjection: Encodable, Sendable {
    let profile_id: String
    let target: RowRevisitTargetRequest
    let navigation_census: RowRevisitNavigationCensus
    let home_instance_ref: String
    let away_instance_ref: String
    let current_page: RowRevisitPage
    /// Added by AXSession only after the normal-window and process boundary
    /// is verified for this same read. A missing context suppresses the whole
    /// projection before it reaches the Source wire.
    var window: WindowContext? = nil
}

/// A single direct child read from the fixed normal AXWindow. The caller must
/// supply actual same-read values; nil security or radio state fails closed.
struct RowRevisitNavigationChild: Sendable, Equatable {
    let instance_ref: String
    let parent_instance_ref: String
    let window_id: String
    let role: String
    let title: String?
    let description: String?
    let frame: Rect
    let enabled: Bool?
    let in_view: Bool
    let secure: Bool?
    let group: String?
    let has_scroll: Bool
    let actions: [String]
    let selected: Bool?

    var label: String? { title ?? description }
}

struct RowRevisitNavigationResult: Sendable {
    let projection: RowRevisitRawProjection
    let home: RowRevisitNavigationChild
    let away: RowRevisitNavigationChild
}

enum RowRevisitNavigationProjection {
    static func build(scope: RowRevisitScopeRequest, rootInstanceRef: String,
                      windowID: String, windowFrame: Rect,
                      census: RowRevisitNavigationChildCensus) -> RowRevisitNavigationResult? {
        let directChildren = census.children
        guard scope.valid, !rootInstanceRef.isEmpty, rootInstanceRef.utf8.count <= 256,
              rowRevisitText(windowID, maxBytes: 256), rowRevisitFrame(windowFrame),
              census.isClosed,
              Set(directChildren.map(\.instance_ref)).count == directChildren.count,
              directChildren.allSatisfy({ child in
                  rowRevisitText(child.instance_ref, maxBytes: 256)
                      && child.parent_instance_ref == rootInstanceRef
                      && child.window_id == windowID
                      && rowRevisitRole(child.role)
                      && (child.label.map { rowRevisitText($0, maxBytes: 256) } ?? true)
                      && rowRevisitFrame(child.frame)
                      && rowRevisitContains(windowFrame, child.frame)
                      && child.secure != nil
              }) else { return nil }

        let secureNodes = directChildren.filter { $0.secure == true }.count
        let radios = directChildren.filter { $0.role == "AXRadioButton" }
        let homeMatches = radios.filter { $0.label == scope.homeLabel }
        let awayMatches = radios.filter { $0.label == scope.awayLabel }
        guard secureNodes == 0, radios.count == 2,
              let home = homeMatches.count == 1 ? homeMatches.first : nil,
              let away = awayMatches.count == 1 ? awayMatches.first : nil,
              home.instance_ref != away.instance_ref,
              validRadio(home), validRadio(away),
              let homeSelected = home.selected, let awaySelected = away.selected else { return nil }

        let page: RowRevisitPage
        switch (homeSelected, awaySelected) {
        case (true, false): page = .home
        case (false, true): page = .away
        default: return nil
        }
        let census = RowRevisitNavigationCensus(complete: true,
            scanned_nodes: UInt8(directChildren.count), matching_home: UInt8(homeMatches.count),
            matching_away: UInt8(awayMatches.count), radio_controls: UInt8(radios.count),
            secure_nodes: UInt8(secureNodes))
        guard census.valid else { return nil }
        return RowRevisitNavigationResult(projection: RowRevisitRawProjection(
            profile_id: scope.profile_id, target: scope.target, navigation_census: census,
            home_instance_ref: home.instance_ref, away_instance_ref: away.instance_ref,
            current_page: page), home: home, away: away)
    }

    private static func validRadio(_ child: RowRevisitNavigationChild) -> Bool {
        child.enabled == true && child.in_view && child.secure == false
            && child.group == nil && !child.has_scroll
            && child.actions.contains("press") && child.selected != nil
    }
}

private func rowRevisitText(_ value: String, maxBytes: Int) -> Bool {
    !value.isEmpty && value == value.trimmingCharacters(in: .whitespacesAndNewlines)
        && value.utf8.count <= maxBytes
        && !value.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
}

private func rowRevisitRole(_ value: String) -> Bool {
    rowRevisitText(value, maxBytes: 64)
}

private func rowRevisitFrame(_ frame: Rect) -> Bool {
    frame.valid && frame.width > 0 && frame.height > 0
        && [frame.x, frame.y, frame.width, frame.height].allSatisfy { (-100_000...100_000).contains($0) }
}

private func rowRevisitContains(_ outer: Rect, _ inner: Rect) -> Bool {
    outer.x <= inner.x && outer.y <= inner.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height
}

private func rowRevisitSuffix(_ value: String, prefix: String) -> String? {
    guard value.hasPrefix(prefix) else { return nil }
    let suffix = String(value.dropFirst(prefix.count))
    guard suffix.count == 2, let seed = Int(suffix), (1...5).contains(seed),
          String(format: "%02d", seed) == suffix else { return nil }
    return suffix
}

private struct RowRevisitKey: CodingKey, Hashable {
    let stringValue: String
    let intValue: Int? = nil

    init(_ value: String) { stringValue = value }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

private func rowRevisitExactContainer(_ decoder: Decoder, expected: Set<String>,
                                      name: String) throws -> KeyedDecodingContainer<RowRevisitKey> {
    let container = try decoder.container(keyedBy: RowRevisitKey.self)
    guard Set(container.allKeys.map(\.stringValue)) == expected else {
        throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
            debugDescription: "\(name) has unknown or missing fields"))
    }
    return container
}

func runRowRevisitContextTests() throws -> [String] {
    let validEnglish = #"{"profile_id":"list01-saved-views-en-v1","target":{"table_scope":{"scroll_path":[{"role":"ax_scroll_area","label":"Preferences content"},{"role":"ax_scroll_area","label":"Saved views"}],"column_headers":["Entry"]},"conditions":[{"column_name":"Entry","value":{"type":"text","value":"Quarterly review 01"}}]},"revisit":{"home":{"semantic_target":"page-settings","label":"Settings","group":null,"role_hint":"AXRadioButton","row":null},"away":{"semantic_target":"page-overview","label":"Overview","group":null,"role_hint":"AXRadioButton","row":null}}}"#
    let decoder = JSONDecoder()
    let scope = try decoder.decode(RowRevisitScopeRequest.self, from: Data(validEnglish.utf8))
    guard scope.valid else { throw NSError(domain: "RowRevisit", code: 1) }
    let changedSeed = validEnglish.replacingOccurrences(of: "Quarterly review 01", with: "Quarterly review 06")
    let unknownField = validEnglish.replacingOccurrences(of: "\"profile_id\":", with: "\"extra\":1,\"profile_id\":")
    try requireTest((try? decoder.decode(RowRevisitScopeRequest.self, from: Data(changedSeed.utf8))) == nil
        && (try? decoder.decode(RowRevisitScopeRequest.self, from: Data(unknownField.utf8))) == nil,
        "row revisit scope rejects nonfrozen rows and unknown fields")

    let window = Rect(CGRect(x: 40, y: 50, width: 600, height: 400))
    func radio(_ id: String, _ label: String, _ selected: Bool) -> RowRevisitNavigationChild {
        RowRevisitNavigationChild(instance_ref: id, parent_instance_ref: "root",
            window_id: "window-21", role: "AXRadioButton", title: label, description: nil,
            frame: Rect(CGRect(x: label == "Settings" ? 60 : 140, y: 70, width: 72, height: 28)),
            enabled: true, in_view: true, secure: false, group: nil, has_scroll: false,
            actions: ["press"], selected: selected)
    }
    let settings = radio("settings", "Settings", true)
    let overview = radio("overview", "Overview", false)
    let spacer = RowRevisitNavigationChild(instance_ref: "spacer", parent_instance_ref: "root",
        window_id: "window-21", role: "AXGroup", title: nil, description: nil,
        frame: Rect(CGRect(x: 220, y: 70, width: 100, height: 40)), enabled: nil,
        in_view: true, secure: false, group: nil, has_scroll: false, actions: [], selected: nil)
    func census(_ children: [RowRevisitNavigationChild], complete: Bool = true,
                stable: Bool = true, reportedCount: Int? = nil) -> RowRevisitNavigationChildCensus {
        RowRevisitNavigationChildCensus(child_list_complete: complete,
            membership_stable: stable, reported_child_count: reportedCount ?? children.count,
            children: children)
    }
    let homeResult = RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
        windowID: "window-21", windowFrame: window,
        census: census([settings, overview, spacer]))
    let awayResult = RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
        windowID: "window-21", windowFrame: window,
        census: census([radio("settings", "Settings", false), radio("overview", "Overview", true), spacer]))
    try requireTest(homeResult?.projection.current_page == .home
        && awayResult?.projection.current_page == .away
        && homeResult?.projection.navigation_census.scanned_nodes == 3,
        "row revisit projects only a complete bounded page-radio census on Home and Away")
    let extraRadio = radio("extra", "Other", false)
    let nestedOverviewValue = radio("nested-overview", "Overview", false)
    let nestedOverview = RowRevisitNavigationChild(instance_ref: nestedOverviewValue.instance_ref,
        parent_instance_ref: "navigation-group", window_id: nestedOverviewValue.window_id,
        role: nestedOverviewValue.role, title: nestedOverviewValue.title,
        description: nestedOverviewValue.description, frame: nestedOverviewValue.frame,
        enabled: nestedOverviewValue.enabled, in_view: nestedOverviewValue.in_view,
        secure: nestedOverviewValue.secure, group: nestedOverviewValue.group,
        has_scroll: nestedOverviewValue.has_scroll, actions: nestedOverviewValue.actions,
        selected: nestedOverviewValue.selected)
    let secureChild = RowRevisitNavigationChild(instance_ref: "secure", parent_instance_ref: "root",
        window_id: "window-21", role: "AXTextField", title: nil, description: nil,
        frame: Rect(CGRect(x: 240, y: 120, width: 120, height: 28)), enabled: true,
        in_view: true, secure: true, group: nil, has_scroll: false, actions: [], selected: nil)
    let unknownSecureChild = RowRevisitNavigationChild(instance_ref: "unknown", parent_instance_ref: "root",
        window_id: "window-21", role: "AXGroup", title: nil, description: nil,
        frame: Rect(CGRect(x: 240, y: 160, width: 120, height: 28)), enabled: nil,
        in_view: true, secure: nil, group: nil, has_scroll: false, actions: [], selected: nil)
    let oversizedStrip = (0..<65).map { index in
        RowRevisitNavigationChild(instance_ref: "bounded-\(index)", parent_instance_ref: "root",
            window_id: "window-21", role: "AXGroup", title: nil, description: nil,
            frame: Rect(CGRect(x: 240, y: 200, width: 120, height: 28)), enabled: nil,
            in_view: true, secure: false, group: nil, has_scroll: false, actions: [], selected: nil)
    }
    try requireTest(RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, overview, spacer, extraRadio])) == nil
        && RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, overview, secureChild])) == nil
        && RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, overview, unknownSecureChild])) == nil
        && RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, radio("overview", "Overview", true), spacer])) == nil
        && RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, nestedOverview, spacer])) == nil,
        "row revisit rejects extra radios, secure/unknown children, nested ancestry, and ambiguous page selection")
    try requireTest(RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census(oversizedStrip, reportedCount: oversizedStrip.count)) == nil
        && RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, overview, spacer], complete: false)) == nil
        && RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, overview, spacer], stable: false)) == nil
        && RowRevisitNavigationProjection.build(scope: scope, rootInstanceRef: "root",
            windowID: "window-21", windowFrame: window,
            census: census([settings, overview, spacer], reportedCount: 4)) == nil,
        "row revisit rejects a truncated or oversized direct-child census")
    return ["closed LIST-01 row-revisit request", "bounded same-read Home/Away navigation census"]
}
