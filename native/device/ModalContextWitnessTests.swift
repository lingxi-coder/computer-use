import Foundation
import ApplicationServices

private func modalTestRect(_ x: Double, _ y: Double, _ width: Double, _ height: Double) -> HitRect {
    HitRect(CGRect(x: x, y: y, width: width, height: height))
}

private let modalTestBundle = "com.lingxi.computer-user.mvp-fixture"
private let modalTestPID: UInt32 = 4242
private let modalTestParentID = "window-42"
private let modalTestSheetID = "window-43"
private let modalTestParentFrame = modalTestRect(0, 0, 800, 600)
private let modalTestSheetFrame = modalTestRect(100, 100, 500, 320)

private func modalTestFingerprint(role: String, label: String, frame: HitRect,
                                  ancestors: [String] = [kAXWindowRole, kAXSheetRole, kAXGroupRole],
                                  index: UInt32 = 0) -> NativeDeviceContextFingerprint {
    NativeDeviceContextFingerprint(app: modalTestBundle, app_pid: modalTestPID,
        window_id: modalTestSheetID, ancestor_roles: ancestors, group: nil,
        role: role, subrole: nil, label: bindingLabel(label), sibling_index: index,
        frame: frame.rounded)
}

private func modalTestScopeButton() -> NativeModalAllowedScope {
    .dismissNotice(application: "Interaction Fixture", modal: "Session notice", control: "Continue",
        background: .unchanged, noUnrelatedControls: true)
}

private func modalTestScopeCategory() -> NativeModalAllowedScope {
    .setReminderCategory(application: "Interaction Fixture", modal: "Create reminder",
        control: "Reminder category", desired: "Work", noUnrelatedControls: true)
}

private func modalTestActionName(_ purpose: String, _ action: String,
                                _ stage: NativeDeviceContextModalStage) -> String? {
    nativeModalAXAction(purpose: purpose, action: action, stage: stage).map { $0 as String }
}

private func modalTestSourceFingerprint(_ device: NativeDeviceContextFingerprint) -> NativeBindingFingerprint {
    NativeBindingFingerprint(app: device.app, app_pid: device.app_pid,
        window_id: device.window_id, ancestor_roles: device.ancestor_roles, group: device.group,
        role: device.role, subrole: device.subrole, label: device.label,
        sibling_index: device.sibling_index, frame: device.frame, scroll_container: nil)
}

private func modalTestSourceProof(
    allowed: NativeModalAllowedScope,
    modalScope: NativeModalBindingScope,
    fingerprint: NativeBindingFingerprint,
    displayFrame: HitRect,
    sequence: UInt64,
    suffix: String
) -> NativeSourceProof {
    NativeSourceProof(binding: allowed.semanticID, instance: "instance-modal-\(suffix)",
        snapshot_id: "snapshot-modal-\(suffix)", environment_revision: 1, layer_revision: 1,
        fingerprint: fingerprint, display_frame: displayFrame,
        continuity: NativeBindingContinuityProof(kind: .readScoped, source_sequence: sequence,
            context_digest: "bc1:" + String(repeating: suffix == "choice" ? "b" : "a", count: 64),
            scope: .modalV1(allowed)),
        menu_scope: nil, focus_scope: nil, row_popup_scope: nil, modal_scope: modalScope)
}

private func modalTestEncodedObject<T: Encodable>(_ value: T) throws -> Any {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
}

private func modalTestRequestWire(
    proof: NativeSourceProof,
    witness: NativeDeviceContextModalV1,
    purpose: String,
    action: String,
    requestID: String,
    intentID: String,
    sequence: UInt64,
    observed: UInt64,
    started: UInt64,
    validUntil: UInt64,
    commandEnd: UInt64
) throws -> [String: Any] {
    let frame = proof.display_frame
    return [
        "request_id": requestID, "intent_id": intentID, "attempt_id": "attempt-modal-1",
        "task_id": "root-modal-1", "task_revision": 2, "root_epoch": 3,
        "permit": ["id": "permit-\(requestID)", "generation": 1],
        "stop_seq": 4, "guard_revision": 5,
        "clock_domain": "macos/7/wall", "surface": ["id": "native-surface", "epoch": 7],
        "evidence_id": "evidence-\(requestID)", "intent_evidence_id": "intent-proof-\(requestID)",
        "source_sequence": sequence, "observed_ms": observed,
        "valid_until_ms": validUntil, "command_end_ms": commandEnd,
        "started_ms": started, "duration_ms": commandEnd - started, "latest_start_ms": started,
        "modal_proof": try modalTestEncodedObject(proof),
        "context_witness": try modalTestEncodedObject(NativeDeviceContextWitness.modalSheetV1(witness)),
        "binding_digest": proof.fingerprint.digest,
        "dependencies": ["authorization": 1, "binding": 1, "focus": 1, "geometry": 1, "layer": 1],
        "purpose": purpose, "action": action,
        "x": frame.x + frame.width / 2, "y": frame.y + frame.height / 2
    ]
}

private struct ModalTestPackets {
    let button: NativeProbe
    let opener: NativeProbe
    let choice: NativeProbe
    let buttonWire: [String: Any]
    let openerWire: [String: Any]
    let choiceWire: [String: Any]
}

private func modalTestPackets() throws -> ModalTestPackets {
    let buttonScope = modalTestScopeButton()
    let baseButton = modalTestButtonContext()
    let button = NativeDeviceContextModalV1(stage: baseButton.stage, app: baseButton.app,
        parent: baseButton.parent, sheet: baseButton.sheet,
        focused_window_id: baseButton.focused_window_id, controls_complete: true,
        controls: baseButton.controls, verified_source_sequence: 10, verified_observed_ms: 1_000)
    guard case .button(let buttonTarget) = button.stage else { throw DeviceTestFailure(check: 0) }
    let buttonProof = modalTestSourceProof(allowed: buttonScope, modalScope: .button,
        fingerprint: modalTestSourceFingerprint(buttonTarget), displayFrame: button.controls[0].frame,
        sequence: 10, suffix: "button")
    let buttonWire = try modalTestRequestWire(proof: buttonProof, witness: button,
        purpose: "modal_button", action: "ax_press",
        requestID: "modal-button-request", intentID: "modal-button-intent",
        sequence: 10, observed: 1_000, started: 1_000, validUntil: 1_100, commandEnd: 1_100)

    let contexts = modalTestCategoryContexts()
    let openerScope = NativeModalBindingScope.categoryOpener(anchor: contexts.anchor,
        attemptDeadlineMS: 1_500)
    let openerFP = contexts.opener.controls[0].fingerprint
    let openerProof = modalTestSourceProof(allowed: contexts.allowed, modalScope: openerScope,
        fingerprint: modalTestSourceFingerprint(openerFP), displayFrame: contexts.opener.controls[0].frame,
        sequence: 10, suffix: "open")
    let openerWire = try modalTestRequestWire(proof: openerProof, witness: contexts.opener,
        purpose: "modal_category_open", action: "ax_show_menu",
        requestID: "modal-open-request", intentID: "modal-open-intent",
        sequence: 10, observed: 1_000, started: 1_000, validUntil: 1_100, commandEnd: 1_100)

    let opening = NativeMenuOpeningRef(attempt_id: "attempt-modal-1",
        intent_id: "modal-open-intent", attempt_deadline_ms: 1_500)
    let choiceScope = NativeModalBindingScope.categoryChoice(context: contexts.menuContext,
        openedBy: opening)
    guard let selectedItem = contexts.menuContext.items.first(where: { $0.label == "Work" }) else {
        throw DeviceTestFailure(check: 0)
    }
    let choiceProof = modalTestSourceProof(allowed: contexts.allowed, modalScope: choiceScope,
        fingerprint: selectedItem.fingerprint, displayFrame: selectedItem.frame,
        sequence: 11, suffix: "choice")
    let choiceWire = try modalTestRequestWire(proof: choiceProof, witness: contexts.choice,
        purpose: "modal_category_choice", action: "ax_menu_press",
        requestID: "modal-choice-request", intentID: "modal-choice-intent",
        sequence: 11, observed: 1_100, started: 1_100, validUntil: 1_200, commandEnd: 1_200)

    let opener = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: openerWire, options: [.sortedKeys]))
    let choice = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: choiceWire, options: [.sortedKeys]))
    return ModalTestPackets(button: try JSONDecoder().decode(NativeProbe.self,
            from: JSONSerialization.data(withJSONObject: buttonWire, options: [.sortedKeys])),
        opener: opener, choice: choice, buttonWire: buttonWire,
        openerWire: openerWire, choiceWire: choiceWire)
}

private func modalTestButtonContext() -> NativeDeviceContextModalV1 {
    let frame = modalTestRect(240, 260, 180, 32)
    let fingerprint = modalTestFingerprint(role: kAXButtonRole, label: "Continue", frame: frame)
    let control = NativeDeviceContextModalControl(fingerprint: fingerprint, frame: frame,
        enabled: true, in_view: true, secure: false, actions: ["press"], value: nil)
    let parent = NativeDeviceContextWindow(window_id: modalTestParentID, title: nil,
        frame: modalTestParentFrame, kind: .window, modal: false, owner_bundle_id: modalTestBundle)
    let sheetWindow = NativeDeviceContextWindow(window_id: modalTestSheetID, title: "Session notice",
        frame: modalTestSheetFrame, kind: .sheet, modal: true, owner_bundle_id: modalTestBundle)
    return NativeDeviceContextModalV1(stage: .button(target: fingerprint),
        app: NativeDeviceContextApp(bundle_id: modalTestBundle, pid: modalTestPID),
        parent: parent,
        sheet: NativeDeviceContextModalSheet(window: sheetWindow,
            parent_window_id: modalTestParentID, ax_modal: .absent, focused: true),
        focused_window_id: modalTestSheetID, controls_complete: true, controls: [control],
        verified_source_sequence: 7, verified_observed_ms: 800)
}

private struct ModalCategoryTestContexts {
    let allowed: NativeModalAllowedScope
    let opener: NativeDeviceContextModalV1
    let choice: NativeDeviceContextModalV1
    let anchor: NativeModalMenuAnchor
    let menuContext: NativeModalMenuContext
}

private func modalTestCategoryContexts() -> ModalCategoryTestContexts {
    let allowed = modalTestScopeCategory()
    let popupFrame = modalTestRect(220, 210, 220, 32)
    let popupFingerprint = modalTestFingerprint(role: kAXPopUpButtonRole,
        label: "Reminder category", frame: popupFrame)
    let control = NativeDeviceContextModalControl(fingerprint: popupFingerprint, frame: popupFrame,
        enabled: true, in_view: true, secure: false, actions: ["show_menu"], value: .text("Other"))
    let parent = NativeDeviceContextWindow(window_id: modalTestParentID, title: nil,
        frame: modalTestParentFrame, kind: .window, modal: false, owner_bundle_id: modalTestBundle)
    let sheetWindow = NativeDeviceContextWindow(window_id: modalTestSheetID, title: "Create reminder",
        frame: modalTestSheetFrame, kind: .sheet, modal: true, owner_bundle_id: modalTestBundle)
    let opener = NativeDeviceContextModalV1(stage: .categoryOpener(target: popupFingerprint),
        app: NativeDeviceContextApp(bundle_id: modalTestBundle, pid: modalTestPID), parent: parent,
        sheet: NativeDeviceContextModalSheet(window: sheetWindow, parent_window_id: modalTestParentID,
            ax_modal: .falseValue, focused: true), focused_window_id: modalTestSheetID,
        controls_complete: true, controls: [control], verified_source_sequence: 10,
        verified_observed_ms: 1000)

    let process = NativeMenuProcessIdentity(pid: modalTestPID,
        start_seconds: 1_700_000_000, start_micros: 123_456)
    let sourcePopup = NativeBindingFingerprint(app: modalTestBundle, app_pid: modalTestPID,
        window_id: modalTestSheetID, ancestor_roles: [kAXWindowRole, kAXSheetRole, kAXGroupRole],
        group: nil, role: kAXPopUpButtonRole, subrole: nil, label: "reminder category",
        sibling_index: 0, frame: popupFrame.rounded, scroll_container: nil)
    let anchor = NativeModalMenuAnchor(anchor_id: "modal-anchor-1", anchor_revision: 1,
        allowed_scope: allowed, source_session_id: "source-session-1", session_epoch: 3,
        process: process, parent_window_id: modalTestParentID,
        parent_window_frame: modalTestParentFrame, sheet_window_id: modalTestSheetID,
        sheet_frame: modalTestSheetFrame, popup_fingerprint: sourcePopup, popup_frame: popupFrame,
        verified_source_sequence: 10, verified_observed_ms: 1000, continuity: "observed_lifetime")

    let menuFrame = modalTestRect(220, 242, 240, 100)
    let menuSourceFingerprint = NativeBindingFingerprint(app: modalTestBundle, app_pid: modalTestPID,
        window_id: modalTestSheetID,
        ancestor_roles: sourcePopup.ancestor_roles + [kAXPopUpButtonRole], group: nil,
        role: kAXMenuRole, subrole: nil, label: "", sibling_index: 0,
        frame: menuFrame.rounded, scroll_container: nil)
    let drawing = NativeMenuDrawingWindow(window_id: 99, owner_pid: modalTestPID,
        layer: 101, frame: menuFrame)
    let labels = ["Other", "Personal", "Work"]
    let itemFrames = [modalTestRect(225, 248, 230, 30), modalTestRect(225, 278, 230, 30),
        modalTestRect(225, 308, 230, 30)]
    let sourceItems = zip(labels, itemFrames).enumerated().map { index, pair in
        let (label, frame) = pair
        return NativeModalMenuItemProjection(instance_ref: "modal-item-\(index)",
            fingerprint: NativeBindingFingerprint(app: modalTestBundle, app_pid: modalTestPID,
                window_id: modalTestSheetID,
                ancestor_roles: menuSourceFingerprint.ancestor_roles + [kAXMenuRole],
                group: nil, role: kAXMenuItemRole, subrole: nil, label: bindingLabel(label),
                sibling_index: UInt32(index), frame: frame.rounded, scroll_container: nil),
            label: label, frame: frame, direct_child: true, enabled: true, in_view: true)
    }
    let menuContext = NativeModalMenuContext(context_id: "modal-menu-1", opener: anchor,
        source_session_id: anchor.source_session_id, menu_instance_ref: "modal-menu-ref",
        menu_fingerprint: menuSourceFingerprint, menu_frame: menuFrame,
        drawing_window: drawing, items: sourceItems,
        verified_source_sequence: 11, verified_observed_ms: 1100)
    let deviceMenu = NativeDeviceContextFingerprint(app: modalTestBundle, app_pid: modalTestPID,
        window_id: modalTestSheetID,
        ancestor_roles: sourcePopup.ancestor_roles + [kAXPopUpButtonRole],
        group: nil, role: kAXMenuRole, subrole: nil, label: "", sibling_index: 0,
        frame: menuFrame.rounded)
    let deviceItems = zip(labels, itemFrames).enumerated().map { index, pair in
        let (label, frame) = pair
        return NativeDeviceContextModalMenuItem(
            fingerprint: NativeDeviceContextFingerprint(app: modalTestBundle, app_pid: modalTestPID,
                window_id: modalTestSheetID,
                ancestor_roles: menuSourceFingerprint.ancestor_roles + [kAXMenuRole],
                group: nil, role: kAXMenuItemRole, subrole: nil, label: bindingLabel(label),
                sibling_index: UInt32(index), frame: frame.rounded),
            label: bindingLabel(label), frame: frame, direct_child: true, enabled: true, in_view: true)
    }
    let choice = NativeDeviceContextModalV1(
        stage: .categoryChoice(opener: popupFingerprint, menu: deviceMenu,
            menuFrame: menuFrame, drawingWindow: drawing, items: deviceItems),
        app: opener.app, parent: opener.parent, sheet: opener.sheet,
        focused_window_id: opener.focused_window_id, controls_complete: true,
        controls: opener.controls, verified_source_sequence: 11, verified_observed_ms: 1100)
    return ModalCategoryTestContexts(allowed: allowed, opener: opener,
        choice: choice, anchor: anchor, menuContext: menuContext)
}

func runModalContextWitnessTests(startingAt offset: Int) throws -> Int {
    var passed = 0
    func check(_ condition: Bool, sourceLine: UInt = #line) throws {
        guard condition else {
            FileHandle.standardError.write(Data("device self-test failed at ModalContextWitnessTests.swift:\(sourceLine)\n".utf8))
            throw DeviceTestFailure(check: offset + passed + 1)
        }
        passed += 1
    }

    let buttonScope = modalTestScopeButton()
    let button = modalTestButtonContext()
    try check(buttonScope.valid && button.valid(for: buttonScope, pinnedParentWindowID: modalTestParentID))
    try check(!button.valid(for: buttonScope, pinnedParentWindowID: "window-99"))
    try check(NativeModalBindingScope.button.matchesStage(button, allowed: buttonScope))
    try check(modalTestActionName("modal_button", "ax_press", button.stage) == (kAXPressAction as String))
    try check(modalTestActionName("modal_category_open", "ax_show_menu", button.stage) == nil)

    var wrongFocus = NativeDeviceContextModalV1(stage: button.stage, app: button.app,
        parent: button.parent, sheet: button.sheet, focused_window_id: modalTestParentID,
        controls_complete: button.controls_complete, controls: button.controls,
        verified_source_sequence: button.verified_source_sequence,
        verified_observed_ms: button.verified_observed_ms)
    try check(!wrongFocus.valid(for: buttonScope))
    wrongFocus = NativeDeviceContextModalV1(stage: button.stage, app: button.app,
        parent: NativeDeviceContextWindow(window_id: "window-99", title: nil,
            frame: button.parent.frame, kind: .window, modal: false,
            owner_bundle_id: modalTestBundle),
        sheet: NativeDeviceContextModalSheet(window: button.sheet.window,
            parent_window_id: "window-99", ax_modal: .absent, focused: true),
        focused_window_id: button.focused_window_id, controls_complete: button.controls_complete,
        controls: button.controls, verified_source_sequence: button.verified_source_sequence,
        verified_observed_ms: button.verified_observed_ms)
    try check(!wrongFocus.valid(for: buttonScope, pinnedParentWindowID: modalTestParentID))

    let category = modalTestCategoryContexts()
    let sourceChoiceLabel = category.menuContext.items.first(where: { $0.label == "Work" })?.label
    let deviceChoiceLabel: String?
    if case .categoryChoice(_, _, _, _, let items) = category.choice.stage {
        deviceChoiceLabel = items.first(where: { $0.label == "work" })?.label
    } else {
        deviceChoiceLabel = nil
    }
    try check(sourceChoiceLabel == "Work" && deviceChoiceLabel == "work")
    let openerScope = NativeModalBindingScope.categoryOpener(anchor: category.anchor,
        attemptDeadlineMS: 1500)
    try check(category.allowed.valid && category.anchor.valid && category.opener.valid(for: category.allowed,
        pinnedParentWindowID: modalTestParentID))
    try check(openerScope.matchesStage(category.opener, allowed: category.allowed))
    try check(modalTestActionName("modal_category_open", "ax_show_menu",
        category.opener.stage) == (kAXShowMenuAction as String))
    try check(modalTestActionName("modal_category_open", "ax_press",
        category.opener.stage) == nil)

    let opening = NativeMenuOpeningRef(attempt_id: "attempt-modal-1",
        intent_id: "modal-open-intent", attempt_deadline_ms: 1500)
    let choiceScope = NativeModalBindingScope.categoryChoice(context: category.menuContext,
        openedBy: opening)
    try check(category.menuContext.valid && category.choice.valid(for: category.allowed,
        pinnedParentWindowID: modalTestParentID))
    try check(choiceScope.matchesStage(category.choice, allowed: category.allowed))
    try check(modalTestActionName("modal_category_choice", "ax_menu_press",
        category.choice.stage) == (kAXPressAction as String))
    try check(modalTestActionName("modal_category_choice", "ax_show_menu",
        category.choice.stage) == nil)

    let wrongChoice = NativeDeviceContextModalV1(stage: category.choice.stage,
        app: category.choice.app, parent: category.choice.parent,
        sheet: NativeDeviceContextModalSheet(window: category.choice.sheet.window,
            parent_window_id: "window-99", ax_modal: category.choice.sheet.ax_modal, focused: true),
        focused_window_id: category.choice.focused_window_id,
        controls_complete: category.choice.controls_complete, controls: category.choice.controls,
        verified_source_sequence: category.choice.verified_source_sequence,
        verified_observed_ms: category.choice.verified_observed_ms)
    try check(!wrongChoice.valid(for: category.allowed, pinnedParentWindowID: modalTestParentID))
    let packets = try modalTestPackets()
    try check(strictProbeFields(packets.buttonWire))
    try check(strictProbeFields(packets.openerWire))
    try check(strictProbeFields(packets.choiceWire))
    try check(packets.button.valid && packets.opener.valid && packets.choice.valid)
    try check(packets.opener.current_proof.modal_scope == .categoryOpener(
        anchor: category.anchor, attemptDeadlineMS: 1_500))
    try check(packets.choice.current_proof.fingerprint.role == kAXMenuItemRole
        && packets.choice.current_proof.fingerprint.label == "work")
    let encodedChoice = try JSONSerialization.data(withJSONObject: packets.choiceWire)
    try check(encodedChoice.count <= 8_192)
    let choiceControlLine = try JSONSerialization.data(withJSONObject: [
        "protocol_version": 1, "session_epoch": 7, "command": "atomic_submit", "probe": packets.choiceWire
    ])
    try check(choiceControlLine.count + 1 <= 8_192)

    var wrongPurpose = packets.openerWire
    wrongPurpose["purpose"] = "modal_category_choice"
    wrongPurpose["action"] = "ax_menu_press"
    let wrongPurposeRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: wrongPurpose))
    try check(strictProbeFields(wrongPurpose) && !wrongPurposeRequest.valid)
    var wrongSemanticBinding = packets.choiceWire
    if var proof = wrongSemanticBinding["modal_proof"] as? [String: Any] {
        proof["binding"] = "modal-unregistered"
        wrongSemanticBinding["modal_proof"] = proof
    }
    let wrongSemanticRequest = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: wrongSemanticBinding))
    try check(strictProbeFields(wrongSemanticBinding) && !wrongSemanticRequest.valid)
    var mixedModalProof = packets.choiceWire
    mixedModalProof["original_proof"] = mixedModalProof["modal_proof"]
    mixedModalProof["current_proof"] = mixedModalProof["modal_proof"]
    try check(!strictProbeFields(mixedModalProof))
    var genericModalPurpose = packets.choiceWire
    genericModalPurpose["purpose"] = "target_input"
    try check(!strictProbeFields(genericModalPurpose))
    var malformedModalScope = packets.choiceWire
    if var proof = malformedModalScope["modal_proof"] as? [String: Any],
       var continuity = proof["continuity"] as? [String: Any],
       var bindingScope = continuity["scope"] as? [String: Any] {
        bindingScope["untrusted_parent"] = modalTestParentID
        continuity["scope"] = bindingScope
        proof["continuity"] = continuity
        malformedModalScope["modal_proof"] = proof
    }
    try check(!strictProbeFields(malformedModalScope))
    let incomplete = NativeDeviceContextModalV1(stage: .button(target: category.choice.controls[0].fingerprint),
        app: category.choice.app, parent: category.choice.parent, sheet: category.choice.sheet,
        focused_window_id: category.choice.focused_window_id, controls_complete: false,
        controls: category.choice.controls, verified_source_sequence: category.choice.verified_source_sequence,
        verified_observed_ms: category.choice.verified_observed_ms)
    try check(!incomplete.valid(for: category.allowed))

    if case .categoryChoice(let opener, let menu, let menuFrame, let drawing, let items) = category.choice.stage {
        let nonNormalized = items.map { item in
            NativeDeviceContextModalMenuItem(fingerprint: item.fingerprint,
                label: item.label == "work" ? "Work" : item.label, frame: item.frame,
                direct_child: item.direct_child, enabled: item.enabled, in_view: item.in_view)
        }
        let nonNormalizedChoice = NativeDeviceContextModalV1(
            stage: .categoryChoice(opener: opener, menu: menu, menuFrame: menuFrame,
                drawingWindow: drawing, items: nonNormalized),
            app: category.choice.app, parent: category.choice.parent, sheet: category.choice.sheet,
            focused_window_id: category.choice.focused_window_id,
            controls_complete: category.choice.controls_complete, controls: category.choice.controls,
            verified_source_sequence: category.choice.verified_source_sequence,
            verified_observed_ms: category.choice.verified_observed_ms)
        try check(!nonNormalizedChoice.valid(for: category.allowed))
    }

    let data = try JSONEncoder().encode(NativeDeviceContextWitness.modalSheetV1(button))
    try check(data.count <= NativeDeviceContextWitness.modalSheetV1MaximumSerializedBytes)
    let buttonWitnessWire = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    let buttonContextWire = buttonWitnessWire?["context"] as? [String: Any]
    let buttonControlsWire = buttonContextWire?["controls"] as? [[String: Any]]
    try check(buttonControlsWire?.first?["value"] is NSNull)
    let decoded = try JSONDecoder().decode(NativeDeviceContextWitness.self, from: data)
    try check(decoded.modalSheet == button)
    try check(decoded.supportsAction("ax_press") && !decoded.supportsAction("click"))

    var ledger = NativeAuthorityLedger()
    let surface = NativeSurface(id: "native-surface", epoch: 7)
    let clock = NativeAuthorityClock(origin: 0, surface: surface, domain: "macos/7/wall",
        epoch: 7, wall: 1_000, uptime: 500)!
    try check(ledger.configure(clock))
    var buttonLedger = NativeAuthorityLedger()
    try check(buttonLedger.configure(clock))
    let (buttonTicket, buttonOutcome) = buttonLedger.admit(packets.button, now: 500, wall: 1_000)
    try check(buttonOutcome == "eligible" && buttonTicket != nil)
    guard let buttonTicket else { throw DeviceTestFailure(check: offset + passed + 1) }
    try check(buttonLedger.validity(buttonTicket, now: 505, wall: 1_005) == nil)
    var newAttemptButtonWire = packets.buttonWire
    newAttemptButtonWire["request_id"] = "modal-button-new-attempt"
    newAttemptButtonWire["intent_id"] = "modal-button-new-attempt-intent"
    newAttemptButtonWire["attempt_id"] = "attempt-modal-button-new"
    newAttemptButtonWire["evidence_id"] = "evidence-modal-button-new-attempt"
    newAttemptButtonWire["intent_evidence_id"] = "intent-proof-modal-button-new-attempt"
    newAttemptButtonWire["permit"] = ["id": "permit-modal-button-new-attempt", "generation": 1]
    let newAttemptButton = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: newAttemptButtonWire))
    try check(newAttemptButton.valid)
    try check(buttonLedger.admit(newAttemptButton, now: 506, wall: 1_006).0 == nil)
    // The new read fence blocks only a second admission. It does not invalidate
    // the immutable ticket already admitted from that Source read.
    try check(buttonLedger.validity(buttonTicket, now: 507, wall: 1_007) == nil)
    try check(buttonLedger.commit(buttonTicket, now: 510, wall: 1_010) == nil)
    var replayButtonWire = packets.buttonWire
    replayButtonWire["request_id"] = "modal-button-replay"
    replayButtonWire["intent_id"] = "modal-button-replay-intent"
    replayButtonWire["evidence_id"] = "evidence-modal-button-replay"
    replayButtonWire["intent_evidence_id"] = "intent-proof-modal-button-replay"
    replayButtonWire["permit"] = ["id": "permit-modal-button-replay", "generation": 1]
    let replayButton = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: replayButtonWire))
    try check(replayButton.valid && buttonLedger.admit(replayButton, now: 520, wall: 1_020).0 == nil)

    let (openTicket, openOutcome) = ledger.admit(packets.opener, now: 500, wall: 1_000)
    try check(openOutcome == "eligible" && openTicket != nil)
    guard let openTicket else { throw DeviceTestFailure(check: offset + passed + 1) }
    try check(ledger.commit(openTicket, now: 510, wall: 1_010) == nil)
    var missingReceipt = NativeSubmitResponse(session_epoch: 7,
        request_id: packets.opener.request_id, outcome: "applied", reason: "modal test")
    missingReceipt.returned_ms = 1_020
    try check(!ledger.recordModalOpening(openTicket, response: missingReceipt))
    var appliedReceipt = missingReceipt
    appliedReceipt.submitted = true
    try check(ledger.recordModalOpening(openTicket, response: appliedReceipt))
    var duplicateOpenWire = packets.openerWire
    duplicateOpenWire["request_id"] = "modal-open-replay"
    duplicateOpenWire["intent_id"] = "modal-open-replay-intent"
    duplicateOpenWire["attempt_id"] = "attempt-modal-open-retry"
    duplicateOpenWire["evidence_id"] = "evidence-modal-open-replay"
    duplicateOpenWire["intent_evidence_id"] = "intent-proof-modal-open-replay"
    duplicateOpenWire["permit"] = ["id": "permit-modal-open-replay", "generation": 1]
    let duplicateOpen = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: duplicateOpenWire))
    try check(duplicateOpen.valid && ledger.admit(duplicateOpen, now: 520, wall: 1_020).0 == nil)

    let (choiceTicket, choiceOutcome) = ledger.admit(packets.choice, now: 600, wall: 1_100)
    try check(choiceOutcome == "eligible" && choiceTicket != nil)
    guard let choiceTicket else { throw DeviceTestFailure(check: offset + passed + 1) }
    try check(ledger.commit(choiceTicket, now: 610, wall: 1_110) == nil)
    var duplicateChoiceWire = packets.choiceWire
    duplicateChoiceWire["request_id"] = "modal-choice-replay"
    duplicateChoiceWire["intent_id"] = "modal-choice-replay-intent"
    duplicateChoiceWire["evidence_id"] = "evidence-modal-choice-replay"
    duplicateChoiceWire["intent_evidence_id"] = "intent-proof-modal-choice-replay"
    duplicateChoiceWire["permit"] = ["id": "permit-modal-choice-replay", "generation": 1]
    let duplicateChoice = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: duplicateChoiceWire))
    try check(duplicateChoice.valid && ledger.admit(duplicateChoice, now: 620, wall: 1_120).0 == nil)

    var unknownLedger = NativeAuthorityLedger()
    try check(unknownLedger.configure(clock))
    let (unknownTicket, unknownOutcome) = unknownLedger.admit(packets.opener, now: 500, wall: 1_000)
    try check(unknownOutcome == "eligible" && unknownTicket != nil)
    guard let unknownTicket else { throw DeviceTestFailure(check: offset + passed + 1) }
    try check(unknownLedger.commit(unknownTicket, now: 510, wall: 1_010) == nil)
    var unknownReceipt = appliedReceipt
    unknownReceipt.outcome = "unknown"
    try check(!unknownLedger.recordModalOpening(unknownTicket, response: unknownReceipt))
    try check(unknownLedger.admit(packets.choice, now: 600, wall: 1_100).0 == nil)

    var substitutedAttemptWire = packets.choiceWire
    substitutedAttemptWire["attempt_id"] = "attempt-modal-substituted"
    let substitutedAttempt = try JSONDecoder().decode(NativeProbe.self,
        from: JSONSerialization.data(withJSONObject: substitutedAttemptWire))
    try check(!substitutedAttempt.valid && ledger.admit(substitutedAttempt, now: 620, wall: 1_120).0 == nil)
    return passed
}
