import AppKit
import ApplicationServices
import Foundation

private func rowPopupTestRect(_ x: Double, _ y: Double, _ width: Double, _ height: Double) -> HitRect {
    HitRect(CGRect(x: x, y: y, width: width, height: height))
}

private func rowPopupTestObject<T: Encodable>(_ value: T) throws -> Any {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(value), options: [.fragmentsAllowed])
}

private func rowPopupTestScope() -> NativeRowPopupEditScope {
    let tableScope = NativeDeviceContextRowTableScope(
        scroll_path: [
            NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "Preferences content"),
            NativeDeviceContextRowContainerScope(role: "ax_scroll_area", label: "Records")
        ], column_headers: ["Record", "Status", "Updated"])
    let target = NativeDeviceContextRowTargetSpec(table_scope: tableScope, conditions: [
        NativeDeviceContextRowTargetCondition(column_name: "Record", value: .text("North team record 01"))
    ])
    return NativeRowPopupEditScope(application: "Interaction Fixture",
        profile_id: "list04-record-status-en-v1", target: target,
        value_column: "Status", editor_semantic: "record-status-en", editor_label: "Status",
        allowed_choices: ["Open", "Reviewed"], desired_choice: "Reviewed",
        no_unrelated_rows: true, no_unrelated_controls: true)
}

private struct NativeRowPopupTestPackets {
    let scope: NativeRowPopupEditScope
    let opener: NativeProbe
    let choice: NativeProbe
    let openerWire: [String: Any]
    let choiceWire: [String: Any]
}

private func nativeRowPopupTestPackets() throws -> NativeRowPopupTestPackets {
    let scope = rowPopupTestScope()
    let app = NativeDeviceContextApp(bundle_id: "com.lingxi.computer-user.mvp-fixture", pid: 42)
    let windowFrame = rowPopupTestRect(0, 0, 800, 600)
    let outerScrollFrame = rowPopupTestRect(0, 40, 800, 520)
    let viewport = rowPopupTestRect(20, 100, 760, 300)
    let tableFrame = rowPopupTestRect(20, 100, 760, 300)
    let firstRowFrame = rowPopupTestRect(20, 124, 760, 40)
    let secondRowFrame = rowPopupTestRect(20, 164, 760, 40)
    let popupFrame = rowPopupTestRect(650, 70, 120, 24)
    let menuFrame = rowPopupTestRect(650, 94, 130, 60)
    let openItemFrame = rowPopupTestRect(650, 94, 130, 30)
    let reviewedItemFrame = rowPopupTestRect(650, 124, 130, 30)
    let windowID = "window-42"
    let bundle = app.bundle_id
    let tableScope = scope.target.table_scope
    let window = NativeDeviceContextWindow(window_id: windowID, title: "interaction fixture",
        frame: windowFrame, kind: .window, modal: false, owner_bundle_id: bundle)
    let columns = [
        NativeDeviceContextRowColumn(ax_index: 0, header: "Record", frame: rowPopupTestRect(20, 100, 250, 24)),
        NativeDeviceContextRowColumn(ax_index: 1, header: "Status", frame: rowPopupTestRect(270, 100, 250, 24)),
        NativeDeviceContextRowColumn(ax_index: 2, header: "Updated", frame: rowPopupTestRect(520, 100, 260, 24))
    ]
    let selectors = [NativeDeviceContextRowSelectorColumn(ax_index: 0,
        header: "Record", expected_value: .text("North team record 01"))]
    let visibleRows = [
        NativeDeviceContextRowPopupRow(ax_index: 1, frame: firstRowFrame,
            selected: true, selector_values: [.text("North team record 01")]),
        NativeDeviceContextRowPopupRow(ax_index: 2, frame: secondRowFrame,
            selected: false, selector_values: [.text("North team record 02")])
    ]
    let cell = NativeDeviceContextRowPopupCell(row_ax_index: 1, column_ax_index: 1,
        header: "Status", frame: rowPopupTestRect(270, 124, 250, 40), value: .text("Open"))
    let popupFingerprint = NativeBindingFingerprint(app: bundle, app_pid: app.pid,
        window_id: windowID, ancestor_roles: [kAXWindowRole, kAXScrollAreaRole],
        group: nil, role: kAXPopUpButtonRole, subrole: nil, label: "status",
        sibling_index: 1, frame: popupFrame.rounded, scroll_container: "preferences content")
    let popup = NativeDeviceContextRowPopupControl(
        fingerprint: NativeDeviceContextFingerprint(app: bundle, app_pid: app.pid,
            window_id: windowID, ancestor_roles: popupFingerprint.ancestor_roles,
            group: nil, role: kAXPopUpButtonRole, subrole: nil, label: "status",
            sibling_index: 1, frame: popupFrame.rounded),
        frame: popupFrame, enabled: true, in_view: true,
        show_menu_action_available: true, nearest_scroll_container: "preferences content",
        current_value: .text("Open"))
    let outerScroll = NativeDeviceContextObject(role: kAXScrollAreaRole, subrole: nil,
        label: "Preferences content", frame: outerScrollFrame)
    let innerScroll = NativeDeviceContextObject(role: kAXScrollAreaRole, subrole: nil,
        label: "Records", frame: viewport)
    let table = NativeDeviceContextObject(role: kAXTableRole, subrole: nil,
        label: "Records", frame: tableFrame)
    let process = NativeMenuProcessIdentity(pid: app.pid, start_seconds: 1_700_000_000, start_micros: 123_456)
    let anchor = NativeRowPopupAnchor(anchor_id: "popup-anchor-1", source_session_id: "source-session-1",
        anchor_revision: 1, process: process, origin_window_id: windowID,
        origin_window_frame: windowFrame, popup_fingerprint: popupFingerprint,
        popup_frame: popupFrame, verified_source_sequence: 10, verified_observed_ms: 1_000,
        continuity: "observed_lifetime")
    let menuFingerprint = NativeBindingFingerprint(app: bundle, app_pid: app.pid,
        window_id: windowID, ancestor_roles: popupFingerprint.ancestor_roles + [kAXPopUpButtonRole],
        group: nil, role: kAXMenuRole, subrole: nil, label: "", sibling_index: 0,
        frame: menuFrame.rounded, scroll_container: nil)
    let drawingWindow = NativeMenuDrawingWindow(window_id: 99, owner_pid: app.pid,
        layer: 101, frame: menuFrame)
    let menuContext = NativeRowPopupMenuContext(context_id: "popup-menu-context-1",
        source_session_id: anchor.source_session_id, opener: anchor,
        menu_fingerprint: menuFingerprint, menu_frame: menuFrame, drawing_window: drawingWindow)
    let opening = NativeMenuOpeningRef(attempt_id: "attempt-list04-1",
        intent_id: "list04-open-intent", attempt_deadline_ms: 1_500)
    let openItemFingerprint = NativeBindingFingerprint(app: bundle, app_pid: app.pid,
        window_id: windowID, ancestor_roles: menuFingerprint.ancestor_roles + [kAXMenuRole],
        group: nil, role: kAXMenuItemRole, subrole: nil, label: "open",
        sibling_index: 0, frame: openItemFrame.rounded, scroll_container: nil)
    let reviewedItemFingerprint = NativeBindingFingerprint(app: bundle, app_pid: app.pid,
        window_id: windowID, ancestor_roles: menuFingerprint.ancestor_roles + [kAXMenuRole],
        group: nil, role: kAXMenuItemRole, subrole: nil, label: "reviewed",
        sibling_index: 1, frame: reviewedItemFrame.rounded, scroll_container: nil)
    let itemScope = NativeRowPopupBindingScope.item(menuContext, opening)
    let choiceStage = NativeDeviceContextRowPopupStage.choice(
        menuFingerprint: NativeDeviceContextFingerprint(app: bundle, app_pid: app.pid,
            window_id: windowID, ancestor_roles: menuFingerprint.ancestor_roles,
            group: nil, role: kAXMenuRole, subrole: nil, label: "",
            sibling_index: 0, frame: menuFrame.rounded),
        menuFrame: menuFrame, drawingWindow: drawingWindow,
        items: [
            NativeDeviceContextRowPopupMenuItem(fingerprint: NativeDeviceContextFingerprint(
                app: bundle, app_pid: app.pid, window_id: windowID,
                ancestor_roles: openItemFingerprint.ancestor_roles, group: nil,
                role: kAXMenuItemRole, subrole: nil, label: "open", sibling_index: 0,
                frame: openItemFrame.rounded), frame: openItemFrame, label: "Open",
                direct_child: true, enabled: true, in_view: true),
            NativeDeviceContextRowPopupMenuItem(fingerprint: NativeDeviceContextFingerprint(
                app: bundle, app_pid: app.pid, window_id: windowID,
                ancestor_roles: reviewedItemFingerprint.ancestor_roles, group: nil,
                role: kAXMenuItemRole, subrole: nil, label: "reviewed", sibling_index: 1,
                frame: reviewedItemFrame.rounded), frame: reviewedItemFrame, label: "Reviewed",
                direct_child: true, enabled: true, in_view: true)
        ])

    func witness(stage: NativeDeviceContextRowPopupStage) -> NativeDeviceContextWitness {
        .rowPopupEditV1(NativeDeviceContextRowPopupEditV1(stage: stage, app: app, window: window,
            table: table, scroll_path: [outerScroll, innerScroll], viewport_frame: viewport,
            table_scope: tableScope, ordered_columns: columns, selector_columns: selectors,
            visible_rows: visibleRows, status_cell: cell, popup: popup))
    }

    func proof(popupBindingScope: NativeRowPopupBindingScope, fingerprint: NativeBindingFingerprint,
               frame: HitRect, sequence: UInt64, suffix: String) -> NativeSourceProof {
        NativeSourceProof(binding: "binding-\(suffix)", instance: "instance-\(suffix)",
            snapshot_id: "snapshot-\(suffix)", environment_revision: 1, layer_revision: 1,
            fingerprint: fingerprint, display_frame: frame,
            continuity: NativeBindingContinuityProof(kind: .readScoped, source_sequence: sequence,
                context_digest: "bc1:" + String(repeating: suffix == "choice" ? "b" : "a", count: 64),
                scope: .rowPopupEdit(scope)),
            menu_scope: nil, focus_scope: nil, row_popup_scope: popupBindingScope,
            modal_scope: nil)
    }

    func request(purpose: String, action: String,
                 contextWitness: NativeDeviceContextWitness, sourceProof: NativeSourceProof,
                 requestID: String, intentID: String, permitID: String,
                 sequence: UInt64, observed: UInt64, started: UInt64,
                 validUntil: UInt64, commandEnd: UInt64, x: Double, y: Double) throws -> [String: Any] {
        [
            "request_id": requestID, "intent_id": intentID, "attempt_id": "attempt-list04-1",
            "task_id": "root-list04", "task_revision": 1, "root_epoch": 1,
            "permit": ["id": permitID, "generation": 1], "stop_seq": 1, "guard_revision": 1,
            "clock_domain": "macos/7/wall", "surface": ["id": "native-surface", "epoch": 7],
            "evidence_id": "evidence-\(requestID)", "intent_evidence_id": "intent-proof-\(requestID)",
            "source_sequence": sequence, "observed_ms": observed,
            "valid_until_ms": validUntil, "command_end_ms": commandEnd,
            "started_ms": started, "duration_ms": commandEnd - started, "latest_start_ms": started,
            "row_popup_proof": try rowPopupTestObject(sourceProof),
            "context_witness": try rowPopupTestObject(contextWitness),
            "binding_digest": sourceProof.fingerprint.digest,
            "dependencies": ["authorization": 1, "binding": 1, "focus": 1, "geometry": 1, "layer": 1],
            "purpose": purpose, "action": action, "x": x, "y": y
        ]
    }

    let openScope = NativeRowPopupBindingScope.opener(anchor, 1_500)
    let openWitness = witness(stage: .opener)
    let openProof = proof(popupBindingScope: openScope, fingerprint: popupFingerprint,
        frame: popupFrame, sequence: 10, suffix: "open")
    let openerWire = try request(purpose: "row_popup_edit_open", action: "ax_show_menu",
        contextWitness: openWitness, sourceProof: openProof,
        requestID: "list04-open-request", intentID: "list04-open-intent", permitID: "list04-open-permit",
        sequence: 10, observed: 1_000, started: 1_000, validUntil: 1_100, commandEnd: 1_100,
        x: popupFrame.x + popupFrame.width / 2, y: popupFrame.y + popupFrame.height / 2)
    let choiceWitness = witness(stage: choiceStage)
    let choiceProof = proof(popupBindingScope: itemScope, fingerprint: reviewedItemFingerprint,
        frame: reviewedItemFrame, sequence: 11, suffix: "choice")
    let choiceWire = try request(purpose: "row_popup_edit_choice", action: "ax_menu_press",
        contextWitness: choiceWitness, sourceProof: choiceProof,
        requestID: "list04-choice-request", intentID: "list04-choice-intent", permitID: "list04-choice-permit",
        sequence: 11, observed: 1_030, started: 1_030, validUntil: 1_120, commandEnd: 1_130,
        x: reviewedItemFrame.x + reviewedItemFrame.width / 2,
        y: reviewedItemFrame.y + reviewedItemFrame.height / 2)
    let openerData = try JSONSerialization.data(withJSONObject: openerWire, options: [.sortedKeys])
    let choiceData = try JSONSerialization.data(withJSONObject: choiceWire, options: [.sortedKeys])
    let opener = try JSONDecoder().decode(NativeProbe.self, from: openerData)
    let choice = try JSONDecoder().decode(NativeProbe.self, from: choiceData)
    return NativeRowPopupTestPackets(scope: scope, opener: opener, choice: choice,
        openerWire: openerWire, choiceWire: choiceWire)
}

/// Content-free stage flags for a failed synthetic request. Keep this in the
/// self-test so native authorization failures are diagnosable without logging
/// AX labels, identifiers, or request payloads.
private func rowPopupValidityStageSummary(_ probe: NativeProbe) -> String {
    let fp = probe.original_proof.fingerprint
    let witness = probe.context_witness
    let editScope: NativeRowPopupEditScope?
    if case .rowPopupEdit(let scope) = probe.current_proof.continuity.scope {
        editScope = scope
    } else {
        editScope = nil
    }
    let popupContext = witness.rowPopupEdit
    let popupBindingScope = probe.current_proof.row_popup_scope
    let executionMode = nativeRequestExecutionModeIsValid(
        executionDomain: probe.execution_domain, purpose: probe.purpose, action: probe.action,
        coordinateSpace: probe.coordinate_space, contextWitness: witness,
        originalScope: probe.original_proof.continuity.scope,
        currentScope: probe.current_proof.continuity.scope)
    let sourceScope = probe.original_proof.continuity.scope.supportsRowPopupEdit(witness: witness)
        && probe.current_proof.continuity.scope.supportsRowPopupEdit(witness: witness)
    let dependenciesValid = probe.dependencies.count > 0 && probe.dependencies.count <= 16
        && probe.dependencies.allSatisfy { nativeID($0.key) && $0.key.utf8.count <= 64 && $0.value > 0 }
        && ["focus", "layer", "binding", "authorization", "geometry"].allSatisfy {
            probe.dependencies[$0] != nil
        }
    let readScopedContinuity = probe.original_proof.continuity.kind == .readScoped
        && probe.current_proof.continuity.kind == .readScoped
        && probe.original_proof.continuity.source_sequence == probe.source_sequence
        && probe.current_proof.continuity.source_sequence == probe.source_sequence
        && probe.current_proof.continuity == probe.original_proof.continuity
        && probe.current_proof.snapshot_id == probe.original_proof.snapshot_id
        && probe.current_proof.environment_revision == probe.original_proof.environment_revision
        && probe.current_proof == probe.original_proof
    let coordinatesValid = probe.x.isFinite && probe.y.isFinite
        && probe.original_proof.display_frame.contains(x: probe.x, y: probe.y)
    let timingValid = probe.valid_until_ms <= probe.command_end_ms
        && probe.observed_ms < probe.valid_until_ms
        && probe.duration_ms > 0 && probe.duration_ms <= 1_500
        && probe.started_ms <= probe.latest_start_ms
        && probe.started_ms <= UInt64.max - probe.duration_ms
        && probe.command_end_ms == probe.started_ms + probe.duration_ms
    let popupScopeValid = editScope?.valid == true
    let popupContextMatchesScope = {
        guard let popupContext, let editScope else { return false }
        return popupContext.valid(for: editScope)
    }()
    let popupScopeMatchesStage = {
        guard let popupContext, let popupBindingScope else { return false }
        return popupBindingScope.matchesStage(popupContext)
    }()
    let popupProofScopeAllows = {
        guard let editScope, let popupBindingScope else { return false }
        return popupBindingScope.allows(probe.current_proof, editScope: editScope)
    }()
    let popupSequenceFence = {
        guard let popupBindingScope else { return false }
        switch popupBindingScope {
        case .opener(let anchor, _):
            return anchor.verified_source_sequence == probe.source_sequence
                && anchor.verified_observed_ms == probe.observed_ms
        case .item(let context, _):
            return probe.source_sequence > context.opener.verified_source_sequence
                && probe.observed_ms > context.opener.verified_observed_ms
        }
    }()
    let popupDeadlineFence = {
        guard let popupBindingScope else { return false }
        return probe.command_end_ms <= popupBindingScope.attemptDeadline
            && probe.valid_until_ms <= popupBindingScope.attemptDeadline
    }()
    let popupPayloadClean = probe.mouse == nil && probe.value == nil && probe.scroll == nil && probe.key == nil
    let popupPurposeActionMatchesStage: Bool
    switch (probe.purpose, probe.action, popupContext?.stage) {
    case ("row_popup_edit_open", "ax_show_menu", .some(.opener)):
        popupPurposeActionMatchesStage = true
    case ("row_popup_edit_choice", "ax_menu_press", .some(.choice(_, _, _, _))):
        popupPurposeActionMatchesStage = true
    default:
        popupPurposeActionMatchesStage = false
    }
    let popupTargetGeometryMatches: Bool
    if let proof = popupBindingScope {
        switch proof {
        case .opener:
            popupTargetGeometryMatches = probe.original_proof.fingerprint.role == kAXPopUpButtonRole
                && probe.x == probe.original_proof.display_frame.x + probe.original_proof.display_frame.width / 2
                && probe.y == probe.original_proof.display_frame.y + probe.original_proof.display_frame.height / 2
        case .item:
            popupTargetGeometryMatches = probe.original_proof.fingerprint.role == kAXMenuItemRole
                && probe.original_proof.fingerprint.label == bindingLabel(editScope?.desired_choice ?? "")
                && probe.x == probe.original_proof.display_frame.x + probe.original_proof.display_frame.width / 2
                && probe.y == probe.original_proof.display_frame.y + probe.original_proof.display_frame.height / 2
        }
    } else {
        popupTargetGeometryMatches = false
    }
    var flags: [String: Bool] = [:]
    flags["identity"] = [probe.request_id, probe.intent_id, probe.task_id, probe.evidence_id,
        probe.intent_evidence_id, probe.permit.id, probe.surface.id].allSatisfy(nativeID)
        && (probe.attempt_id.map(nativeID) ?? true)
    flags["revisions"] = probe.task_revision > 0 && probe.root_epoch > 0
        && probe.permit.generation > 0 && probe.surface.epoch > 0
    flags["original_proof"] = probe.original_proof.valid
    flags["current_proof"] = probe.current_proof.valid
    flags["same_instance"] = probe.original_proof.sameInstance(probe.current_proof)
    flags["witness"] = witness.valid
    flags["witness_scope"] = popupContextMatchesScope
    flags["witness_action"] = witness.supportsNativeInput(action: probe.action)
        && witness.supportsAction(probe.action)
    flags["binding"] = witness.matchesBinding(probe.current_proof.fingerprint,
        displayFrame: probe.current_proof.display_frame)
    flags["proof_scopes"] = witness.matchesScopes(menuScope: probe.current_proof.menu_scope,
        focusScope: probe.current_proof.focus_scope, rowPopupScope: probe.current_proof.row_popup_scope)
    flags["environment_revision"] = probe.current_proof.environment_revision >= probe.original_proof.environment_revision
    flags["execution_mode"] = executionMode
    flags["source_scope"] = sourceScope
    flags["row_popup_context"] = probe.validRowPopupContextRequest
    flags["static_edit_scope"] = popupScopeValid
    flags["dynamic_proof_scope"] = popupProofScopeAllows
    flags["stage_match"] = popupScopeMatchesStage
    flags["sequence_fence"] = popupSequenceFence
    flags["attempt_deadline"] = popupDeadlineFence
    flags["empty_payload"] = popupPayloadClean
    flags["purpose_action_stage"] = popupPurposeActionMatchesStage
    flags["target_geometry"] = popupTargetGeometryMatches
    flags["read_scoped_continuity"] = readScopedContinuity
    flags["binding_digest"] = probe.binding_digest == fp.digest
    flags["window_identity"] = fp.app_pid <= UInt32(Int32.max)
        && fp.window_id.hasPrefix("window-")
        && UInt32(fp.window_id.dropFirst(7)).map({ $0 > 0 }) == true
    flags["no_competing_special_route"] = !probe.claimsBackgroundAX && !probe.claimsRowViewportScroll
    flags["dependencies"] = dependenciesValid
    flags["menu_focus_provenance"] = probe.validMenuProvenance && probe.validFocusProvenance
    flags["action"] = probe.validAction
    flags["coordinates"] = coordinatesValid
    flags["timing"] = timingValid
    flags["overall"] = probe.valid
    return flags.keys.sorted().map { key in
        "\(key)=\(flags[key] == true ? 1 : 0)"
    }.joined(separator: " ")
}

func runRowPopupTests(startingAt offset: Int) throws -> Int {
    var checked = 0
    var failures: [(check: Int, line: UInt)] = []
    func check(_ condition: @autoclosure () throws -> Bool, line: UInt = #line) throws {
        checked += 1
        let succeeded = try condition()
        if !succeeded {
            failures.append((check: checked, line: line))
        }
    }
    func reportFailures() {
        for failure in failures {
            let message = "device self-test failed at RowPopupTests.swift:\(failure.line) (check \(offset + failure.check))\n"
            FileHandle.standardError.write(Data(message.utf8))
        }
    }

    let fixture = try nativeRowPopupTestPackets()
    let openerData = try JSONSerialization.data(withJSONObject: fixture.openerWire, options: [.sortedKeys])
    let choiceData = try JSONSerialization.data(withJSONObject: fixture.choiceWire, options: [.sortedKeys])
    let openControlLine = try JSONSerialization.data(withJSONObject: [
        "protocol_version": 1, "session_epoch": 7, "command": "atomic_submit", "probe": fixture.openerWire
    ], options: [.sortedKeys])
    let choiceControlLine = try JSONSerialization.data(withJSONObject: [
        "protocol_version": 1, "session_epoch": 7, "command": "atomic_submit", "probe": fixture.choiceWire
    ], options: [.sortedKeys])
    try check(strictProbeFields(fixture.openerWire))
    try check(strictProbeFields(fixture.choiceWire))
    try check(openerData.count <= 8_192 && choiceData.count <= 8_192)
    try check(openControlLine.count + 1 <= 8_192 && choiceControlLine.count + 1 <= 8_192)
    if !fixture.opener.valid {
        FileHandle.standardError.write(Data("LIST04 opener validity stages: \(rowPopupValidityStageSummary(fixture.opener))\n".utf8))
    }
    if !fixture.choice.valid {
        FileHandle.standardError.write(Data("LIST04 choice validity stages: \(rowPopupValidityStageSummary(fixture.choice))\n".utf8))
    }
    try check(fixture.opener.valid)
    try check(fixture.choice.valid)
    try check(fixture.opener.original_proof == fixture.opener.current_proof
        && fixture.choice.original_proof == fixture.choice.current_proof)
    try check((fixture.openerWire["original_proof"] == nil && fixture.openerWire["current_proof"] == nil)
        && (fixture.choiceWire["original_proof"] == nil && fixture.choiceWire["current_proof"] == nil))
    try check(fixture.choice.current_proof.fingerprint.label == "reviewed"
        && fixture.choice.current_proof.row_popup_scope?.allows(fixture.choice.current_proof, editScope: fixture.scope) == true)
    var wrongCaseRawItem = fixture.choiceWire
    if var witness = wrongCaseRawItem["context_witness"] as? [String: Any],
       var stage = witness["stage"] as? [String: Any],
       var stageItems = stage["items"] as? [[String: Any]], stageItems.count == 2 {
        // The witness stage nests the menu census under `stage`; preserve the
        // exact item fingerprint while altering only the public, raw label.
        stageItems[1]["label"] = "reviewed"
        stage["items"] = stageItems
        witness["stage"] = stage
        wrongCaseRawItem["context_witness"] = witness
    }
    let wrongCaseRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: wrongCaseRawItem))
    try check(!wrongCaseRequest.valid)

    var mixedProofFields = fixture.choiceWire
    mixedProofFields["original_proof"] = mixedProofFields["row_popup_proof"]
    mixedProofFields["current_proof"] = mixedProofFields["row_popup_proof"]
    try check(!strictProbeFields(mixedProofFields))
    var compactOnGenericPurpose = fixture.choiceWire
    compactOnGenericPurpose["purpose"] = "target_input"
    try check(!strictProbeFields(compactOnGenericPurpose))
    var unknownCompactPurpose = fixture.choiceWire
    unknownCompactPurpose["purpose"] = "row_popup_edit_unknown"
    try check(!strictProbeFields(unknownCompactPurpose))
    var extraProofField = fixture.choiceWire
    if var proof = extraProofField["row_popup_proof"] as? [String: Any] {
        proof["unexpected"] = true
        extraProofField["row_popup_proof"] = proof
    }
    try check(!strictProbeFields(extraProofField))

    var wrongAction = fixture.choiceWire
    wrongAction["action"] = "ax_show_menu"
    let wrongActionRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: wrongAction))
    try check(!strictProbeFields(wrongAction) && !wrongActionRequest.valid)
    var wrongPurpose = fixture.openerWire
    wrongPurpose["purpose"] = "row_popup_edit_choice"
    wrongPurpose["action"] = "ax_menu_press"
    let wrongPurposeRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: wrongPurpose))
    // The wire pair is structurally valid; the opener proof/witness must still
    // fail semantic validation when relabeled as a menu-choice request.
    try check(strictProbeFields(wrongPurpose) && !wrongPurposeRequest.valid)

    var wrongAttempt = fixture.choiceWire
    wrongAttempt["attempt_id"] = "different-attempt"
    let wrongAttemptRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: wrongAttempt))
    try check(!wrongAttemptRequest.validRowPopupContextRequest)
    var staleSequence = fixture.choiceWire
    staleSequence["source_sequence"] = 10
    if var proof = staleSequence["row_popup_proof"] as? [String: Any],
       var continuity = proof["continuity"] as? [String: Any] {
        continuity["source_sequence"] = 10
        proof["continuity"] = continuity
        staleSequence["row_popup_proof"] = proof
    }
    let staleSequenceRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: staleSequence))
    try check(!staleSequenceRequest.validRowPopupContextRequest)
    var staleObserved = fixture.choiceWire
    staleObserved["observed_ms"] = 1_000
    staleObserved["started_ms"] = 1_000
    staleObserved["valid_until_ms"] = 1_100
    staleObserved["command_end_ms"] = 1_100
    staleObserved["latest_start_ms"] = 1_000
    let staleObservedRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: staleObserved))
    try check(!staleObservedRequest.validRowPopupContextRequest)

    let choiceContext = fixture.choice.context_witness.rowPopupEdit!
    let itemScope = fixture.choice.current_proof.row_popup_scope!
    var wrongMenuFrame = choiceContext
    if case .choice(let menuFingerprint, let menuFrame, let drawing, let items) = choiceContext.stage {
        let shifted = rowPopupTestRect(menuFrame.x + 1, menuFrame.y, menuFrame.width, menuFrame.height)
        wrongMenuFrame = NativeDeviceContextRowPopupEditV1(stage: .choice(menuFingerprint: menuFingerprint,
            menuFrame: shifted, drawingWindow: drawing, items: items), app: choiceContext.app,
            window: choiceContext.window, table: choiceContext.table, scroll_path: choiceContext.scroll_path,
            viewport_frame: choiceContext.viewport_frame, table_scope: choiceContext.table_scope,
            ordered_columns: choiceContext.ordered_columns, selector_columns: choiceContext.selector_columns,
            visible_rows: choiceContext.visible_rows, status_cell: choiceContext.status_cell,
            popup: choiceContext.popup)
    }
    try check(!itemScope.matchesStage(wrongMenuFrame))

    var ledger = NativeAuthorityLedger()
    let surface = NativeSurface(id: "native-surface", epoch: 7)
    let clock = NativeAuthorityClock(origin: 0, surface: surface, domain: "macos/7/wall",
        epoch: 7, wall: 1_000, uptime: 500)!
    try check(ledger.configure(clock))
    let (openTicket, openOutcome) = ledger.admit(fixture.opener, now: 500, wall: 1_000)
    try check(openOutcome == "eligible" && openTicket != nil)
    guard let openTicket else { reportFailures(); throw DeviceTestFailure(check: offset + checked + 1) }
    try check(ledger.commit(openTicket, now: 510, wall: 1_010) == nil)
    var appliedOpen = NativeSubmitResponse(session_epoch: 7, request_id: fixture.opener.request_id,
        outcome: "applied", reason: "pure LIST-04 audit test")
    appliedOpen.submitted = true
    appliedOpen.returned_ms = 1_020
    try check(ledger.recordRowPopupOpening(openTicket, response: appliedOpen))
    let (choiceTicket, choiceOutcome) = ledger.admit(fixture.choice, now: 530, wall: 1_030)
    try check(choiceOutcome == "eligible" && choiceTicket != nil)
    guard let choiceTicket else { reportFailures(); throw DeviceTestFailure(check: offset + checked + 1) }
    try check(ledger.commit(choiceTicket, now: 540, wall: 1_040) == nil)

    var duplicateChoice = fixture.choiceWire
    duplicateChoice["request_id"] = "list04-choice-replay"
    duplicateChoice["intent_id"] = "list04-choice-replay-intent"
    duplicateChoice["evidence_id"] = "evidence-list04-choice-replay"
    duplicateChoice["intent_evidence_id"] = "intent-proof-list04-choice-replay"
    duplicateChoice["permit"] = ["id": "list04-choice-replay-permit", "generation": 1]
    let duplicateChoiceRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: duplicateChoice))
    try check(ledger.admit(duplicateChoiceRequest, now: 550, wall: 1_050).0 == nil)

    var substitutedAnchor = fixture.choiceWire
    if var proof = substitutedAnchor["row_popup_proof"] as? [String: Any],
       var popupScope = proof["row_popup_scope"] as? [String: Any],
       var context = popupScope["context"] as? [String: Any],
       var opener = context["opener"] as? [String: Any] {
        opener["anchor_id"] = "substituted-anchor"
        context["opener"] = opener
        popupScope["context"] = context
        proof["row_popup_scope"] = popupScope
        substitutedAnchor["row_popup_proof"] = proof
    }
    substitutedAnchor["request_id"] = "list04-choice-substituted-anchor"
    substitutedAnchor["intent_id"] = "list04-choice-substituted-anchor-intent"
    substitutedAnchor["permit"] = ["id": "list04-choice-substituted-anchor-permit", "generation": 1]
    let substitutedAnchorRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: substitutedAnchor))
    try check(substitutedAnchorRequest.valid
        && ledger.admit(substitutedAnchorRequest, now: 550, wall: 1_050).0 == nil)

    var unknownLedger = NativeAuthorityLedger()
    _ = unknownLedger.configure(clock)
    let (unknownOpen, unknownOpenOutcome) = unknownLedger.admit(fixture.opener, now: 500, wall: 1_000)
    try check(unknownOpenOutcome == "eligible" && unknownOpen != nil)
    guard let unknownOpen else { reportFailures(); throw DeviceTestFailure(check: offset + checked + 1) }
    try check(unknownLedger.commit(unknownOpen, now: 510, wall: 1_010) == nil)
    var unknownReceipt = appliedOpen
    unknownReceipt.outcome = "unknown"
    try check(!unknownLedger.recordRowPopupOpening(unknownOpen, response: unknownReceipt))
    try check(unknownLedger.admit(fixture.choice, now: 530, wall: 1_030).0 == nil)
    var duplicateOpen = fixture.openerWire
    duplicateOpen["request_id"] = "list04-open-replay"
    duplicateOpen["intent_id"] = "list04-open-replay-intent"
    duplicateOpen["evidence_id"] = "evidence-list04-open-replay"
    duplicateOpen["intent_evidence_id"] = "intent-proof-list04-open-replay"
    duplicateOpen["permit"] = ["id": "list04-open-replay-permit", "generation": 1]
    let duplicateOpenRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: duplicateOpen))
    try check(unknownLedger.admit(duplicateOpenRequest, now: 550, wall: 1_050).0 == nil)

    var stoppedLedger = NativeAuthorityLedger()
    _ = stoppedLedger.configure(clock)
    let (stoppedOpen, _) = stoppedLedger.admit(fixture.opener, now: 500, wall: 1_000)
    guard let stoppedOpen else { reportFailures(); throw DeviceTestFailure(check: offset + checked + 1) }
    _ = stoppedLedger.commit(stoppedOpen, now: 510, wall: 1_010)
    _ = stoppedLedger.recordRowPopupOpening(stoppedOpen, response: appliedOpen)
    var stoppedChoice = fixture.choiceWire
    stoppedChoice["request_id"] = "list04-choice-after-stop"
    stoppedChoice["intent_id"] = "list04-choice-after-stop-intent"
    stoppedChoice["permit"] = ["id": "list04-choice-after-stop-permit", "generation": 1]
    stoppedChoice["guard_revision"] = 2
    let stoppedRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: stoppedChoice))
    try check(stoppedLedger.admit(stoppedRequest, now: 530, wall: 1_030).0 == nil)

    var receiptFenceLedger = NativeAuthorityLedger()
    _ = receiptFenceLedger.configure(clock)
    let (receiptOpen, _) = receiptFenceLedger.admit(fixture.opener, now: 500, wall: 1_000)
    guard let receiptOpen else { reportFailures(); throw DeviceTestFailure(check: offset + checked + 1) }
    _ = receiptFenceLedger.commit(receiptOpen, now: 510, wall: 1_010)
    _ = receiptFenceLedger.recordRowPopupOpening(receiptOpen, response: appliedOpen)
    var preReceiptChoice = fixture.choiceWire
    preReceiptChoice["request_id"] = "list04-choice-before-open-return"
    preReceiptChoice["intent_id"] = "list04-choice-before-open-return-intent"
    preReceiptChoice["permit"] = ["id": "list04-choice-before-open-return-permit", "generation": 1]
    preReceiptChoice["observed_ms"] = 1_010
    preReceiptChoice["started_ms"] = 1_010
    preReceiptChoice["latest_start_ms"] = 1_010
    preReceiptChoice["valid_until_ms"] = 1_110
    preReceiptChoice["command_end_ms"] = 1_110
    let preReceiptRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: preReceiptChoice))
    try check(preReceiptRequest.valid && receiptFenceLedger.admit(preReceiptRequest, now: 510, wall: 1_010).0 == nil)

    guard failures.isEmpty else {
        reportFailures()
        throw DeviceTestFailure(check: offset + failures[0].check)
    }
    return checked
}
