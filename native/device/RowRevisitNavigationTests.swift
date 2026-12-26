import Foundation
import ApplicationServices

private func rowRevisitTestRequest(_ transition: NativeRowRevisitTransition,
                                   sequence: UInt64, observed: UInt64,
                                   requestID: String, attemptID: String = "attempt-list-01",
                                   snapshotID: String? = nil) throws -> NativeProbe {
    let target = NativeDeviceContextRowTargetSpec(
        table_scope: NativeDeviceContextRowTableScope(
            scroll_path: [
                NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "Preferences content"),
                NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "Saved views"),
            ],
            column_headers: ["Entry"]),
        conditions: [NativeDeviceContextRowTargetCondition(
            column_name: "Entry", value: .text("Quarterly review 99"))])
    let scope = NativeRowRevisitNavigationScope(profile_id: "list01-saved-views-en-v1",
        target: target, transition: transition)
    let frame = HitRect(CGRect(x: 20, y: 30, width: 640, height: 480))
    let app = NativeDeviceContextApp(bundle_id: "com.lingxi.computer-user.mvp-fixture", pid: 1234)
    let window = NativeDeviceContextWindow(window_id: "window-17", title: nil,
        frame: frame, kind: .window, modal: false, owner_bundle_id: app.bundle_id)
    let process = NativeMenuProcessIdentity(pid: 1234,
        start_seconds: 1_700_000_000, start_micros: 123_000)
    let source = NativeDeviceSourceWindowContext(source_session_id: "source-session-1",
        session_epoch: 7, process: process, origin_window_id: window.window_id,
        origin_window_frame: frame, verified_source_sequence: sequence,
        verified_observed_ms: observed)
    let homeFrame = HitRect(CGRect(x: 40, y: 60, width: 120, height: 32))
    let awayFrame = HitRect(CGRect(x: 180, y: 60, width: 120, height: 32))
    let homeSelected = transition == .homeToAway
    let home = NativeDeviceContextRowRevisitChild(
        object: NativeDeviceContextObject(role: kAXRadioButtonRole, subrole: nil,
            label: "settings", frame: homeFrame),
        secure: false, enabled: true, in_view: true, group: nil,
        has_scroll: false, selected: homeSelected, press_action: true)
    let away = NativeDeviceContextRowRevisitChild(
        object: NativeDeviceContextObject(role: kAXRadioButtonRole, subrole: nil,
            label: "overview", frame: awayFrame),
        secure: false, enabled: true, in_view: true, group: nil,
        has_scroll: false, selected: !homeSelected, press_action: true)
    let targetIndex: UInt8 = transition == .homeToAway ? 1 : 0
    let context = NativeDeviceContextRowRevisitNavigationV1(
        transition: transition, app: app, window: window,
        root: NativeDeviceContextObject(role: kAXWindowRole,
            subrole: kAXStandardWindowSubrole, label: "preferences", frame: frame),
        source: source, children: [home, away], target_child_index: targetIndex)
    let witness = NativeDeviceContextWitness.rowRevisitNavigationV1(context)
    let witnessData = try JSONEncoder().encode(witness)
    let witnessWire = try JSONSerialization.jsonObject(with: witnessData)

    let destination = transition == .homeToAway ? away : home
    let semantic = transition == .homeToAway ? "page-overview" : "page-settings"
    let fingerprint = NativeBindingFingerprint(app: app.bundle_id, app_pid: app.pid,
        window_id: window.window_id, ancestor_roles: [kAXWindowRole], group: nil,
        role: kAXRadioButtonRole, subrole: nil, label: destination.object.label,
        sibling_index: UInt32(targetIndex), frame: destination.object.frame.rounded,
        scroll_container: nil)
    let continuityScope = NativeBindingProofScope.rowRevisitNavigationV1(scope)
    let scopeData = try JSONEncoder().encode(continuityScope)
    let scopeWire = try JSONSerialization.jsonObject(with: scopeData)
    let fingerprintWire = try JSONSerialization.jsonObject(with: fingerprint.canonical)
    let displayFrameData = try JSONEncoder().encode(destination.object.frame)
    let displayFrameWire = try JSONSerialization.jsonObject(with: displayFrameData)
    let sourceProof: [String: Any] = [
        "binding": semantic,
        "instance": "source-page-\(sequence)",
        "snapshot_id": snapshotID ?? "row-read-\(sequence)",
        "environment_revision": 1,
        "layer_revision": 1,
        "menu_scope": NSNull(),
        "focus_scope": NSNull(),
        "fingerprint": fingerprintWire,
        "display_frame": displayFrameWire,
        "continuity": [
            "kind": "read_scoped",
            "source_sequence": sequence,
            "context_digest": "bc1:" + String(repeating: "a", count: 64),
            "scope": scopeWire,
        ],
    ]
    let until = observed + 1_000
    let body: [String: Any] = [
        "request_id": requestID, "intent_id": requestID, "task_id": "list01-root",
        "attempt_id": attemptID, "task_revision": 1, "root_epoch": 1,
        "permit": ["id": "permit-\(requestID)", "generation": 1],
        "stop_seq": 5, "guard_revision": 0,
        "clock_domain": "macos/7/wall", "surface": ["id": "main", "epoch": 7],
        "purpose": "row_revisit_navigation", "evidence_id": "evidence-\(requestID)",
        "intent_evidence_id": "evidence-\(requestID)",
        "source_sequence": sequence, "observed_ms": observed,
        "valid_until_ms": until, "command_end_ms": until,
        "started_ms": observed, "duration_ms": 1_000, "latest_start_ms": observed,
        "row_revisit_proof": sourceProof, "context_witness": witnessWire,
        "binding_digest": fingerprint.digest,
        "dependencies": ["authorization": 1, "binding": 1, "focus": 1,
            "geometry": 1, "layer": 1],
        "action": "ax_press", "x": 0, "y": 0,
    ]
    guard strictProbeFields(body) else {
        throw DeviceTestFailure(check: 1)
    }
    return try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: body))
}

/// Pure LIST-01 wire tests. These validate the exact two transition states and
/// bounded direct-child witness shape without creating synthetic AX authority.
func runRowRevisitNavigationTests(startingAt offset: Int) throws -> Int {
    var passed = 0
    func check(_ condition: Bool, sourceLine: UInt = #line) throws {
        guard condition else {
            FileHandle.standardError.write(Data("device self-test failed at RowRevisitNavigationTests.swift:\(sourceLine)\n".utf8))
            throw DeviceTestFailure(check: offset + passed + 1)
        }
        passed += 1
    }

    let frame = HitRect(CGRect(x: 20, y: 30, width: 640, height: 480))
    let scope = NativeRowRevisitNavigationScope(
        profile_id: "list01-saved-views-en-v1",
        target: NativeDeviceContextRowTargetSpec(
            table_scope: NativeDeviceContextRowTableScope(
                scroll_path: [
                    NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "Preferences content"),
                    NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "Saved views"),
                ],
                column_headers: ["Entry"]),
            conditions: [NativeDeviceContextRowTargetCondition(
                column_name: "Entry", value: .text("Quarterly review 99"))]),
        transition: .homeToAway)
    try check(scope.valid)

    let app = NativeDeviceContextApp(bundle_id: "com.lingxi.computer-user.mvp-fixture", pid: 1234)
    let window = NativeDeviceContextWindow(window_id: "window-17", title: nil,
        frame: frame, kind: .window, modal: false, owner_bundle_id: app.bundle_id)
    let root = NativeDeviceContextObject(role: kAXWindowRole,
        subrole: kAXStandardWindowSubrole, label: "preferences", frame: frame)
    let source = NativeDeviceSourceWindowContext(source_session_id: "source-session-1",
        session_epoch: 7,
        process: NativeMenuProcessIdentity(pid: 1234, start_seconds: 1_700_000_000, start_micros: 123_000),
        origin_window_id: window.window_id, origin_window_frame: frame,
        verified_source_sequence: 10, verified_observed_ms: 100)
    let home = NativeDeviceContextRowRevisitChild(
        object: NativeDeviceContextObject(role: kAXRadioButtonRole, subrole: nil,
            label: "settings", frame: HitRect(CGRect(x: 40, y: 60, width: 120, height: 32))),
        secure: false, enabled: true, in_view: true, group: nil,
        has_scroll: false, selected: true, press_action: true)
    let away = NativeDeviceContextRowRevisitChild(
        object: NativeDeviceContextObject(role: kAXRadioButtonRole, subrole: nil,
            label: "overview", frame: HitRect(CGRect(x: 180, y: 60, width: 120, height: 32))),
        secure: false, enabled: true, in_view: true, group: nil,
        has_scroll: false, selected: false, press_action: true)

    let awayContext = NativeDeviceContextRowRevisitNavigationV1(
        transition: .homeToAway, app: app, window: window, root: root,
        source: source, children: [home, away], target_child_index: 1)
    try check(awayContext.valid(for: scope))
    let awayWitness = NativeDeviceContextWitness.rowRevisitNavigationV1(awayContext)
    let awayData = try JSONEncoder().encode(awayWitness)
    let awayWire = try JSONSerialization.jsonObject(with: awayData) as? [String: Any]
    try check(awayWire.map { strictNativeDeviceContextWitnessFields($0) } == true)
    try check((try JSONDecoder().decode(NativeDeviceContextWitness.self, from: awayData)).valid)

    let returnScope = NativeRowRevisitNavigationScope(profile_id: scope.profile_id,
        target: scope.target, transition: .awayToHome)
    let returnContext = NativeDeviceContextRowRevisitNavigationV1(
        transition: .awayToHome, app: app, window: window, root: root,
        source: NativeDeviceSourceWindowContext(source_session_id: source.source_session_id,
            session_epoch: source.session_epoch, process: source.process,
            origin_window_id: source.origin_window_id, origin_window_frame: source.origin_window_frame,
            verified_source_sequence: 11, verified_observed_ms: 200),
        children: [
            NativeDeviceContextRowRevisitChild(object: home.object, secure: false,
                enabled: true, in_view: true, group: nil, has_scroll: false,
                selected: false, press_action: true),
            NativeDeviceContextRowRevisitChild(object: away.object, secure: false,
                enabled: true, in_view: true, group: nil, has_scroll: false,
                selected: true, press_action: true),
        ], target_child_index: 0)
    try check(returnContext.valid(for: returnScope))
    try check(returnContext.target?.object.label == "settings")

    let chineseScope = NativeRowRevisitNavigationScope(profile_id: "list01-saved-views-zh-v1",
        target: NativeDeviceContextRowTargetSpec(
            table_scope: NativeDeviceContextRowTableScope(
                scroll_path: [
                    NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "偏好设置内容"),
                    NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "已保存视图"),
                ],
                column_headers: ["条目"]),
            conditions: [NativeDeviceContextRowTargetCondition(
                column_name: "条目", value: .text("季度回顾 99"))]),
        transition: .awayToHome)
    let chineseContext = NativeDeviceContextRowRevisitNavigationV1(
        transition: .awayToHome, app: app, window: window,
        root: NativeDeviceContextObject(role: kAXWindowRole,
            subrole: kAXStandardWindowSubrole, label: "偏好设置", frame: frame),
        source: source,
        children: [
            NativeDeviceContextRowRevisitChild(
                object: NativeDeviceContextObject(role: kAXRadioButtonRole, subrole: nil,
                    label: "设置", frame: home.object.frame),
                secure: false, enabled: true, in_view: true, group: nil,
                has_scroll: false, selected: false, press_action: true),
            NativeDeviceContextRowRevisitChild(
                object: NativeDeviceContextObject(role: kAXRadioButtonRole, subrole: nil,
                    label: "概览", frame: away.object.frame),
                secure: false, enabled: true, in_view: true, group: nil,
                has_scroll: false, selected: true, press_action: true),
        ], target_child_index: 0)
    try check(chineseContext.valid(for: chineseScope))

    var malformed = awayWire ?? [:]
    if var children = malformed["children"] as? [[String: Any]] {
        children[0]["unexpected"] = true
        malformed["children"] = children
    }
    try check(!strictNativeDeviceContextWitnessFields(malformed))
    let malformedData = try JSONSerialization.data(withJSONObject: malformed)
    try check((try? JSONDecoder().decode(NativeDeviceContextWitness.self, from: malformedData)) == nil)

    let unsafeChild = NativeDeviceContextRowRevisitChild(object: home.object, secure: true,
        enabled: true, in_view: true, group: nil, has_scroll: false,
        selected: true, press_action: false)
    let secure = NativeDeviceContextRowRevisitNavigationV1(transition: .homeToAway,
        app: app, window: window, root: root, source: source,
        children: [unsafeChild, away], target_child_index: 1)
    try check(!secure.valid(for: scope))

    let surface = NativeSurface(id: "main", epoch: 7)
    let clock = NativeAuthorityClock(origin: 1_000, surface: surface,
        domain: "macos/7/wall", epoch: 7, wall: 1_010, uptime: 500)!
    let awayRequest = try rowRevisitTestRequest(.homeToAway, sequence: 1,
        observed: 10, requestID: "row-away-1")
    let earlyReturn = try rowRevisitTestRequest(.awayToHome, sequence: 2,
        observed: 130, requestID: "row-return-early")
    try check(awayRequest.valid && earlyReturn.valid)
    var ledger = NativeAuthorityLedger(); _ = ledger.configure(clock)
    let awayAdmission = ledger.admit(awayRequest, now: 500, wall: 1_010)
    try check(awayAdmission.1 == "eligible")
    try check(ledger.admit(earlyReturn, now: 620, wall: 1_130).1 == "context_unresolved")
    guard let awayTicket = awayAdmission.0 else { throw DeviceTestFailure(check: offset + passed + 1) }
    try check(ledger.commit(awayTicket, now: 510, wall: 1_020) == nil)
    ledger.finishRowRevisitAction(awayRequest, submitted: true, succeeded: true,
        inputEndMS: 120, currentStopRevision: 0)
    let returnRequest = try rowRevisitTestRequest(.awayToHome, sequence: 2,
        observed: 130, requestID: "row-return-1")
    let returnAdmission = ledger.admit(returnRequest, now: 620, wall: 1_130)
    try check(returnAdmission.1 == "eligible")
    let repeatedRead = try rowRevisitTestRequest(.awayToHome, sequence: 2,
        observed: 130, requestID: "row-return-replay")
    try check(ledger.admit(repeatedRead, now: 621, wall: 1_131).1 == "rejected")
    guard let returnTicket = returnAdmission.0 else { throw DeviceTestFailure(check: offset + passed + 1) }
    try check(ledger.commit(returnTicket, now: 630, wall: 1_140) == nil)
    ledger.finishRowRevisitAction(returnRequest, submitted: true, succeeded: true,
        inputEndMS: 200, currentStopRevision: 0)
    let secondAway = try rowRevisitTestRequest(.homeToAway, sequence: 3,
        observed: 210, requestID: "row-away-after-complete")
    try check(ledger.admit(secondAway, now: 700, wall: 1_210).1 == "rejected")

    var unknownLedger = NativeAuthorityLedger(); _ = unknownLedger.configure(clock)
    let unknownAway = try rowRevisitTestRequest(.homeToAway, sequence: 1,
        observed: 10, requestID: "row-away-unknown", attemptID: "attempt-unknown")
    let unknownTicket = unknownLedger.admit(unknownAway, now: 500, wall: 1_010).0!
    try check(unknownLedger.commit(unknownTicket, now: 510, wall: 1_020) == nil)
    unknownLedger.finishRowRevisitAction(unknownAway, submitted: true, succeeded: false,
        inputEndMS: nil, currentStopRevision: 0)
    let unknownReturn = try rowRevisitTestRequest(.awayToHome, sequence: 2,
        observed: 130, requestID: "row-return-after-unknown", attemptID: "attempt-unknown")
    try check(unknownLedger.admit(unknownReturn, now: 620, wall: 1_130).1 == "context_unresolved")

    var retryLedger = NativeAuthorityLedger(); _ = retryLedger.configure(clock)
    let notSubmitted = try rowRevisitTestRequest(.homeToAway, sequence: 1,
        observed: 10, requestID: "row-away-precommit", attemptID: "attempt-precommit")
    let pendingAdmission = retryLedger.admit(notSubmitted, now: 500, wall: 1_010)
    try check(pendingAdmission.1 == "eligible")
    try check(pendingAdmission.0 != nil)
    retryLedger.finishRowRevisitAction(notSubmitted, submitted: false, succeeded: false,
        inputEndMS: nil, currentStopRevision: 0)
    let freshRetry = try rowRevisitTestRequest(.homeToAway, sequence: 2,
        observed: 20, requestID: "row-away-fresh-retry", attemptID: "attempt-precommit")
    try check(retryLedger.admit(freshRetry, now: 510, wall: 1_020).1 == "eligible")

    var stoppedLedger = NativeAuthorityLedger(); _ = stoppedLedger.configure(clock)
    let completedAway = stoppedLedger.admit(awayRequest, now: 500, wall: 1_010).0!
    try check(stoppedLedger.commit(completedAway, now: 510, wall: 1_020) == nil)
    stoppedLedger.finishRowRevisitAction(awayRequest, submitted: true, succeeded: true,
        inputEndMS: 120, currentStopRevision: 0)
    stoppedLedger.clearRowRevisitAuthority()
    try check(stoppedLedger.admit(returnRequest, now: 620, wall: 1_130).1 == "context_unresolved")
    return passed
}
