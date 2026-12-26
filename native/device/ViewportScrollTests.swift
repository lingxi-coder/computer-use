import Foundation
import ApplicationServices
import Dispatch

private func viewportScrollContext() -> NativeDeviceContextTableViewportScrollV1 {
    let windowFrame = HitRect(CGRect(x: 0, y: 0, width: 600, height: 400))
    let viewport = HitRect(CGRect(x: 20, y: 50, width: 560, height: 300))
    let tableFrame = HitRect(CGRect(x: 30, y: 58, width: 540, height: 286))
    let scrollObject = NativeDeviceContextObject(role: kAXScrollAreaRole, subrole: nil,
        label: "records", frame: viewport)
    let scope = NativeDeviceContextRowTableScope(
        scroll_path: [NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "records")],
        column_headers: ["Name", "Owner", "Status"])
    let columns = [
        NativeDeviceContextRowColumn(ax_index: 0, header: "Name",
            frame: HitRect(CGRect(x: 30, y: 58, width: 180, height: 24))),
        NativeDeviceContextRowColumn(ax_index: 1, header: "Owner",
            frame: HitRect(CGRect(x: 210, y: 58, width: 170, height: 24))),
        NativeDeviceContextRowColumn(ax_index: 2, header: "Status",
            frame: HitRect(CGRect(x: 380, y: 58, width: 190, height: 24)))
    ]
    let selectors = [
        NativeDeviceContextRowSelectorColumn(ax_index: 0, header: "Name", expected_value: .text("Quarterly")),
        NativeDeviceContextRowSelectorColumn(ax_index: 2, header: "Status", expected_value: .text("Review"))
    ]
    return NativeDeviceContextTableViewportScrollV1(
        app: NativeDeviceContextApp(bundle_id: "com.example.fixture", pid: 42),
        window: NativeDeviceContextWindow(window_id: "window-42", title: "records",
            frame: windowFrame, kind: .window, modal: false, owner_bundle_id: "com.example.fixture"),
        table: NativeDeviceContextObject(role: kAXTableRole, subrole: nil,
            label: "records table", frame: tableFrame),
        target: NativeDeviceContextTarget(object: scrollObject, group: nil,
            scroll: NativeDeviceContextScrollState(horizontal: nil,
                vertical: NativeDeviceContextScrollAxis(value: 0.25, min: 0, max: 1))),
        scroll_path: [scrollObject], viewport_frame: viewport, table_scope: scope,
        ordered_columns: columns, selector_columns: selectors,
        visible_rows: [
            NativeDeviceContextVisibleRow(ax_index: 1,
                frame: HitRect(CGRect(x: 30, y: 84, width: 540, height: 30)),
                selector_values: [.text("Annual"), .text("Draft")]),
            NativeDeviceContextVisibleRow(ax_index: 2,
                frame: HitRect(CGRect(x: 30, y: 114, width: 540, height: 30)),
                selector_values: [.text("Monthly"), .text("Published")])
        ])
}

private func virtualViewportScrollContext() -> NativeDeviceContextTableViewportScrollV1 {
    let windowFrame = HitRect(CGRect(x: 0, y: 0, width: 600, height: 850))
    let viewport = HitRect(CGRect(x: 20, y: 276, width: 560, height: 500))
    let tableFrame = HitRect(CGRect(x: 30, y: 304, width: 540, height: 4_402))
    let scrollObject = NativeDeviceContextObject(role: kAXScrollAreaRole, subrole: nil,
        label: "records", frame: viewport)
    let scope = NativeDeviceContextRowTableScope(
        scroll_path: [NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "records")],
        column_headers: ["Name", "Owner", "Status"])
    let columns = [
        NativeDeviceContextRowColumn(ax_index: 0, header: "Name",
            frame: HitRect(CGRect(x: 30, y: 304, width: 180, height: 24))),
        NativeDeviceContextRowColumn(ax_index: 1, header: "Owner",
            frame: HitRect(CGRect(x: 210, y: 304, width: 170, height: 24))),
        NativeDeviceContextRowColumn(ax_index: 2, header: "Status",
            frame: HitRect(CGRect(x: 380, y: 304, width: 190, height: 24)))
    ]
    let selectors = [
        NativeDeviceContextRowSelectorColumn(ax_index: 0, header: "Name", expected_value: .text("Quarterly")),
        NativeDeviceContextRowSelectorColumn(ax_index: 2, header: "Status", expected_value: .text("Review"))
    ]
    return NativeDeviceContextTableViewportScrollV1(
        app: NativeDeviceContextApp(bundle_id: "com.example.fixture", pid: 42),
        window: NativeDeviceContextWindow(window_id: "window-42", title: "records",
            frame: windowFrame, kind: .window, modal: false, owner_bundle_id: "com.example.fixture"),
        table: NativeDeviceContextObject(role: kAXTableRole, subrole: nil,
            label: "records table", frame: tableFrame),
        target: NativeDeviceContextTarget(object: scrollObject, group: nil,
            scroll: NativeDeviceContextScrollState(horizontal: nil,
                vertical: NativeDeviceContextScrollAxis(value: 0.25, min: 0, max: 1))),
        scroll_path: [scrollObject], viewport_frame: viewport, table_scope: scope,
        ordered_columns: columns, selector_columns: selectors,
        visible_rows: [
            NativeDeviceContextVisibleRow(ax_index: 1,
                frame: HitRect(CGRect(x: 30, y: 320, width: 540, height: 30)),
                selector_values: [.text("Annual"), .text("Draft")]),
            NativeDeviceContextVisibleRow(ax_index: 2,
                frame: HitRect(CGRect(x: 30, y: 350, width: 540, height: 30)),
                selector_values: [.text("Monthly"), .text("Published")])
        ])
}

private func largeViewportScrollContext(valueLength: Int) -> NativeDeviceContextTableViewportScrollV1 {
    let base = virtualViewportScrollContext()
    var rows: [NativeDeviceContextVisibleRow] = []
    for index in 0..<22 {
        let rowIndex = UInt32(index + 1)
        let rowY = CGFloat(320 + index * 20)
        let rowFrame = HitRect(CGRect(x: 30, y: rowY, width: 540, height: 20))
        let name = "row-\(index)-".appending(String(repeating: "A", count: valueLength))
        let status = "Draft-".appending(String(repeating: "B", count: valueLength))
        let values: [NativeRowSelectorValue] = [.text(name), .text(status)]
        rows.append(NativeDeviceContextVisibleRow(ax_index: rowIndex,
            frame: rowFrame, selector_values: values))
    }
    return NativeDeviceContextTableViewportScrollV1(
        app: base.app, window: base.window, table: base.table, target: base.target,
        scroll_path: base.scroll_path, viewport_frame: base.viewport_frame,
        table_scope: base.table_scope, ordered_columns: base.ordered_columns,
        selector_columns: base.selector_columns, visible_rows: rows)
}

private func viewportScrollProbeWire() throws -> [String: Any] {
    let base = viewportScrollContext()
    let app = NativeDeviceContextApp(bundle_id: "com.lingxi.computer-user.mvp-fixture", pid: 42)
    let context = NativeDeviceContextTableViewportScrollV1(
        app: app, window: NativeDeviceContextWindow(window_id: base.window.window_id,
            title: base.window.title, frame: base.window.frame, kind: .window, modal: false,
            owner_bundle_id: app.bundle_id),
        table: base.table, target: base.target, scroll_path: base.scroll_path,
        viewport_frame: base.viewport_frame, table_scope: base.table_scope,
        ordered_columns: base.ordered_columns, selector_columns: base.selector_columns,
        visible_rows: base.visible_rows)
    let witness = NativeDeviceContextWitness.tableViewportScrollV1(context)
    let viewportTarget = NativeDeviceContextRowTargetSpec(table_scope: context.table_scope, conditions: [
        NativeDeviceContextRowTargetCondition(column_name: "Name", value: .text("Quarterly")),
        NativeDeviceContextRowTargetCondition(column_name: "Status", value: .text("Review"))
    ])
    let scope = NativeBindingProofScope.tableViewportScroll(table: "source-table",
        scrollContainer: "source-scroll", viewportFrame: context.viewport_frame,
        visibleRowsComplete: true, columnsComplete: true, target: viewportTarget)
    let fp = NativeBindingFingerprint(app: app.bundle_id, app_pid: app.pid,
        window_id: context.window.window_id, ancestor_roles: [kAXWindowRole],
        group: context.target.group, role: context.target.object.role,
        subrole: context.target.object.subrole, label: context.target.object.label,
        sibling_index: 0, frame: context.target.object.frame.rounded, scroll_container: nil)
    let continuity = NativeBindingContinuityProof(kind: .readScoped, source_sequence: 10,
        context_digest: "bc1:" + String(repeating: "a", count: 64), scope: scope)
    let proof: [String: Any] = [
        "binding": "binding-1", "instance": "source-scroll", "snapshot_id": "snapshot-1",
        "environment_revision": 1, "layer_revision": 1,
        "fingerprint": try JSONSerialization.jsonObject(with: JSONEncoder().encode(fp)),
        "display_frame": try JSONSerialization.jsonObject(with: JSONEncoder().encode(context.target.object.frame)),
        "continuity": try JSONSerialization.jsonObject(with: JSONEncoder().encode(continuity)),
        "menu_scope": NSNull(), "focus_scope": NSNull()
    ]
    let centerX = context.viewport_frame.x + context.viewport_frame.width / 2
    let centerY = context.viewport_frame.y + context.viewport_frame.height / 2
    return [
        "request_id": "probe-viewport-scroll", "intent_id": "intent-viewport-scroll",
        "attempt_id": "attempt-viewport-scroll", "task_id": "root-viewport-scroll",
        "task_revision": 1, "root_epoch": 1, "permit": ["id": "permit-viewport-scroll", "generation": 1],
        "stop_seq": 1, "guard_revision": 1, "clock_domain": "macos/7/wall",
        "surface": ["id": "native-surface", "epoch": 7],
        "evidence_id": "evidence-viewport-scroll", "intent_evidence_id": "intent-proof-viewport-scroll",
        "source_sequence": 10, "observed_ms": 1_000, "valid_until_ms": 1_400,
        "command_end_ms": 1_500, "started_ms": 1_000, "duration_ms": 500,
        "latest_start_ms": 1_000, "original_proof": proof, "current_proof": proof,
        "context_witness": try JSONSerialization.jsonObject(with: JSONEncoder().encode(witness)),
        "binding_digest": fp.digest,
        "dependencies": ["focus": 1, "layer": 1, "binding": 1, "authorization": 1, "geometry": 1],
        "action": "scroll", "x": centerX.rounded(), "y": centerY.rounded(),
        "execution_domain": NSNull(), "purpose": "row_viewport_scroll", "coordinate_space": NSNull(),
        "value": NSNull(), "mouse": NSNull(), "key": NSNull(), "scroll": ["dx": 0, "dy": -120]
    ]
}

private func viewportScrollPrepareProbeWire() throws -> [String: Any] {
    var wire = try viewportScrollProbeWire()
    wire["request_id"] = "probe-viewport-scroll-prepare"
    wire["intent_id"] = "intent-viewport-scroll-prepare"
    wire["evidence_id"] = "evidence-viewport-scroll-prepare"
    wire["intent_evidence_id"] = "intent-proof-viewport-scroll-prepare"
    wire["action"] = "row_viewport_scroll_prepare"
    wire["purpose"] = "row_viewport_scroll_prepare"
    wire["scroll"] = NSNull()
    return wire
}

private func freshViewportScrollWire(
    _ base: [String: Any],
    sourceSequence: UInt64,
    observedMS: UInt64,
    suffix: String,
    guardRevision: UInt64 = 0
) -> [String: Any] {
    var wire = base
    wire["request_id"] = "probe-viewport-scroll-\(suffix)"
    wire["intent_id"] = "intent-viewport-scroll-\(suffix)"
    wire["evidence_id"] = "evidence-viewport-scroll-\(suffix)"
    wire["intent_evidence_id"] = "intent-proof-viewport-scroll-\(suffix)"
    wire["permit"] = ["id": "permit-viewport-scroll-\(suffix)", "generation": 1]
    wire["source_sequence"] = sourceSequence
    wire["observed_ms"] = observedMS
    wire["valid_until_ms"] = observedMS + 1_400
    wire["command_end_ms"] = observedMS + 1_500
    wire["started_ms"] = observedMS
    wire["duration_ms"] = 1_500
    wire["latest_start_ms"] = observedMS
    wire["guard_revision"] = guardRevision
    let digestNibble = String(sourceSequence % 16, radix: 16)
    for proofKey in ["original_proof", "current_proof"] {
        if var proof = wire[proofKey] as? [String: Any],
           var continuity = proof["continuity"] as? [String: Any] {
            proof["snapshot_id"] = "snapshot-\(sourceSequence)"
            proof["environment_revision"] = sourceSequence
            proof["layer_revision"] = sourceSequence
            continuity["source_sequence"] = sourceSequence
            continuity["context_digest"] = "bc1:" + String(repeating: digestNibble, count: 64)
            proof["continuity"] = continuity
            wire[proofKey] = proof
        }
    }
    var dependencies: [String: UInt64] = [:]
    for name in ["focus", "layer", "binding", "authorization", "geometry"] {
        dependencies[name] = sourceSequence
    }
    wire["dependencies"] = dependencies
    if var witness = wire["context_witness"] as? [String: Any] {
        if var target = witness["target"] as? [String: Any],
           var scroll = target["scroll"] as? [String: Any],
           var vertical = scroll["vertical"] as? [String: Any] {
            vertical["value"] = Double((sourceSequence % 50) + 1) / 100
            scroll["vertical"] = vertical
            target["scroll"] = scroll
            witness["target"] = target
        }
        if var rows = witness["visible_rows"] as? [[String: Any]], !rows.isEmpty {
            var row = rows[0]
            if var selectorValues = row["selector_values"] as? [[String: Any]], !selectorValues.isEmpty {
                selectorValues[0]["value"] = "Visible row \(sourceSequence)"
                row["selector_values"] = selectorValues
                rows[0] = row
                witness["visible_rows"] = rows
            }
        }
        wire["context_witness"] = witness
    }
    return wire
}

private func makeViewportScrollGuardState() throws -> GuardState {
    let epoch: UInt64 = 7
    let sourceNow: UInt64 = 10_000
    let surface = NativeSurface(id: "native-surface", epoch: epoch)
    let wall = unixMS()
    let uptime = monotonicMS()
    guard wall > sourceNow else { throw DeviceTestFailure(check: 1) }
    let state = GuardState(epoch: epoch)
    state.permissions(ax: true, human: true)
    guard state.configureAuthority(origin: wall - sourceNow, surface: surface,
            domain: "macos/7/wall"),
          state.renew(lane: "host", duration: 1_500, now: uptime),
          state.renew(lane: "supervisor", duration: 1_500, now: uptime) else {
        throw DeviceTestFailure(check: 1)
    }
    return state
}

private func freshSourceTime(after previous: UInt64, state: GuardState) -> UInt64? {
    let deadline = DispatchTime.now().uptimeNanoseconds + 100_000_000
    while DispatchTime.now().uptimeNanoseconds < deadline {
        if let current = state.ownedSourceNowMS(), current > previous { return current }
        Thread.sleep(forTimeInterval: 0.001)
    }
    return nil
}

private func syntheticAppliedViewportResponse(_ request: NativeProbe) -> NativeSubmitResponse {
    var response = NativeSubmitResponse(session_epoch: request.surface.epoch,
        request_id: request.request_id, outcome: "applied", reason: "self-test acknowledged native event")
    response.submitted = true
    response.committed_ms = request.started_ms
    response.returned_ms = request.started_ms
    return response
}

private func finalizeSyntheticViewportPreparation(
    _ ticket: NativeProbeTicket,
    state: GuardState
) throws -> NativeSubmitResponse {
    let proposed = DispatchTime.now().uptimeNanoseconds
    guard let stamp = state.beginPointerDelivery(proposedStamp: proposed,
            upType: CGEventType.mouseMoved.rawValue) else { throw DeviceTestFailure(check: 1) }
    state.observeOwnedPointer(type: CGEventType.mouseMoved.rawValue, stamp: stamp)
    guard let confirmation = NativeRowViewportPreparationConfirmation(
        request: ticket.request, stamp: stamp, tapObserved: state.pointerUpObserved(stamp: stamp),
        cursorX: ticket.request.x, cursorY: ticket.request.y) else { throw DeviceTestFailure(check: 1) }
    return state.finalizeInputReceipt(ticket, response: syntheticAppliedViewportResponse(ticket.request),
        confirmedPointerDeliveryStamp: stamp, rowViewportPreparationConfirmation: confirmation)
}

private func finalizeSyntheticViewportWheel(
    _ ticket: NativeProbeTicket,
    state: GuardState,
    applied: Bool
) throws -> NativeSubmitResponse {
    var response = syntheticAppliedViewportResponse(ticket.request)
    let proposed = DispatchTime.now().uptimeNanoseconds
    guard let stamp = state.beginPointerDelivery(proposedStamp: proposed,
            upType: CGEventType.scrollWheel.rawValue) else { throw DeviceTestFailure(check: 1) }
    if applied {
        state.observeOwnedPointer(type: CGEventType.scrollWheel.rawValue, stamp: stamp)
    } else {
        response.outcome = "unknown"
        response.reason = "self-test simulates an unconfirmed wheel event"
    }
    let confirmedStamp = applied && state.pointerUpObserved(stamp: stamp) ? stamp : nil
    return state.finalizeInputReceipt(ticket, response: response,
        confirmedPointerDeliveryStamp: confirmedStamp)
}

func runViewportScrollTests(startingAt offset: Int) throws -> Int {
    var passed = 0
    func check(_ condition: Bool, line: UInt = #line) throws {
        guard condition else {
            FileHandle.standardError.write(Data("device self-test failed at ViewportScrollTests.swift:\(line)\n".utf8))
            throw DeviceTestFailure(check: offset + passed + 1)
        }
        passed += 1
    }

    let context = viewportScrollContext()
    let witness = NativeDeviceContextWitness.tableViewportScrollV1(context)
    try check(context.valid)
    try check(witness.valid)
    try check(!witness.supportsNativeInput)
    try check(witness.supportsNativeInput(action: "scroll"))
    try check(witness.supportsAction("scroll"))
    try check(witness.supportsNativeInput(action: "row_viewport_scroll_prepare"))
    try check(witness.supportsAction("row_viewport_scroll_prepare"))
    try check(!witness.supportsNativeInput(action: "pointer_move"))
    try check(!witness.supportsAction("pointer_move"))
    try check(!witness.supportsAction("ax_set_selected_true"))
    try check(!witness.supportsNativeInput(action: "click"))

    let rowTarget = NativeDeviceContextRowTargetSpec(table_scope: context.table_scope, conditions: [
        NativeDeviceContextRowTargetCondition(column_name: "Name", value: .text("Quarterly")),
        NativeDeviceContextRowTargetCondition(column_name: "Status", value: .text("Review"))
    ])
    let scope = NativeBindingProofScope.tableViewportScroll(table: "source-table",
        scrollContainer: "source-scroll", viewportFrame: context.viewport_frame,
        visibleRowsComplete: true, columnsComplete: true, target: rowTarget)
    try check(scope.valid && scope.supportsRowViewportScroll(witness: witness))
    try check(!NativeBindingProofScope.tableViewport(table: "source-table",
        scrollContainer: "source-scroll", viewportFrame: context.viewport_frame,
        visibleRowsComplete: true, columnsComplete: true).supportsRowViewportScroll(witness: witness))
    let changedTarget = NativeDeviceContextRowTargetSpec(table_scope: context.table_scope, conditions: [
        NativeDeviceContextRowTargetCondition(column_name: "Name", value: .text("Other")),
        NativeDeviceContextRowTargetCondition(column_name: "Status", value: .text("Review"))
    ])
    try check(!NativeBindingProofScope.tableViewportScroll(table: "source-table",
        scrollContainer: "source-scroll", viewportFrame: context.viewport_frame,
        visibleRowsComplete: true, columnsComplete: true, target: changedTarget)
        .supportsRowViewportScroll(witness: witness))
    try check(!NativeBindingProofScope.tableViewportScroll(table: "source-table",
        scrollContainer: "source-table", viewportFrame: context.viewport_frame,
        visibleRowsComplete: true, columnsComplete: true, target: rowTarget).valid)

    let virtualContext = virtualViewportScrollContext()
    let virtualWitness = NativeDeviceContextWitness.tableViewportScrollV1(virtualContext)
    try check(virtualContext.valid && virtualWitness.valid)

    // This realistic row census exceeds the generic context limit while
    // remaining under the narrowly scoped TableViewportScrollV1 cap.
    let largeContext = largeViewportScrollContext(valueLength: 2)
    let largeWitness = NativeDeviceContextWitness.tableViewportScrollV1(largeContext)
    let largeEncoded = try JSONEncoder().encode(largeWitness)
    let largeRaw = try JSONSerialization.jsonObject(with: largeEncoded) as? [String: Any]
    try check(largeContext.valid && largeEncoded.count > NativeDeviceContextWitness.maximumSerializedBytes
        && largeEncoded.count <= NativeDeviceContextWitness.tableViewportScrollV1MaximumSerializedBytes)
    try check(largeWitness.valid && largeRaw.map { strictNativeDeviceContextWitnessFields($0) } == true)
    let oversizedWitness = NativeDeviceContextWitness.tableViewportScrollV1(
        largeViewportScrollContext(valueLength: 100))
    let oversizedData = try JSONEncoder().encode(oversizedWitness)
    let oversizedRaw = try JSONSerialization.jsonObject(with: oversizedData) as? [String: Any]
    try check(oversizedData.count > NativeDeviceContextWitness.tableViewportScrollV1MaximumSerializedBytes)
    try check(!oversizedWitness.valid && oversizedRaw.map { !strictNativeDeviceContextWitnessFields($0) } == true)
    try check(NativeDeviceContextWitness.maximumSerializedBytes(forScope: "whole_structure_v1") == 4_096
        && NativeDeviceContextWitness.maximumSerializedBytes(forScope: "table_viewport_scroll_v1") == 5_120)
    let outsideViewport = HitRect(CGRect(x: 20, y: 276, width: 560, height: 600))
    let outsideScroll = NativeDeviceContextObject(role: kAXScrollAreaRole, subrole: nil,
        label: "records", frame: outsideViewport)
    let viewportOutsideWindow = NativeDeviceContextTableViewportScrollV1(
        app: virtualContext.app, window: virtualContext.window, table: virtualContext.table,
        target: NativeDeviceContextTarget(object: outsideScroll, group: nil,
            scroll: virtualContext.target.scroll),
        scroll_path: [outsideScroll], viewport_frame: outsideViewport,
        table_scope: virtualContext.table_scope, ordered_columns: virtualContext.ordered_columns,
        selector_columns: virtualContext.selector_columns, visible_rows: virtualContext.visible_rows)
    try check(!viewportOutsideWindow.valid)
    let rowOutsideTable = NativeDeviceContextVisibleRow(ax_index: 1,
        frame: HitRect(CGRect(x: 20, y: 320, width: 560, height: 30)),
        selector_values: [.text("Annual"), .text("Draft")])
    let rowsOutsideTable = NativeDeviceContextTableViewportScrollV1(
        app: virtualContext.app, window: virtualContext.window, table: virtualContext.table,
        target: virtualContext.target, scroll_path: virtualContext.scroll_path,
        viewport_frame: virtualContext.viewport_frame, table_scope: virtualContext.table_scope,
        ordered_columns: virtualContext.ordered_columns, selector_columns: virtualContext.selector_columns,
        visible_rows: [rowOutsideTable, virtualContext.visible_rows[1]])
    try check(!rowsOutsideTable.valid)
    let continuity = NativeBindingContinuityProof(kind: .readScoped, source_sequence: 10,
        context_digest: "bc1:" + String(repeating: "a", count: 64), scope: scope)
    let continuityData = try JSONEncoder().encode(continuity)
    let continuityObject = try JSONSerialization.jsonObject(with: continuityData) as? [String: Any]
    try check(continuityObject.map { strictBindingContinuityFields($0) } == true)
    var malformedScope = continuityObject ?? [:]
    if var scopeObject = malformedScope["scope"] as? [String: Any] {
        scopeObject["extra"] = true
        malformedScope["scope"] = scopeObject
    }
    try check(!strictBindingContinuityFields(malformedScope))

    let centerX = context.viewport_frame.x + context.viewport_frame.width / 2
    let centerY = context.viewport_frame.y + context.viewport_frame.height / 2
    try check(nativeRowViewportScrollGeometryIsValid(dx: 0, dy: -1, x: centerX, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(nativeRowViewportScrollGeometryIsValid(dx: 0, dy: -120, x: centerX, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(!nativeRowViewportScrollGeometryIsValid(dx: 1, dy: -1, x: centerX, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(!nativeRowViewportScrollGeometryIsValid(dx: 0, dy: 1, x: centerX, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(!nativeRowViewportScrollGeometryIsValid(dx: 0, dy: -121, x: centerX, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(!nativeRowViewportScrollGeometryIsValid(dx: 0, dy: 0, x: centerX, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(!nativeRowViewportScrollGeometryIsValid(dx: 0, dy: -1, x: centerX + 2, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(nativeRowViewportCenterPointIsValid(x: centerX, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))
    try check(!nativeRowViewportCenterPointIsValid(x: centerX + 2, y: centerY,
        viewport: context.viewport_frame, scrollArea: context.target.object.frame))

    let encoded = try JSONEncoder().encode(witness)
    let raw = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
    try check(raw.map { strictNativeDeviceContextWitnessFields($0) } == true)
    let decoded = try JSONDecoder().decode(NativeDeviceContextWitness.self, from: encoded)
    try check(decoded == witness && decoded.tableViewportScroll == context)
    var extraKey = raw ?? [:]
    extraKey["untrusted_scroll_authority"] = true
    try check(!strictNativeDeviceContextWitnessFields(extraKey))
    var missingState = raw ?? [:]
    if var target = missingState["target"] as? [String: Any] {
        target["scroll"] = NSNull()
        missingState["target"] = target
    }
    try check(!strictNativeDeviceContextWitnessFields(missingState))

    let missingVertical = NativeDeviceContextTableViewportScrollV1(
        app: context.app, window: context.window, table: context.table,
        target: NativeDeviceContextTarget(object: context.target.object, group: nil,
            scroll: NativeDeviceContextScrollState(horizontal: nil, vertical: nil)),
        scroll_path: context.scroll_path, viewport_frame: context.viewport_frame,
        table_scope: context.table_scope, ordered_columns: context.ordered_columns,
        selector_columns: context.selector_columns, visible_rows: context.visible_rows)
    try check(!missingVertical.valid)
    let changedScrollPosition = NativeDeviceContextTableViewportScrollV1(
        app: context.app, window: context.window, table: context.table,
        target: NativeDeviceContextTarget(object: context.target.object, group: nil,
            scroll: NativeDeviceContextScrollState(horizontal: nil,
                vertical: NativeDeviceContextScrollAxis(value: 0.5, min: 0, max: 1))),
        scroll_path: context.scroll_path, viewport_frame: context.viewport_frame,
        table_scope: context.table_scope, ordered_columns: context.ordered_columns,
        selector_columns: context.selector_columns, visible_rows: context.visible_rows)
    try check(changedScrollPosition.valid && changedScrollPosition != context)
    let visibleTargetRows = NativeDeviceContextTableViewportScrollV1(
        app: context.app, window: context.window, table: context.table, target: context.target,
        scroll_path: context.scroll_path, viewport_frame: context.viewport_frame,
        table_scope: context.table_scope, ordered_columns: context.ordered_columns,
        selector_columns: context.selector_columns,
        visible_rows: [NativeDeviceContextVisibleRow(ax_index: 1,
            frame: context.visible_rows[0].frame, selector_values: [.text("Quarterly"), .text("Review")])])
    try check(!visibleTargetRows.valid)
    let mismatchedScopePath = NativeDeviceContextTableViewportScrollV1(
        app: context.app, window: context.window, table: context.table, target: context.target,
        scroll_path: [NativeDeviceContextObject(role: kAXScrollAreaRole, subrole: nil,
            label: "other", frame: context.target.object.frame)], viewport_frame: context.viewport_frame,
        table_scope: context.table_scope, ordered_columns: context.ordered_columns,
        selector_columns: context.selector_columns, visible_rows: context.visible_rows)
    try check(!mismatchedScopePath.valid)

    let validProbeWire = try viewportScrollProbeWire()
    let validProbeData = try JSONSerialization.data(withJSONObject: validProbeWire)
    let validProbe = try JSONDecoder().decode(NativeProbe.self, from: validProbeData)
    try check(validProbe.valid && validProbe.validRowViewportScrollRequest)
    try check(validProbe.viewportScrollHit?.validFor(action: "scroll") == true)
    var readLedger = NativeAuthorityLedger()
    try check(readLedger.consumeRowViewportScrollRead(validProbe.source_sequence))
    try check(!readLedger.consumeRowViewportScrollRead(validProbe.source_sequence))
    try check(readLedger.consumeRowViewportScrollRead(validProbe.source_sequence + 1))
    try check(!readLedger.consumeRowViewportScrollRead(0))
    let validPrepareWire = try viewportScrollPrepareProbeWire()
    let validPrepare = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: validPrepareWire))
    try check(validPrepare.valid && validPrepare.validRowViewportScrollPreparationRequest)
    try check(validPrepare.claimsRowViewportScrollPreparation && validPrepare.claimsRowViewportScroll)
    try check(!validPrepare.validRowViewportScrollRequest)
    try check(validPrepare.hit == nil)

    // A preparation is one-use per attempt, including when a caller supplies
    // a new request, intent, permit, and fresh Source sequence.
    var ledgerWire = validPrepareWire
    ledgerWire["observed_ms"] = 150
    ledgerWire["valid_until_ms"] = 350
    ledgerWire["command_end_ms"] = 700
    ledgerWire["started_ms"] = 200
    ledgerWire["duration_ms"] = 500
    ledgerWire["latest_start_ms"] = 200
    let ledgerProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: ledgerWire))
    let ledgerSurface = NativeSurface(id: "native-surface", epoch: 7)
    guard let ledgerClock = NativeAuthorityClock(origin: 1_000, surface: ledgerSurface,
        domain: "macos/7/wall", epoch: 7, wall: 1_200, uptime: 500) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    var preparationLedger = NativeAuthorityLedger()
    try check(preparationLedger.configure(ledgerClock))
    let firstAdmission = preparationLedger.admit(ledgerProbe, now: 500, wall: 1_200)
    try check(firstAdmission.0 != nil && firstAdmission.1 == "eligible")
    var repeatedWire = ledgerWire
    repeatedWire["request_id"] = "probe-viewport-scroll-prepare-repeat"
    repeatedWire["intent_id"] = "intent-viewport-scroll-prepare-repeat"
    repeatedWire["evidence_id"] = "evidence-viewport-scroll-prepare-repeat"
    repeatedWire["intent_evidence_id"] = "intent-proof-viewport-scroll-prepare-repeat"
    repeatedWire["permit"] = ["id": "permit-viewport-scroll-prepare-repeat", "generation": 1]
    repeatedWire["source_sequence"] = 11
    for proofKey in ["original_proof", "current_proof"] {
        if var proof = repeatedWire[proofKey] as? [String: Any],
           var continuity = proof["continuity"] as? [String: Any] {
            continuity["source_sequence"] = 11
            proof["continuity"] = continuity
            repeatedWire[proofKey] = proof
        }
    }
    let repeatedProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: repeatedWire))
    try check(repeatedProbe.valid && repeatedProbe.intent_id != ledgerProbe.intent_id
        && repeatedProbe.permit.id != ledgerProbe.permit.id)
    let repeatedAdmission = preparationLedger.admit(repeatedProbe, now: 501, wall: 1_201)
    try check(repeatedAdmission.0 == nil && repeatedAdmission.1 == "rejected")
    preparationLedger.finishRowViewportAction(ledgerProbe, succeeded: true, inputEndMS: 201)
    let ledgerWheelWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 11, observedMS: 202, suffix: "ledger-wheel",
        guardRevision: ledgerProbe.guard_revision)
    let ledgerWheel = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: ledgerWheelWire))
    let ledgerWheelAdmission = preparationLedger.admit(ledgerWheel, now: 500, wall: 1_200)
    try check(ledgerWheel.valid && ledgerWheelAdmission.0 != nil && ledgerWheelAdmission.1 == "eligible")
    let ledgerPendingWheelWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 12, observedMS: 203, suffix: "ledger-pending-wheel",
        guardRevision: ledgerProbe.guard_revision)
    let pendingLedgerWheel = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: ledgerPendingWheelWire))
    let pendingLedgerAdmission = preparationLedger.admit(pendingLedgerWheel, now: 501, wall: 1_201)
    try check(pendingLedgerAdmission.0 == nil && pendingLedgerAdmission.1 == "rejected")
    preparationLedger.finishRowViewportAction(ledgerWheel, succeeded: false, inputEndMS: nil)
    let afterFailedWheelWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 12, observedMS: 203, suffix: "ledger-after-failed-wheel",
        guardRevision: ledgerProbe.guard_revision)
    let afterFailedWheel = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: afterFailedWheelWire))
    let afterFailedAdmission = preparationLedger.admit(afterFailedWheel, now: 501, wall: 1_201)
    try check(afterFailedAdmission.0 == nil && afterFailedAdmission.1 == "rejected")

    #if !CU_OWNED_POINTER_DROP_ACK
    // Exercise the complete fence through GuardState: only a fresh proof after
    // the confirmed preparation can admit a wheel, and the per-attempt quota
    // allows sixteen wheels even as Source revisions and viewport values move.
    let lifecycleState = try makeViewportScrollGuardState()
    guard let preparationObserved = lifecycleState.ownedSourceNowMS() else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let lifecyclePrepareWire = freshViewportScrollWire(validPrepareWire,
        sourceSequence: 10, observedMS: preparationObserved, suffix: "lifecycle-prepare")
    let lifecyclePrepare = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: lifecyclePrepareWire))
    guard let lifecyclePrepareTicket = lifecycleState.admitProbe(lifecyclePrepare).0 else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let lifecyclePrepareResponse = try finalizeSyntheticViewportPreparation(
        lifecyclePrepareTicket, state: lifecycleState)
    try check(lifecyclePrepareResponse.submitted && lifecyclePrepareResponse.outcome == "applied")
    guard let preparationEnd = lifecyclePrepareResponse.returned_ms else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }

    guard let staleReadTime = freshSourceTime(after: preparationEnd, state: lifecycleState) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let staleWheelWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: lifecyclePrepare.source_sequence, observedMS: staleReadTime,
        suffix: "lifecycle-stale-sequence")
    let staleWheel = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: staleWheelWire))
    try check(staleWheel.valid && lifecycleState.admitProbe(staleWheel).0 == nil)

    let staleTimeWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 11, observedMS: preparationObserved,
        suffix: "lifecycle-stale-time")
    let staleTimeProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: staleTimeWire))
    try check(staleTimeProbe.valid && lifecycleState.admitProbe(staleTimeProbe).0 == nil)

    var otherAttemptWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 11, observedMS: staleReadTime,
        suffix: "lifecycle-other-attempt")
    otherAttemptWire["attempt_id"] = "attempt-viewport-scroll-other"
    let otherAttemptProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: otherAttemptWire))
    try check(otherAttemptProbe.valid && lifecycleState.admitProbe(otherAttemptProbe).0 == nil)

    var changedWindowWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 11, observedMS: staleReadTime,
        suffix: "lifecycle-changed-window")
    if var witness = changedWindowWire["context_witness"] as? [String: Any],
       var window = witness["window"] as? [String: Any],
       var frame = window["frame"] as? [String: Any] {
        frame["width"] = 620
        window["frame"] = frame
        witness["window"] = window
        changedWindowWire["context_witness"] = witness
    }
    let changedWindowProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: changedWindowWire))
    try check(changedWindowProbe.valid && lifecycleState.admitProbe(changedWindowProbe).0 == nil)

    var lastWheelEnd = preparationEnd
    for wheelIndex in 0..<16 {
        guard let observedMS = freshSourceTime(after: lastWheelEnd, state: lifecycleState) else {
            throw DeviceTestFailure(check: offset + passed + 1)
        }
        let sequence = UInt64(wheelIndex + 11)
        let wire = freshViewportScrollWire(validProbeWire,
            sourceSequence: sequence, observedMS: observedMS,
            suffix: "lifecycle-wheel-\(wheelIndex)")
        let probe = try JSONDecoder().decode(NativeProbe.self,
            from: JSONSerialization.data(withJSONObject: wire))
        guard probe.valid, let ticket = lifecycleState.admitProbe(probe).0 else {
            throw DeviceTestFailure(check: offset + passed + 1)
        }
        let response = try finalizeSyntheticViewportWheel(ticket,
            state: lifecycleState, applied: true)
        try check(response.submitted && response.outcome == "applied")
        guard let returned = response.returned_ms else {
            throw DeviceTestFailure(check: offset + passed + 1)
        }
        lastWheelEnd = returned
    }
    guard let quotaReadTime = freshSourceTime(after: lastWheelEnd, state: lifecycleState) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let quotaWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 27, observedMS: quotaReadTime, suffix: "lifecycle-quota")
    let quotaProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: quotaWire))
    try check(quotaProbe.valid && lifecycleState.admitProbe(quotaProbe).0 == nil)

    // A higher Stop sequence closes the exact attempt, including any later
    // request that tries to replay the old sequence after the rejected call.
    let higherStopState = try makeViewportScrollGuardState()
    guard let higherStopObserved = higherStopState.ownedSourceNowMS() else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let higherStopPrepareWire = freshViewportScrollWire(validPrepareWire,
        sourceSequence: 10, observedMS: higherStopObserved, suffix: "higher-stop-prepare")
    let higherStopPrepare = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: higherStopPrepareWire))
    guard let higherStopTicket = higherStopState.admitProbe(higherStopPrepare).0 else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let higherStopResponse = try finalizeSyntheticViewportPreparation(
        higherStopTicket, state: higherStopState)
    guard let higherStopEnd = higherStopResponse.returned_ms,
          let higherStopReadTime = freshSourceTime(after: higherStopEnd, state: higherStopState) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    var changedStopWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 11, observedMS: higherStopReadTime, suffix: "higher-stop-sequence")
    changedStopWire["stop_seq"] = 2
    let changedStopProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: changedStopWire))
    let changedStopAdmission = higherStopState.admitProbe(changedStopProbe)
    try check(changedStopProbe.valid && changedStopAdmission.0 == nil
        && changedStopAdmission.1 == "stop_latched")
    guard let replayReadTime = freshSourceTime(after: higherStopReadTime, state: higherStopState) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let replayOldStopWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 12, observedMS: replayReadTime, suffix: "replay-old-stop-sequence")
    let replayOldStop = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: replayOldStopWire))
    try check(replayOldStop.valid && higherStopState.admitProbe(replayOldStop).0 == nil)

    // A native Stop revision fences a previously confirmed prep even if the
    // next request carries a current guard revision and a fresh Source read.
    let stoppedState = try makeViewportScrollGuardState()
    guard let stopPrepObserved = stoppedState.ownedSourceNowMS() else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let stopPrepWire = freshViewportScrollWire(validPrepareWire,
        sourceSequence: 10, observedMS: stopPrepObserved, suffix: "stop-prepare")
    let stopPrepProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: stopPrepWire))
    guard let stopPrepTicket = stoppedState.admitProbe(stopPrepProbe).0 else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let stopPrepResponse = try finalizeSyntheticViewportPreparation(stopPrepTicket, state: stoppedState)
    guard let stopPrepEnd = stopPrepResponse.returned_ms else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    stoppedState.stop("viewport preparation fence test")
    guard let stopReadTime = freshSourceTime(after: stopPrepEnd, state: stoppedState) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let newStopRevision = stoppedState.snapshot().stop_revision
    let afterStopWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 11, observedMS: stopReadTime, suffix: "after-stop",
        guardRevision: newStopRevision)
    let afterStopProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: afterStopWire))
    let afterStopAdmission = stoppedState.admitProbe(afterStopProbe)
    try check(afterStopProbe.valid && afterStopAdmission.0 == nil && afterStopAdmission.1 == "stop_latched")

    // Cancellation before commit permanently closes that attempt's pending
    // preparation; it cannot authorize a wheel or be replayed.
    let cancelledState = try makeViewportScrollGuardState()
    guard let cancelledObserved = cancelledState.ownedSourceNowMS() else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let cancelledPrepareWire = freshViewportScrollWire(validPrepareWire,
        sourceSequence: 10, observedMS: cancelledObserved, suffix: "cancelled-prepare")
    let cancelledPrepare = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: cancelledPrepareWire))
    guard let cancelledTicket = cancelledState.admitProbe(cancelledPrepare).0 else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    guard let cancelledReadTime = freshSourceTime(after: cancelledObserved, state: cancelledState) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let pendingWheelWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 11, observedMS: cancelledReadTime, suffix: "during-cancelled-prepare")
    let pendingWheel = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: pendingWheelWire))
    try check(pendingWheel.valid && cancelledState.admitProbe(pendingWheel).0 == nil)
    let cancelledResponse = NativeSubmitResponse(session_epoch: 7,
        request_id: cancelledPrepare.request_id, outcome: "context_unresolved",
        reason: "self-test simulates canceled preparation")
    let finalizedCancellation = cancelledState.finalizeInputReceipt(cancelledTicket,
        response: cancelledResponse)
    try check(!finalizedCancellation.submitted)
    guard let afterCancelTime = freshSourceTime(after: cancelledReadTime, state: cancelledState) else {
        throw DeviceTestFailure(check: offset + passed + 1)
    }
    let afterCancelWire = freshViewportScrollWire(validProbeWire,
        sourceSequence: 12, observedMS: afterCancelTime, suffix: "after-cancelled-prepare")
    let afterCancelProbe = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: afterCancelWire))
    try check(afterCancelProbe.valid && cancelledState.admitProbe(afterCancelProbe).0 == nil)
    #endif

    let move = AtomicMoveEvent(x: validPrepare.x, y: validPrepare.y, marker: 7)
    try check(move.map { rowViewportPreparationEventMatches(validPrepare, event: $0.event) } == true)
    for (key, value) in [
        ("action", "pointer_move" as Any),
        ("purpose", "target_input" as Any),
        ("coordinate_space", "display_points" as Any)
    ] {
        var invalidWire = validPrepareWire
        invalidWire[key] = value
        let probe = try JSONDecoder().decode(NativeProbe.self,
            from: JSONSerialization.data(withJSONObject: invalidWire))
        try check(!probe.valid)
    }
    var offCenterPrepare = validPrepareWire
    offCenterPrepare["x"] = centerX + 2
    try check(!JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: offCenterPrepare)).valid)
    var scrollOnPrepare = validPrepareWire
    scrollOnPrepare["scroll"] = ["dx": 0, "dy": -120]
    try check(!JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: scrollOnPrepare)).valid)
    for (key, value) in [
        ("purpose", "target_input" as Any),
        ("action", "click" as Any),
        ("coordinate_space", "display_points" as Any)
    ] {
        var invalidWire = validProbeWire
        invalidWire[key] = value
        let data = try JSONSerialization.data(withJSONObject: invalidWire)
        let probe = try JSONDecoder().decode(NativeProbe.self, from: data)
        try check(!probe.valid)
    }
    for invalidScroll in [["dx": 1, "dy": -1], ["dx": 0, "dy": 1], ["dx": 0, "dy": -121], ["dx": 0, "dy": 0]] {
        var invalidWire = validProbeWire
        invalidWire["scroll"] = invalidScroll
        let data = try JSONSerialization.data(withJSONObject: invalidWire)
        let probe = try JSONDecoder().decode(NativeProbe.self, from: data)
        try check(!probe.valid)
    }
    var badPointWire = validProbeWire
    badPointWire["x"] = centerX + 5
    let badPoint = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: badPointWire))
    try check(!badPoint.valid)
    return passed
}
