import Foundation
import AppKit
import ApplicationServices
import CoreGraphics

let scopedTableRowsOmittedReason = "AX table row subtree omitted for scoped census"

/// MODAL labels are execution predicates. Keep their raw value instead of
/// passing through boundedText, which intentionally removes control scalars
/// for the general UI projection.
func validModalAXString(_ value: String, maximumBytes: Int = 512) -> Bool {
    value.utf8.count <= maximumBytes
        && !value.unicodeScalars.contains { $0.properties.generalCategory == .control }
}

struct NativeWindow: Sendable, Equatable {
    let id: UInt32
    let pid: UInt32
    let frame: Rect
    let zIndex: UInt32
    var ref: String { "window-\(id)" }

    func structureInfo(title: String?, modal: Bool, ownerBundleID: String,
                       kind: String = "window") -> WindowInfo {
        // This is the CG capture binding. AX object geometry remains the
        // original AX reading even when the initial association needs tolerance.
        WindowInfo(window_id: ref, title: title, frame: frame, z_index: zIndex,
                   kind: kind, modal: modal, owner_bundle_id: ownerBundleID)
    }
}

private struct ModalGlobalFocusSample {
    let app: AppIdentity
    let element: AXUIElement
}

private extension AXReader {
    func modalGlobalFocusSample(system: AXUIElement,
                                expectedPID: UInt32) -> ModalGlobalFocusSample? {
        guard expectedPID > 0, expectedPID != app.pid,
              let raw = attribute(system, kAXFocusedApplicationAttribute, required: true),
              CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        let element = unsafeDowncast(raw, to: AXUIElement.self)
        var focusedPID: pid_t = 0
        guard AXUIElementGetPid(element, &focusedPID) == .success,
              focusedPID > 0, UInt32(focusedPID) == expectedPID,
              let running = NSRunningApplication(processIdentifier: focusedPID),
              !running.isTerminated,
              let bundleID = running.bundleIdentifier,
              !bundleID.isEmpty, bundleID != app.bundle_id else { return nil }
        let name = boundedText(running.localizedName ?? bundleID)
        guard validModalAXString(bundleID, maximumBytes: 256),
              validModalAXString(name, maximumBytes: 256), !name.isEmpty else { return nil }
        return ModalGlobalFocusSample(
            app: AppIdentity(bundle_id: bundleID, name: name, pid: expectedPID),
            element: element)
    }

    func readModalScoped(scope: ModalScopeRequest, frontmostPID: UInt32?) -> StructureRead {
        var structure = Structure(app: app)
        let application = AXUIElementCreateApplication(pid_t(app.pid))
        structure.complete = false
        structure.incomplete_reason = "modal-scoped AX projection omits unrelated application content"
        func reject(_ reason: String,
                    _ privacy: ReadPrivacyRejection = .modalOrMenuUnresolved) -> StructureRead {
            modalRegistry?.invalidate()
            structure.modal_context = nil
            structure.modal_completion_context = nil
            structure.modal_parent_activation_context = nil
            structure.incomplete_reason = reason
            return StructureRead(structure: structure, started: started, finished: uptimeNs(),
                secureFrames: secureFrames, privacyRejection: privacy)
        }

        guard let profile = ModalSourceProfile.resolve(scope),
              profile.bundle_id == app.bundle_id,
              profile.application == scope.application,
              let expectedParentWindowID = request.modal_parent_window_id,
              modalWindowReferenceIsValid(expectedParentWindowID),
              let watchScope = request.watchScope,
              let modalRegistry,
              modalRegistry.sessionID == watchScope.watchID,
              modalRegistry.sessionEpoch == watchScope.sessionEpoch,
              request.command == "watch", request.table_scope == nil,
              request.row_popup_scope == nil, request.text_policy == nil,
              request.background_target == nil, request.bundle_id == app.bundle_id,
              request.pid == app.pid, let observedFrontmostPID = frontmostPID else {
            return reject("modal profile or Source watch session is not registered or focus is unknown",
                .scopeBoundaryChanged)
        }
        let targetIsFrontmost = observedFrontmostPID == app.pid
        let system = AXUIElementCreateSystemWide()
        guard AXUIElementSetMessagingTimeout(system, 0.04) == .success,
              AXUIElementSetMessagingTimeout(application, 0.04) == .success,
              modalPIDMatches(application) else {
            return reject("modal Source AX messaging timeout or process identity is unavailable",
                .scopeBoundaryChanged)
        }
        let foreignFocusBefore: ModalGlobalFocusSample?
        if targetIsFrontmost {
            foreignFocusBefore = nil
        } else {
            guard let sample = modalGlobalFocusSample(system: system,
                      expectedPID: observedFrontmostPID) else {
                return reject("modal parent activation has no known different global focus app",
                    .scopeBoundaryChanged)
            }
            foreignFocusBefore = sample
        }
        guard proofString(application, kAXRoleAttribute, required: true) == kAXApplicationRole,
              let processBefore = ProcessStamp.read(pid: app.pid),
              let roots = boundedRootWindows(application), roots.count == 1,
              let parent = roots.first, modalPIDMatches(parent),
              modalRole(parent) == kAXWindowRole,
              let parentSubrole = modalProofString(parent, kAXSubroleAttribute, required: true),
              parentSubrole == kAXStandardWindowSubrole,
              let parentFrame = frame(parent),
              let focusBefore = attribute(application, kAXFocusedWindowAttribute, required: true),
              CFGetTypeID(focusBefore) == AXUIElementGetTypeID() else {
            return reject("modal parent AXWindow inventory or process identity is incomplete",
                .scopeBoundaryChanged)
        }
        let parentModal = modalAXModalState(parent)
        guard parentModal.isKnownNonModal else {
            return reject("modal parent has an unknown or modal AXModal state")
        }
        let nativeBefore = targetWindows(pid: app.pid)
        nativeWindows = nativeBefore
        axWindowRootCount = roots.count
        frontmost = targetIsFrontmost
        focusedWindowElement = focusBefore
        guard let parentChildren = modalChildren(parent, role: kAXWindowRole) else {
            return reject("modal parent child inventory is incomplete")
        }
        var sheets: [AXUIElement] = []
        for child in parentChildren {
            guard modalPIDMatches(child), let role = modalRole(child) else {
                return reject("modal parent child identity is unresolved")
            }
            if role == kAXSheetRole { sheets.append(child) }
            if ["AXDialog", "AXPopover", kAXMenuRole, kAXMenuBarRole].contains(role) {
                return reject("modal parent has an unsupported overlapping transient root")
            }
        }
        guard let rootFactsBefore = rootFacts(roots) else {
            return reject("modal parent CF identity could not be established")
        }
        let processIdentity = KernelProcessIdentity(pid: app.pid,
            start_seconds: processBefore.seconds, start_micros: processBefore.micros)
        if sheets.isEmpty {
            return readModalClosed(scope: scope, profile: profile, process: processBefore,
                processIdentity: processIdentity, parent: parent, parentFrame: parentFrame,
                parentSubrole: parentSubrole, parentChildren: parentChildren,
                roots: roots, rootFactsBefore: rootFactsBefore, focusedBefore: focusBefore,
                nativeBefore: nativeBefore, structure: structure)
        }
        guard sheets.count == 1, let sheet = sheets.first,
              CFEqual(focusBefore, sheet), modalPIDMatches(sheet),
              modalRole(sheet) == kAXSheetRole,
              let sheetFrame = frame(sheet),
              let sheetTitle = modalProofString(sheet, kAXTitleAttribute, required: true),
              let sheetFocused = strictBoolean(sheet, kAXFocusedAttribute),
              (targetIsFrontmost ? sheetFocused : true),
              let actualParent = attribute(sheet, kAXParentAttribute, required: true),
              CFGetTypeID(actualParent) == AXUIElementGetTypeID(), CFEqual(actualParent, parent) else {
            return reject("modal sheet focus, identity, or direct-parent relation is unresolved")
        }
        let sheetSubrole = modalProofString(sheet, kAXSubroleAttribute, required: false)
        let sheetModal = modalAXModalState(sheet)
        guard sheetModal.isKnownNonModal else {
            return reject("modal sheet AXModal state is unknown or true")
        }
        let parentMatches = nativeBefore.filter {
            $0.pid == app.pid && $0.frame.approximatelyEquals(parentFrame)
        }
        guard parentMatches.count == 1, let nativeParent = parentMatches.first,
              nativeParent.ref == expectedParentWindowID,
              nativeParent.frame == parentFrame,
              let nativeSheet = matchAXSheetWindow(sheetFrame, attachedTo: nativeParent,
                  windows: nativeBefore) else {
            return reject("modal parent and sheet do not have exact unique native windows")
        }

        let ownerRoot = MenuRetainedToken(parent)
        guard let parentAssignment = assignModalIdentity(parent, role: kAXWindowRole,
                  subrole: parentSubrole, frame: nativeParent.frame,
                  window: nativeParent.ref, ownerRoot: ownerRoot),
              let sheetAssignment = assignModalIdentity(sheet, role: kAXSheetRole,
                  subrole: sheetSubrole, frame: sheetFrame,
                  window: nativeSheet.ref, ownerRoot: ownerRoot) else {
            return reject("modal parent or sheet identity token could not be assigned")
        }
        let parentRead = ModalSheetParentRead(instance_ref: parentAssignment.instance_ref,
            window_id: nativeParent.ref, role: kAXWindowRole, subrole: parentSubrole,
            frame: parentFrame, modal: parentModal, native_window: nativeParent)
        let sheetRead = ModalSheetRead(instance_ref: sheetAssignment.instance_ref,
            parent_instance_ref: parentAssignment.instance_ref, role: kAXSheetRole,
            subrole: sheetSubrole, title: sheetTitle, frame: sheetFrame, depth: 1,
            focused: sheetFocused, modal: sheetModal)
        let boundaryFacts = ModalSheetBoundaryFacts(bundle_id: app.bundle_id,
                application_role: kAXApplicationRole, process: processIdentity,
                current_process: processIdentity, frontmost: targetIsFrontmost,
                focused_window_instance_ref: sheetAssignment.instance_ref,
                ax_window_root_count: roots.count, ax_sheet_count: 1,
                parent: parentRead, sheet: sheetRead, native_windows: nativeBefore)
        let boundary = targetIsFrontmost
            ? modalSheetBoundary(profile: profile, facts: boundaryFacts)
            : modalParentActivationBoundary(profile: profile, facts: boundaryFacts)
        guard let boundary else {
            return reject("modal sheet does not match the registered attached-sheet topology")
        }

        let parentObject = UiObject(instance_ref: parentAssignment.instance_ref, parent: nil,
            window_id: nativeParent.ref, role: kAXWindowRole, subrole: parentSubrole,
            title: nil, description: nil, value: nil, enabled: false, focused: false,
            frame: nativeParent.frame, actions: [], in_view: true, group: nil, secure: false,
            identity_continuity: parentAssignment.identity_continuity)
        let sheetObject = UiObject(instance_ref: sheetAssignment.instance_ref,
            parent: parentAssignment.instance_ref, window_id: nativeSheet.ref,
            role: kAXSheetRole, subrole: sheetSubrole, title: sheetTitle,
            description: nil, value: nil, enabled: false, focused: sheetFocused,
            frame: sheetFrame, actions: [], in_view: true, group: nil, secure: false,
            identity_continuity: sheetAssignment.identity_continuity)
        structure.objects = [parentObject, sheetObject]
        observedElements = [
            ObservedAXElement(element: parent, id: parentAssignment.instance_ref,
                parentElement: nil, siblingIndex: 0,
                identity_continuity: parentAssignment.identity_continuity),
            ObservedAXElement(element: sheet, id: sheetAssignment.instance_ref,
                parentElement: parent, siblingIndex: 0,
                identity_continuity: sheetAssignment.identity_continuity)
        ]
        actualAXWindowRoots = [ownerRoot]

        let knownRoles: Set<String> = [kAXSheetRole, kAXGroupRole, kAXStaticTextRole,
            "AXImage", "AXButton", "AXPopUpButton", kAXMenuRole, kAXMenuItemRole,
            "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea", "AXLink"]
        var nodes: [ModalScopedAXNode] = [
            ModalScopedAXNode(element: sheet, id: sheetAssignment.instance_ref,
                parentID: nil, role: kAXSheetRole, subrole: sheetSubrole, title: sheetTitle,
                description: nil, frame: sheetFrame, enabled: .unavailable, focused: true,
                secure: false, inView: true, actions: [], value: nil,
                fingerprint: MenuFingerprint(app: app.bundle_id, app_pid: app.pid,
                    window_id: nativeSheet.ref, ancestor_roles: [kAXWindowRole], group: nil,
                    role: kAXSheetRole, subrole: sheetSubrole,
                    label: menuNormalizeLabel(sheetTitle), sibling_index: 0,
                    frame: [sheetFrame.x, sheetFrame.y, sheetFrame.width, sheetFrame.height]
                        .map { Int64($0.rounded()) }, scroll_container: nil),
                underMenu: false)
        ]
        var censusComplete = true
        func walk(_ element: AXUIElement, actualParent: AXUIElement, parentID: String,
                  siblingIndex: Int, depth: Int, ancestors: [String], underMenu: Bool) -> Bool {
            guard censusComplete, budget(), depth <= request.depthLimit,
                  nodes.count < min(request.nodeLimit, 128),
                  modalPIDMatches(element), let role = modalRole(element), knownRoles.contains(role),
                  let rect = frame(element), rect.valid, rect.width > 0, rect.height > 0,
                  rect.x >= sheetFrame.x, rect.y >= sheetFrame.y,
                  rect.x + rect.width <= sheetFrame.x + sheetFrame.width,
                  rect.y + rect.height <= sheetFrame.y + sheetFrame.height,
                  let rawParent = attribute(element, kAXParentAttribute, required: true),
                  CFGetTypeID(rawParent) == AXUIElementGetTypeID(), CFEqual(rawParent, actualParent) else {
                censusComplete = false
                return false
            }
            let subrole = modalProofString(element, kAXSubroleAttribute, required: false)
            let title = modalProofString(element, kAXTitleAttribute, required: false)
            let description = modalProofString(element, kAXDescriptionAttribute, required: false)
            // MODAL category labels follow the existing native row-popup
            // policy: the registered editor label is its observed description,
            // while title and value remain independent current AX facts.
            if role == "AXPopUpButton", profile.kind == .setReminderCategory,
               description != profile.control {
                censusComplete = false
                return false
            }
            let secure = isSensitiveField(role: role, subrole: subrole)
            if secure { secureFrames.append(rect) }
            var value: UiValue?
            if !secure && role == "AXPopUpButton" {
                guard let rawValue = attribute(element, kAXValueAttribute, required: true),
                      let text = rawValue as? String else {
                    censusComplete = false
                    return false
                }
                value = .text(semanticValue(text, registeredEditor: false))
            }
            let interactiveRoles: Set<String> = [
                "AXButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton",
                "AXTextField", "AXTextArea", "AXMenuItem", "AXLink"
            ]
            let enabledRead = interactiveRoles.contains(role) ? strictBoolean(element, kAXEnabledAttribute) : nil
            let enabled: AxEnabledObservation = enabledRead == true ? .enabled
                : enabledRead == false ? .disabled : .unavailable
            let currentActions = actions(element, secure: secure)
            guard let assignment = assignModalIdentity(element, role: role, subrole: subrole,
                      frame: rect, window: nativeSheet.ref, ownerRoot: ownerRoot),
                  let fingerprint = modalFingerprint(role: role, subrole: subrole,
                      title: title, description: description, frame: rect,
                      windowID: nativeSheet.ref, siblingIndex: siblingIndex, ancestors: ancestors) else {
                censusComplete = false
                return false
            }
            let isMenu = role == kAXMenuRole
            let focused = boolean(element, kAXFocusedAttribute) ?? false
            let node = ModalScopedAXNode(element: element, id: assignment.instance_ref,
                parentID: parentID, role: role, subrole: subrole, title: title,
                description: description, frame: rect, enabled: enabled, focused: focused,
                secure: secure, inView: true, actions: currentActions, value: value,
                fingerprint: fingerprint, underMenu: underMenu || isMenu)
            nodes.append(node)
            structure.objects.append(UiObject(instance_ref: node.id, parent: parentID,
                window_id: nativeSheet.ref, role: role, subrole: subrole,
                title: title, description: description, value: value,
                enabled: enabled == .enabled, focused: focused, frame: rect,
                actions: currentActions, in_view: true, group: nil, secure: secure,
                identity_continuity: assignment.identity_continuity))
            observedElements.append(ObservedAXElement(element: element, id: node.id,
                parentElement: actualParent, siblingIndex: siblingIndex,
                identity_continuity: assignment.identity_continuity))
            guard let children = modalChildren(element, role: role) else {
                censusComplete = false
                return false
            }
            for (index, child) in children.enumerated() {
                guard walk(child, actualParent: element, parentID: node.id,
                    siblingIndex: index, depth: depth + 1, ancestors: ancestors + [role],
                    underMenu: underMenu || isMenu) else { return false }
            }
            return true
        }
        guard let sheetChildren = modalChildren(sheet, role: kAXSheetRole) else {
            return reject("modal sheet child census is incomplete")
        }
        for (index, child) in sheetChildren.enumerated() {
            guard walk(child, actualParent: sheet, parentID: sheetAssignment.instance_ref,
                siblingIndex: index, depth: 1,
                ancestors: [kAXWindowRole, kAXSheetRole], underMenu: false) else {
                return reject("modal sheet subtree is incomplete or contains unsupported content")
            }
        }
        guard censusComplete, reasons.isEmpty, nodes.count <= 128 else {
            return reject("modal sheet subtree is incomplete or contains unsupported content")
        }
        let rootsAfter = boundedRootWindows(application)
        let childrenAfter = modalChildren(parent, role: kAXWindowRole)
        let focusAfter = attribute(application, kAXFocusedWindowAttribute, required: true)
        let nativeAfter = targetWindows(pid: app.pid)
        let processAfter = ProcessStamp.read(pid: app.pid)
        let rootFactsAfter = rootsAfter.flatMap { rootFacts($0) }
        let focusedApplication = attribute(system, kAXFocusedApplicationAttribute, required: true)
        var focusedPID: pid_t = 0
        guard processAfter == processBefore, nativeAfter == nativeBefore,
              let rootsAfter, rootsAfter.count == 1,
              let rootFactsAfter, sameRootFacts(rootFactsBefore, rootFactsAfter),
              rootsAfter.filter({ CFEqual($0, parent) }).count == 1,
              let childrenAfter, modalSameElements(parentChildren, childrenAfter),
              childrenAfter.filter({ CFEqual($0, sheet) }).count == 1,
              let focusAfter, CFEqual(focusAfter, sheet),
              let focusedApplication, CFGetTypeID(focusedApplication) == AXUIElementGetTypeID(),
              AXUIElementGetPid(unsafeDowncast(focusedApplication, to: AXUIElement.self), &focusedPID) == .success,
              focusedPID > 0, UInt32(focusedPID) == observedFrontmostPID,
              ProcessStamp.read(pid: app.pid) == processBefore else {
            return reject("modal process, focus, parent, or native window inventory changed during traversal",
                .scopeBoundaryChanged)
        }
        if !targetIsFrontmost {
            guard let before = foreignFocusBefore,
                  let after = modalGlobalFocusSample(system: system,
                      expectedPID: observedFrontmostPID),
                  CFEqual(before.element, after.element),
                  before.app.pid == after.app.pid,
                  before.app.bundle_id == after.app.bundle_id else {
                return reject("global focus changed while reading the inactive modal parent",
                    .scopeBoundaryChanged)
            }
        }
        rootIdentityVerified = true
        let menus = nodes.filter { $0.role == kAXMenuRole }
        let items = nodes.filter { $0.role == kAXMenuItemRole }
        let drawingWindows = nativeMenuDrawingWindows(pid: app.pid)
        guard drawingWindows.count <= 1,
              (!menus.isEmpty || items.isEmpty && drawingWindows.isEmpty) else {
            return reject("modal popup menu tree or drawing window is ambiguous")
        }
        if profile.kind != .setReminderCategory,
           (!menus.isEmpty || !items.isEmpty || !drawingWindows.isEmpty) {
            return reject("button modal scope cannot include an open menu")
        }
        let censusNodes = nodes.filter { !$0.underMenu }.map { node in
            ModalControlNode(instance_ref: node.id, parent: node.parentID,
                window_id: nativeSheet.ref, role: node.role, subrole: node.subrole,
                title: node.title, description: node.description, frame: node.frame,
                enabled: node.enabled, in_view: node.inView, secure: node.secure,
                actions: node.actions, value: node.value, fingerprint: node.fingerprint)
        }
        guard let control = modalControlProjection(profile: profile,
                  facts: ModalControlCensusFacts(complete: true,
                      sheet_root_ref: sheetAssignment.instance_ref, sheet_window_id: nativeSheet.ref,
                      sheet_frame: sheetFrame, process_pid: app.pid, nodes: censusNodes)),
              let popupNode = nodes.first(where: { $0.id == control.instance_ref }) else {
            return reject("modal control census does not match the exact registered profile")
        }

        if !targetIsFrontmost {
            let interactiveRoles: Set<String> = [
                "AXButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXTextField",
                "AXTextArea", "AXComboBox", "AXSlider", "AXSwitch", "AXDisclosureTriangle",
                "AXLink", "AXIncrementor", "AXStepper"
            ]
            let interactiveCount = censusNodes.filter {
                interactiveRoles.contains($0.role) || !$0.actions.isEmpty
            }.count
            let matchingCount = censusNodes.filter { $0.instance_ref == control.instance_ref }.count
            let secureCount = nodes.filter(\.secure).count
            guard menus.isEmpty, items.isEmpty, drawingWindows.isEmpty,
                  interactiveCount == 1, matchingCount == 1, secureCount == 0,
                  nodes.count > 0, nodes.count <= 128,
                  let foreignFocusBefore else {
                return reject("inactive modal parent failed the bounded control or privacy census")
            }
            let activationCensus = ModalActivationCensus(complete: true,
                scanned_nodes: UInt16(nodes.count), interactive_controls: UInt8(interactiveCount),
                matching_scope_controls: UInt8(matchingCount), secure_nodes: UInt8(secureCount))
            let activationSheet = ModalActivationSheet(
                instance_ref: boundary.sheet.instance_ref,
                window_id: boundary.sheet.window_id,
                parent_window_id: boundary.sheet.parent_window_id,
                frame: boundary.sheet.frame, z_index: boundary.sheet.z_index,
                ax_modal: boundary.sheet.ax_modal)
            let activation = ModalParentActivationContext(allowed_scope: scope,
                source_session_id: modalRegistry.sessionID,
                session_epoch: modalRegistry.sessionEpoch, process: processIdentity,
                parent: boundary.parent, sheet: activationSheet, census: activationCensus,
                verified_source_sequence: 0, verified_observed_ms: 0)
            let structuralSheet = UiObject(instance_ref: sheetAssignment.instance_ref,
                parent: parentAssignment.instance_ref, window_id: nativeSheet.ref,
                role: kAXSheetRole, subrole: sheetSubrole, title: nil, description: nil,
                value: nil, enabled: false, focused: false, frame: sheetFrame,
                actions: [], in_view: true, group: nil, secure: false,
                identity_continuity: sheetAssignment.identity_continuity)
            structure.objects = [parentObject, structuralSheet]
            observedElements = Array(observedElements.prefix(2))
            actualAXWindowRoots = [ownerRoot]
            structure.windows = [
                nativeParent.structureInfo(title: nil, modal: false, ownerBundleID: app.bundle_id),
                nativeSheet.structureInfo(title: profile.modal, modal: true,
                    ownerBundleID: app.bundle_id, kind: "sheet")
            ]
            structure.global_focus = GlobalFocusObservation(app: .known(foreignFocusBefore.app),
                window_id: .unavailable)
            structure.modal_parent_activation_context = activation
            structure.incomplete_reason = "inactive modal activation projection omits sheet controls"
            return StructureRead(structure: structure, started: started, finished: uptimeNs(),
                secureFrames: secureFrames, privacyRejection: nil, modalScopedReadEligible: true)
        }

        modalRegistry.observeSheet(scope: scope, profile: profile, process: processBefore,
            processIdentity: processIdentity, parent: parent, sheet: sheet,
            parentWindow: nativeParent, sheetWindow: nativeSheet)

        let menuStage: ModalSourceMenuStage?
        if profile.kind == .setReminderCategory {
            if menus.isEmpty {
                let observedMenu = modalRegistry.hasObservedMenu(scope: scope, process: processBefore,
                    parent: parent, sheet: sheet, popup: popupNode.element)
                if observedMenu, case .text(let currentValue)? = control.value,
                   scope.desired == currentValue {
                    menuStage = nil
                } else {
                    guard drawingWindows.isEmpty,
                          let anchor = modalRegistry.makeOrReusePopupAnchor(scope: scope,
                              profile: profile, process: processBefore, parent: parent,
                              sheet: sheet, popup: popupNode.element, boundary: boundary,
                              control: control) else {
                        return reject("modal popup opener continuity is unavailable")
                    }
                    menuStage = .anchor(anchor: anchor)
                }
            } else {
                guard menus.count == 1, items.count == profile.choices.count,
                      let opener = modalRegistry.popupAnchorForMenu(scope: scope, profile: profile,
                          process: processBefore, parent: parent, sheet: sheet,
                          popup: popupNode.element, boundary: boundary, control: control),
                      let menu = menus.first,
                      menu.parentID == control.instance_ref,
                      [menu.title, menu.description].compactMap({ $0 }).allSatisfy({
                          $0.isEmpty || $0 == profile.control || profile.choices.contains($0)
                      }),
                      items.allSatisfy({ item in
                          let labels = [item.title, item.description].compactMap({ $0 })
                          return !labels.isEmpty && labels.allSatisfy({ profile.choices.contains($0) })
                      }),
                      let drawing = uniqueMenuDrawingWindow(menuFrame: menu.frame,
                          itemFrames: items.map(\.frame), windows: drawingWindows, pid: app.pid) else {
                    return reject("modal popup menu is not tied to its exact opener and choices")
                }
                let menuFacts = ModalMenuReadFacts(complete: true,
                    source_session_id: modalRegistry.sessionID, session_epoch: modalRegistry.sessionEpoch,
                    process: processIdentity, parent: boundary.parent, sheet: boundary.sheet,
                    popup_fingerprint: control.fingerprint, popup_frame: control.frame,
                    menu_instance_ref: menu.id, menu_role: menu.role,
                    menu_fingerprint: menu.fingerprint, menu_frame: menu.frame,
                    drawing_window: drawing, drawing_windows: drawingWindows,
                    items: items.map { item in
                        ModalMenuItemRead(instance_ref: item.id, role: item.role,
                            label: item.title ?? item.description ?? "", frame: item.frame,
                            direct_child: item.parentID == menu.id,
                            enabled: item.enabled == .enabled, in_view: item.inView,
                            fingerprint: item.fingerprint)
                    }, source_sequence: 0, observed_ms: 0)
                guard let context = modalMenuContext(profile: profile, scope: scope,
                    opener: opener, facts: menuFacts,
                    contextID: "modal-menu-\(UUID().uuidString.lowercased())") else {
                    return reject("modal popup choice census is incomplete or outside the finite options")
                }
                menuStage = .choice(context: context)
            }
        } else {
            menuStage = nil
        }
        guard let context = makeModalSourceContext(scope: scope, profile: profile,
                  sourceSessionID: modalRegistry.sessionID, sessionEpoch: modalRegistry.sessionEpoch,
                  process: processIdentity, boundary: boundary, controls: [control],
                  menuStage: menuStage, sourceSequence: 0, observedMS: 0) else {
            modalRegistry.invalidate()
            return reject("modal source context failed its frozen typed scope")
        }
        structure.windows = [
            nativeParent.structureInfo(title: nil, modal: false, ownerBundleID: app.bundle_id),
            nativeSheet.structureInfo(title: profile.modal, modal: true,
                ownerBundleID: app.bundle_id, kind: "sheet")
        ]
        structure.active_layer = nativeSheet.ref
        structure.global_focus = GlobalFocusObservation(app: .known(app),
            window_id: .known(nativeSheet.ref))
        structure.modal_context = context
        if profile.kind == .setReminderCategory, menuStage == nil,
           let completion = modalCategoryReadback(profile: profile, scope: scope,
               source: context, control: control) {
            structure.modal_completion_context = completion
        }
        structure.incomplete_reason = "modal-scoped AX projection omits unrelated application content"
        return StructureRead(structure: structure, started: started, finished: uptimeNs(),
            secureFrames: secureFrames, privacyRejection: nil, modalScopedReadEligible: true)
    }

    private func assignModalIdentity(_ element: AXUIElement, role: String, subrole: String?,
                                     frame: Rect, window: String,
                                     ownerRoot: MenuRetainedToken) -> AXIdentityAssignment? {
        if let identityProvider {
            return identityProvider(element, role, subrole, frame, window, ownerRoot)
        }
        return AXIdentityAssignment(instance_ref: "ax-\(app.pid)-\(runID)-\(observedElements.count)",
            identity_continuity: .readScoped)
    }

    private func readModalClosed(scope: ModalScopeRequest, profile: ModalSourceProfile,
                                 process: ProcessStamp, processIdentity: KernelProcessIdentity,
                                 parent: AXUIElement, parentFrame: Rect, parentSubrole: String,
                                 parentChildren: [AXUIElement], roots: [AXUIElement],
                                 rootFactsBefore: [AXRootIdentityFact], focusedBefore: CFTypeRef,
                                 nativeBefore: [NativeWindow], structure initial: Structure) -> StructureRead {
        var structure = initial
        let application = AXUIElementCreateApplication(pid_t(app.pid))
        guard profile.kind != .setReminderCategory, let modalRegistry,
              nativeBefore.count == 1, let nativeParent = nativeBefore.first,
              request.modal_parent_window_id == nativeParent.ref,
              nativeParent.frame == parentFrame, CFEqual(focusedBefore, parent),
              modalRegistry.hasObservedSheet(scope: scope, process: process,
                  processIdentity: processIdentity, parent: parent, parentWindow: nativeParent) else {
            structure.incomplete_reason = "modal close lacks an observed continuous parent root"
            return StructureRead(structure: structure, started: started, finished: uptimeNs(),
                secureFrames: secureFrames, privacyRejection: .modalOrMenuUnresolved)
        }
        let rootsAfter = boundedRootWindows(application)
        let childrenAfter = modalChildren(parent, role: kAXWindowRole)
        let focusAfter = attribute(application, kAXFocusedWindowAttribute, required: true)
        let nativeAfter = targetWindows(pid: app.pid)
        let processAfter = ProcessStamp.read(pid: app.pid)
        let focusedApplication = attribute(AXUIElementCreateSystemWide(),
            kAXFocusedApplicationAttribute, required: true)
        var focusedPID: pid_t = 0
        guard processAfter == process, nativeAfter == nativeBefore,
              let rootsAfter, rootsAfter.count == 1,
              let rootsFactsAfter = rootFacts(rootsAfter), sameRootFacts(rootFactsBefore, rootsFactsAfter),
              rootsAfter.filter({ CFEqual($0, parent) }).count == 1,
              let childrenAfter, modalSameElements(parentChildren, childrenAfter),
              !childrenAfter.contains(where: { modalRole($0) == kAXSheetRole }),
              let focusAfter, CFEqual(focusAfter, parent),
              let focusedApplication, CFGetTypeID(focusedApplication) == AXUIElementGetTypeID(),
              AXUIElementGetPid(unsafeDowncast(focusedApplication, to: AXUIElement.self), &focusedPID) == .success,
              focusedPID > 0, UInt32(focusedPID) == app.pid,
              let assignment = assignModalIdentity(parent, role: kAXWindowRole,
                  subrole: parentSubrole, frame: nativeParent.frame,
                  window: nativeParent.ref, ownerRoot: MenuRetainedToken(parent)) else {
            structure.incomplete_reason = "modal close parent focus or native window continuity is unresolved"
            return StructureRead(structure: structure, started: started, finished: uptimeNs(),
                secureFrames: secureFrames, privacyRejection: .scopeBoundaryChanged)
        }
        rootIdentityVerified = true
        structure.windows = [nativeParent.structureInfo(title: nil, modal: false,
            ownerBundleID: app.bundle_id)]
        structure.active_layer = nativeParent.ref
        structure.global_focus = GlobalFocusObservation(app: .known(app),
            window_id: .known(nativeParent.ref))
        structure.objects = [UiObject(instance_ref: assignment.instance_ref, parent: nil,
            window_id: nativeParent.ref, role: kAXWindowRole, subrole: parentSubrole,
            title: nil, description: nil, value: nil, enabled: false, focused: true,
            frame: nativeParent.frame, actions: [], in_view: true, group: nil, secure: false,
            identity_continuity: assignment.identity_continuity)]
        observedElements = [ObservedAXElement(element: parent, id: assignment.instance_ref,
            parentElement: nil, siblingIndex: 0,
            identity_continuity: assignment.identity_continuity)]
        let facts = ModalClosedReadFacts(bundle_id: app.bundle_id, application_pid: app.pid,
            process: processIdentity, expected_process: processIdentity,
            parent_role: kAXWindowRole, parent_subrole: parentSubrole,
            source_session_id: modalRegistry.sessionID, session_epoch: modalRegistry.sessionEpoch,
            parent_window_id: nativeParent.ref, expected_parent_window_id: nativeParent.ref,
            parent_window_frame: nativeParent.frame, expected_parent_window_frame: nativeParent.frame,
            parent_z_index: nativeParent.zIndex, focused_window_id: nativeParent.ref,
            matching_sheet_absent: true, ax_window_root_count: roots.count, ax_sheet_count: 0,
            native_window_count: nativeAfter.count, parent_modal: modalAXModalState(parent),
            source_sequence: 0, observed_ms: 0)
        structure.modal_completion_context = modalClosedCompletion(profile: profile,
            scope: scope, facts: facts)
        structure.incomplete_reason = "modal close verification reads only the restored parent root"
        let eligible = structure.modal_completion_context != nil
        return StructureRead(structure: structure, started: started, finished: uptimeNs(),
            secureFrames: secureFrames, privacyRejection: eligible ? nil : .modalOrMenuUnresolved,
            modalScopedReadEligible: eligible)
    }
}

func matchAXWindow(_ axFrame: Rect, windows: [NativeWindow]) -> NativeWindow? {
    let matches = windows.filter { $0.frame.approximatelyEquals(axFrame) }
    return matches.count == 1 ? matches.first : nil
}

func backgroundAXMessagingTimeoutSeconds(remainingNanoseconds: UInt64) -> Float? {
    guard remainingNanoseconds > 0 else { return nil }
    let boundedNanoseconds = min(UInt64(25_000_000), remainingNanoseconds)
    var seconds = Float(Double(boundedNanoseconds) / 1_000_000_000)
    guard seconds.isFinite, seconds > 0 else { return nil }
    // Float rounding must not turn a remaining-deadline cap into a slightly
    // longer timeout. Step down only when conversion rounded upward.
    if Double(seconds) > Double(boundedNanoseconds) / 1_000_000_000 {
        seconds = seconds.nextDown
    }
    guard seconds > 0,
          Double(seconds) <= Double(boundedNanoseconds) / 1_000_000_000 else { return nil }
    return seconds
}

let mvpFixtureBundleID = "com.lingxi.computer-user.mvp-fixture"
let registeredAuxiliaryDialogBundleIDs: Set<String> = [
    "com.lingxi.computer-user.guard-fixture",
    mvpFixtureBundleID,
    "com.apple.TextEdit"
]

func supportsRegisteredAuxiliaryAXDialogMetadata(bundleID: String) -> Bool {
    registeredAuxiliaryDialogBundleIDs.contains(bundleID)
}

func isRegisteredAuxiliaryAXDialogRoot(bundleID: String, role: String, subrole: String?, topLevel: Bool) -> Bool {
    supportsRegisteredAuxiliaryAXDialogMetadata(bundleID: bundleID)
        && topLevel && role == kAXWindowRole && subrole == "AXDialog"
}

/// A sheet is a separate input layer only for the fixture topology that has
/// been observed and audited. AXModal is intentionally not required: AppKit's
/// sheet reports AXFocused and is returned as AXFocusedWindow in this profile.
func canProjectMvpAXSheet(bundleID: String, frontmost: Bool,
                          focusedWindowMatchesSheet: Bool, sheetRole: String,
                          sheetFocused: Bool?, sheetModal: Bool?, sheetSubrole: String?,
                          parentRole: String?, parentSubrole: String?, depth: Int,
                          axWindowCount: Int, cgWindowCount: Int) -> Bool {
    bundleID == mvpFixtureBundleID && frontmost && focusedWindowMatchesSheet
        && sheetRole == kAXSheetRole && sheetFocused == true && sheetModal != true
        && (sheetSubrole == nil || sheetSubrole == "")
        && parentRole == kAXWindowRole && parentSubrole == kAXStandardWindowSubrole && depth == 1
        && axWindowCount == 1 && cgWindowCount == 2
}

/// This metadata-only exception is called only after Source has sampled a
/// known different system-focused application in the same modal read. The
/// target app must still report a known AXFocused value for its exact attached
/// sheet; when inactive, that value may be either true or false.
func canProjectMvpAXSheetForParentActivation(bundleID: String,
                                             globalFocusIsKnownOtherApp: Bool,
                                             focusedWindowMatchesSheet: Bool,
                                             sheetRole: String, sheetFocused: Bool?,
                                             sheetModal: Bool?, sheetSubrole: String?,
                                             parentRole: String?, parentSubrole: String?,
                                             depth: Int, axWindowCount: Int,
                                             cgWindowCount: Int) -> Bool {
    bundleID == mvpFixtureBundleID && globalFocusIsKnownOtherApp
        && focusedWindowMatchesSheet
        && sheetRole == kAXSheetRole && sheetFocused != nil && sheetModal != true
        && (sheetSubrole == nil || sheetSubrole == "")
        && parentRole == kAXWindowRole && parentSubrole == kAXStandardWindowSubrole
        && depth == 1 && axWindowCount == 1 && cgWindowCount == 2
}

/// Match a sheet's exact AX frame to one distinct, frontmost CG window owned
/// by the same process as its AXWindow parent. Approximate window matching is
/// not enough to create a separate input layer.
func matchAXSheetWindow(_ sheetFrame: Rect, attachedTo parent: NativeWindow,
                        windows: [NativeWindow]) -> NativeWindow? {
    let parents = windows.filter { $0.id == parent.id && $0.pid == parent.pid }
    guard parents.count == 1, parents[0].frame == parent.frame else { return nil }
    let matches = windows.filter {
        $0.pid == parent.pid && $0.id != parent.id
            && $0.frame == sheetFrame && $0.zIndex < parent.zIndex
    }
    return matches.count == 1 ? matches.first : nil
}

/// Typed facts used only to recognize a registered app's inactive auxiliary
/// AXWindow as window metadata. This never creates a capture/input layer.
struct RegisteredAuxiliaryAXWindowFacts: Equatable {
    let pid: UInt32?
    let role: String?
    let subrole: String?
    let frame: Rect?
    let modal: Bool?
    let focused: Bool?
    let exactCGMatches: [NativeWindow]
}

/// One exact AX root plus its strict, same-read metadata facts. The retained
/// token keeps the actual AX object alive so a same-frame replacement cannot
/// inherit the proof.
struct RegisteredAuxiliaryPrivacyAuditRoot {
    let token: MenuRetainedToken
    let facts: RegisteredAuxiliaryAXWindowFacts
}

/// Reader-local input for the two-root visible-privacy audit. It deliberately
/// contains live AX references and is neither Sendable nor part of the wire.
struct RegisteredAuxiliaryPrivacyAuditInput {
    let bundleID: String
    let processID: UInt32
    let standardRoot: RegisteredAuxiliaryPrivacyAuditRoot
    let dialogRoot: RegisteredAuxiliaryPrivacyAuditRoot
    let processStamp: ProcessStamp
    let cgInventory: [NativeWindow]
}

struct RegisteredAuxiliaryAXDialogProof {
    let bundleID: String
    let targetPID: UInt32
    let frontmost: Bool
    let processStable: Bool
    let focusStable: Bool
    let focusedParentMatchesBefore: Bool
    let focusedParentMatchesAfter: Bool
    let rootsStable: Bool
    let cgInventoryStable: Bool
    let auxiliaryDialogVisitedOnce: Bool
    let beforeRoots: [RegisteredAuxiliaryAXWindowFacts]
    let afterRoots: [RegisteredAuxiliaryAXWindowFacts]
}

/// Permit only the exact, observed two-root topology. Unknown AX
/// booleans, ambiguous CG matches, another window root, or any pre/post change
/// fail closed. The AXDialog remains ordinary metadata; it is not active.
func canProjectRegisteredAuxiliaryAXDialog(_ proof: RegisteredAuxiliaryAXDialogProof) -> Bool {
    guard supportsRegisteredAuxiliaryAXDialogMetadata(bundleID: proof.bundleID), proof.targetPID > 0,
          proof.frontmost, proof.processStable, proof.focusStable,
          proof.focusedParentMatchesBefore, proof.focusedParentMatchesAfter,
          proof.rootsStable, proof.cgInventoryStable,
          proof.auxiliaryDialogVisitedOnce,
          proof.beforeRoots.count == 2, proof.afterRoots == proof.beforeRoots else { return false }

    let roots = proof.beforeRoots
    guard roots.allSatisfy({ $0.pid == proof.targetPID }),
          roots.filter({ $0.role == kAXWindowRole && $0.subrole == kAXStandardWindowSubrole }).count == 1,
          roots.filter({ $0.role == kAXWindowRole && $0.subrole == "AXDialog" }).count == 1 else { return false }
    guard let standard = roots.first(where: { $0.role == kAXWindowRole && $0.subrole == kAXStandardWindowSubrole }),
          let dialog = roots.first(where: { $0.role == kAXWindowRole && $0.subrole == "AXDialog" }),
          standard.modal == false, dialog.modal == false, dialog.focused == false,
          let standardFrame = standard.frame, let dialogFrame = dialog.frame,
          standard.exactCGMatches.count == 1, dialog.exactCGMatches.count == 1 else { return false }

    let standardCG = standard.exactCGMatches[0]
    let dialogCG = dialog.exactCGMatches[0]
    return standardCG.pid == proof.targetPID && dialogCG.pid == proof.targetPID
        && standardCG.frame == standardFrame && dialogCG.frame == dialogFrame
        && standardCG.id != dialogCG.id
}

/// Validate a fresh reader-local observation against the exact actual CF roots
/// and facts admitted at the start of the read. Geometry or metadata equality
/// alone never stands in for CF instance continuity.
func registeredAuxiliaryPrivacyAuditRevalidationMatches(
    input: RegisteredAuxiliaryPrivacyAuditInput,
    currentRoots: [RegisteredAuxiliaryPrivacyAuditRoot],
    expectedStandard: CFTypeRef,
    focusedWindow: CFTypeRef?,
    currentProcessStamp: ProcessStamp?,
    currentCGInventory: [NativeWindow],
    frontmost: Bool,
    transientMenuFound: Bool,
    menuDrawingFound: Bool,
    menuProven: Bool
) -> Bool {
    let processStable = currentProcessStamp.map { $0 == input.processStamp } ?? false
    guard currentRoots.count == 2,
          input.standardRoot.token.matches(expectedStandard),
          let focusedWindow,
          input.standardRoot.token.matches(focusedWindow),
          input.processID > 0,
          processStable,
          input.cgInventory.count < 32,
          input.cgInventory == currentCGInventory,
          !transientMenuFound, !menuDrawingFound, !menuProven else { return false }

    let expectedObservations = [input.standardRoot, input.dialogRoot].map {
        RegisteredAuxiliaryAXWindowRootObservation(element: $0.token, facts: $0.facts)
    }
    let currentObservations = currentRoots.map {
        RegisteredAuxiliaryAXWindowRootObservation(element: $0.token, facts: $0.facts)
    }
    let matchingStandards = currentRoots.filter({ $0.token.matches(input.standardRoot.token.element) })
    let matchingDialogs = currentRoots.filter({ $0.token.matches(input.dialogRoot.token.element) })
    guard sameRegisteredAXWindowRoots(expectedObservations, currentObservations),
          matchingStandards.count == 1, matchingDialogs.count == 1 else {
        return false
    }
    let currentStandard = matchingStandards[0]
    let currentDialog = matchingDialogs[0]

    let proof = RegisteredAuxiliaryAXDialogProof(
        bundleID: input.bundleID, targetPID: input.processID, frontmost: frontmost,
        processStable: processStable,
        focusStable: input.standardRoot.token.matches(expectedStandard)
            && input.standardRoot.token.matches(focusedWindow),
        focusedParentMatchesBefore: input.standardRoot.token.matches(expectedStandard),
        focusedParentMatchesAfter: currentStandard.token.matches(focusedWindow),
        rootsStable: true,
        cgInventoryStable: input.cgInventory.count < 32 && input.cgInventory == currentCGInventory,
        auxiliaryDialogVisitedOnce: true,
        beforeRoots: [input.standardRoot.facts, input.dialogRoot.facts],
        afterRoots: [currentStandard.facts, currentDialog.facts])
    return canProjectRegisteredAuxiliaryAXDialog(proof)
}

/// Allow the proven auxiliary root to coexist with the one intentional partial
/// AX projection used by scoped table census. This gate grants only root/window
/// metadata continuity; the exact auxiliary proof and pixel/privacy checks stay
/// separate and unchanged.
func registeredAuxiliaryAXDialogMetadataReadiness(reasons: [String],
                                                  hasValidTableScope: Bool,
                                                  hasPendingTableScopeSearch: Bool,
                                                  tableScopeBoundaryStable: Bool) -> Bool {
    guard !reasons.isEmpty else { return true }
    return reasons == [scopedTableRowsOmittedReason]
        && hasValidTableScope
        && hasPendingTableScopeSearch
        && tableScopeBoundaryStable
}

func scopedTableMetadataBoundaryStable(tableScopeBoundaryStable: Bool,
                                       scopeWindowRemainedActive: Bool,
                                       modalFound: Bool,
                                       supportedAuxiliaryDialog: Bool,
                                       unsupportedModalFound: Bool,
                                       transientMenuFound: Bool,
                                       menuDrawingFound: Bool) -> Bool {
    tableScopeBoundaryStable && scopeWindowRemainedActive
        && (!modalFound || supportedAuxiliaryDialog)
        && !unsupportedModalFound && !transientMenuFound && !menuDrawingFound
}

func unresolvedModalOrMenuForPrivacyRead(tableScoped: Bool, modalFound: Bool,
                                         supportedFixtureSheet: Bool,
                                         supportedAuxiliaryDialog: Bool,
                                         unsupportedModalFound: Bool,
                                         transientMenuFound: Bool,
                                         menuDrawingFound: Bool,
                                         menuProven: Bool) -> Bool {
    unsupportedModalFound
        || (tableScoped && ((modalFound && !supportedAuxiliaryDialog)
            || transientMenuFound || menuDrawingFound))
        || (modalFound && !supportedFixtureSheet && !supportedAuxiliaryDialog)
        || ((transientMenuFound || menuDrawingFound) && !menuProven)
}

private struct RegisteredAuxiliaryAXWindowRootObservation {
    let element: MenuRetainedToken
    let facts: RegisteredAuxiliaryAXWindowFacts
}

private func sameRegisteredAXWindowRoots(_ before: [RegisteredAuxiliaryAXWindowRootObservation],
                                         _ after: [RegisteredAuxiliaryAXWindowRootObservation]) -> Bool {
    guard before.count == after.count else { return false }
    var unmatched = after
    for old in before {
        let matches = unmatched.indices.filter { old.element.matches(unmatched[$0].element.element) }
        guard matches.count == 1 else { return false }
        let current = unmatched.remove(at: matches[0])
        guard old.facts == current.facts else { return false }
    }
    return unmatched.isEmpty
}

private func focusedRegisteredStandardRoot(_ focused: CFTypeRef?,
                                           roots: [RegisteredAuxiliaryAXWindowRootObservation]) -> Bool {
    guard let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
    let standards = roots.filter {
        $0.facts.role == kAXWindowRole && $0.facts.subrole == kAXStandardWindowSubrole
    }
    return standards.count == 1 && standards[0].element.matches(focused)
}

enum ReadPrivacyRejection: String, Sendable {
    case notFrontmost = "not_frontmost"
    case focusedWindowChanged = "focused_window_changed"
    case scopeBoundaryChanged = "scope_boundary_changed"
    case modalOrMenuUnresolved = "modal_or_menu_unresolved"
    case visibleCoverageRejected = "visible_coverage_rejected"
    case rootContinuityChanged = "root_continuity_changed"
    case processUnavailable = "process_unavailable"
    case observerRootUnavailable = "observer_root_unavailable"
    case notificationDuringRead = "notification_during_read"
    case readUnavailable = "read_unavailable"
}

struct StructureRead: Sendable {
    var structure: Structure
    let started: UInt64
    let finished: UInt64
    let secureFrames: [Rect]
    var visiblePrivacy: VisiblePrivacyCoverage? = nil
    var privacyRejection: ReadPrivacyRejection? = nil
    /// The dedicated MODAL reader has a separate same-read sheet certificate.
    /// This flag never upgrades generic completeness or pixel/window privacy.
    var modalScopedReadEligible = false
}

private struct ModalScopedAXNode {
    let element: AXUIElement
    let id: String
    let parentID: String?
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let frame: Rect
    let enabled: AxEnabledObservation
    let focused: Bool
    let secure: Bool
    let inView: Bool
    let actions: [String]
    let value: UiValue?
    let fingerprint: MenuFingerprint
    let underMenu: Bool
}

/// A read-local reference and its observed parent/order. These AX refs stay on
/// the synchronous AX worker and never cross the Sendable Structure boundary.
struct ObservedAXElement {
    let element: AXUIElement
    let id: String
    let parentElement: AXUIElement?
    let siblingIndex: Int?
    let identity_continuity: UiObjectIdentityContinuity
}

private struct ScopedTableVisitPlan {
    let element: AXUIElement
    let parent: AXUIElement
    let role: String
    let subrole: String?
    let frame: Rect
    let parentRole: String
    let parentSubrole: String?
    let depth: Int
    let siblingIndex: Int?
}

private struct AXRootIdentityFact {
    let element: AXUIElement
    let role: String
    let subrole: String?
    let frame: Rect
}

func isSensitiveField(role: String, subrole: String?, registeredEditor: Bool = false) -> Bool {
    let textEntry = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role)
    // A registered normal editor may expose text. Secure and unknown subroles
    // remain private even within the registered process/window.
    if role == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole { return true }
    if registeredEditor && [kAXTextFieldRole, kAXTextAreaRole].contains(role) && (subrole == nil || subrole == "") { return false }
    return textEntry
}

func axNumericValue(_ number: NSNumber, role: String) -> UiValue? {
    if CFGetTypeID(number) == CFBooleanGetTypeID() { return .bool(number.boolValue) }
    let value = number.doubleValue
    guard value.isFinite else { return nil }
    // AX toggle values may be 2 (mixed). Preserve that state rather than
    // treating any nonzero number as the desired checked value.
    if [kAXCheckBoxRole, kAXRadioButtonRole].contains(role), value == 0 || value == 1 {
        return .bool(value == 1)
    }
    return .number(value)
}

func sourceGroupContext(
    for role: String,
    title: String?,
    description: String?,
    inherited: String?
) -> String? {
    guard role == kAXGroupRole || role == "AXRadioGroup" else { return inherited }
    return title ?? description ?? inherited
}

func axScrollAxisState(value: AnyObject?, minimum: AnyObject?, maximum: AnyObject?) -> ScrollAxisState? {
    guard let value = value as? NSNumber, CFGetTypeID(value) == CFNumberGetTypeID() else { return nil }
    var lower: Double?, upper: Double?
    if let minimum {
        guard let number = minimum as? NSNumber, CFGetTypeID(number) == CFNumberGetTypeID() else { return nil }
        lower = number.doubleValue
    }
    if let maximum {
        guard let number = maximum as? NSNumber, CFGetTypeID(number) == CFNumberGetTypeID() else { return nil }
        upper = number.doubleValue
    }
    return ScrollAxisState(value: value.doubleValue, min: lower, max: upper)
}

private struct PrivacySignature: Equatable {
    let window: String
    let role: String
    let subrole: String?
    let frame: Rect
    let title: String?
    let description: String?
    let value: UiValue?
    let secure: Bool
    let scroll: ScrollState?
}

/// Compare observed geometry and content separately from instance continuity,
/// solely to reject a changed privacy context.
func unchangedPrivacyContext(before: StructureRead, after: StructureRead) -> Bool {
    guard before.secureFrames.isEmpty, after.secureFrames.isEmpty,
          before.structure.active_layer == after.structure.active_layer else { return false }
    if before.structure.complete || after.structure.complete {
        guard before.structure.complete, after.structure.complete else { return false }
    } else {
        guard let beforeLayer = before.structure.active_layer,
              let afterLayer = after.structure.active_layer,
              beforeLayer == afterLayer,
              let beforeWindow = before.structure.windows.filter({ $0.window_id == beforeLayer }).first,
              before.structure.windows.filter({ $0.window_id == beforeLayer }).count == 1,
              let afterWindow = after.structure.windows.filter({ $0.window_id == afterLayer }).first,
              after.structure.windows.filter({ $0.window_id == afterLayer }).count == 1,
              captureReadPrivacyEligible(before, window: beforeWindow),
              captureReadPrivacyEligible(after, window: afterWindow),
              let beforeCoverage = before.visiblePrivacy,
              let afterCoverage = after.visiblePrivacy,
              beforeCoverage.bundleID == afterCoverage.bundleID,
              beforeCoverage.processID == afterCoverage.processID,
              beforeCoverage.processStamp == afterCoverage.processStamp,
              beforeCoverage.windowID == afterCoverage.windowID,
              beforeCoverage.windowFrame == afterCoverage.windowFrame,
              beforeCoverage.tableScope == afterCoverage.tableScope,
              beforeCoverage.tableViewport == afterCoverage.tableViewport,
              beforeCoverage.auxiliaryWindows == afterCoverage.auxiliaryWindows,
              beforeCoverage.visibleTreeFingerprint == afterCoverage.visibleTreeFingerprint else { return false }
    }
    func signatures(_ read: StructureRead) -> [PrivacySignature] {
        // SCStream excludes child drawing windows. A fully proved menu is its
        // own AX evidence domain, not a change to the captured root's privacy
        // coverage. Secure frames and every nonmenu root object remain checked.
        let context = read.structure.menu_context
        return read.structure.objects.filter { object in
            guard let context else { return true }
            if object.instance_ref == context.menu_instance && object.role == kAXMenuRole && !object.secure { return false }
            if object.parent == context.menu_instance && object.role == kAXMenuItemRole && !object.secure { return false }
            return true
        }.map {
            PrivacySignature(window: $0.window_id, role: $0.role, subrole: $0.subrole, frame: $0.frame,
                             title: $0.title, description: $0.description, value: $0.value, secure: $0.secure, scroll: $0.scroll)
        }
    }
    return signatures(before) == signatures(after)
}

/// The window list is metadata only; this never captures another application.
func targetWindows(pid: UInt32) -> [NativeWindow] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return [] }
    return list.enumerated().compactMap { z, info in
        guard let owner = info[kCGWindowOwnerPID as String] as? NSNumber, owner.uint32Value == pid,
              let id = info[kCGWindowNumber as String] as? NSNumber,
              let layer = info[kCGWindowLayer as String] as? NSNumber, layer.intValue == 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let cgFrame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
        let frame = Rect(cgFrame)
        guard frame.valid, frame.width > 0, frame.height > 0 else { return nil }
        return NativeWindow(id: id.uint32Value, pid: pid, frame: frame, zIndex: UInt32(z))
    }.prefix(32).map { $0 }
}

/// All AX references remain inside this dedicated synchronous worker. Only typed
/// Sendable values leave it. No AX call runs on the main actor or device process.
func readStructure(app: AppIdentity, frontmostPID: UInt32?, request: NativeRequest) async -> StructureRead {
    await withCheckedContinuation { continuation in
        DispatchQueue(label: "cu.source.ax", qos: .userInitiated).async {
            let reader = AXReader(app: app, request: request)
            continuation.resume(returning: reader.read(frontmostPID: frontmostPID))
        }
    }
}

/// Constructed and consumed on one AX worker. The optional identity provider
/// never escapes that worker and must not retain text or perform input.
final class AXReader {
    let app: AppIdentity
    let request: NativeRequest
    let started = uptimeNs()
    let runID = UUID().uuidString.lowercased()
    var deadline: UInt64
    var reasons: [String] = []
    var objects: [UiObject] = []
    var secureFrames: [Rect] = []
    var seen: [AXUIElement] = []
    var modalFound = false
    var unsupportedModalFound = false
    var modalSheetCount = 0
    var modalSheetWindows: [(window: NativeWindow, title: String?)] = []
    var auxiliaryDialogVisitCount = 0
    var axWindowRootCount = 0
    var frontmost = false
    var focusedWindowElement: CFTypeRef?
    var nativeWindows: [NativeWindow] = []
    var transientMenuFound = false
    var observedElements: [ObservedAXElement] = []
    var observedTables: [ObservedAXTable] = []
    var actualAXWindowRoots: [MenuRetainedToken] = []
    private(set) var auxiliaryPrivacyAuditInput: RegisteredAuxiliaryPrivacyAuditInput?
    private var auxiliaryPrivacyMenuProven = false
    let rowPopupRegistry: RowPopupAnchorRegistry?
    let modalRegistry: ModalScopeRegistry?
    var tableScopeNodeRefs: [AXUIElement] = []
    var pendingTableScopeSearch: PendingTableScopeSearch?
    private(set) var rootIdentityVerified = false
    let menuRegistry: MenuAnchorRegistry?
    let identityProvider: ((AXUIElement, String, String?, Rect, String, MenuRetainedToken)
        -> AXIdentityAssignment?)?

    init(app: AppIdentity, request: NativeRequest,
         identityProvider: ((AXUIElement, String, String?, Rect, String, MenuRetainedToken)
            -> AXIdentityAssignment?)? = nil,
         deadline: UInt64? = nil, menuRegistry: MenuAnchorRegistry? = nil,
         rowPopupRegistry: RowPopupAnchorRegistry? = nil,
         modalRegistry: ModalScopeRegistry? = nil) {
        self.app = app; self.request = request
        self.identityProvider = identityProvider
        self.menuRegistry = menuRegistry
        self.rowPopupRegistry = rowPopupRegistry
        self.modalRegistry = modalRegistry
        // Leave part of the process budget for capture and OCR.
        self.deadline = deadline ?? started + UInt64(min(request.timeout / 2, 750)) * 1_000_000
    }

    func mark(_ reason: String) {
        if reasons.count < 8, !reasons.contains(reason) { reasons.append(reason) }
    }

    func budget() -> Bool {
        if uptimeNs() >= deadline { mark("AX traversal time budget exceeded"); return false }
        return true
    }

    /// Background AX requests install a per-call timeout bounded by both the
    /// common 25 ms ceiling and the original traversal deadline. Foreground
    /// reads retain their existing inherited 40 ms timeout behavior.
    func beforeQuery(_ element: AXUIElement) -> Bool {
        guard request.background_target != nil else { return true }
        let now = uptimeNs()
        guard now < deadline else { mark("AX traversal time budget exceeded"); return false }
        guard let timeout = backgroundAXMessagingTimeoutSeconds(remainingNanoseconds: deadline - now),
              AXUIElementSetMessagingTimeout(element, timeout) == .success,
              uptimeNs() < deadline else {
            mark("background AX query timeout could not be bounded")
            return false
        }
        return true
    }

    var remainingTableScopeNodeBudget: Int {
        guard request.table_scope != nil else { return request.nodeLimit }
        return max(request.nodeLimit - tableScopeNodeRefs.count, 0)
    }

    func reserveTableScopeNode(_ element: AXUIElement) -> Bool {
        guard request.table_scope != nil else { return true }
        if tableScopeNodeRefs.contains(where: { CFEqual($0, element) }) { return true }
        guard tableScopeNodeRefs.count < request.nodeLimit else { return false }
        tableScopeNodeRefs.append(element)
        return true
    }

    func attribute(_ element: AXUIElement, _ name: String, required: Bool = false) -> CFTypeRef? {
        guard budget(), beforeQuery(element) else { return nil }
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        if request.background_target != nil, !budget() { return nil }
        if error == .success { return value }
        if error != .attributeUnsupported && error != .noValue || required {
            mark("AX attribute unavailable: \(name) (\(error.rawValue))")
        }
        return nil
    }

    func semanticText(_ text: String, attribute name: String) -> String {
        // The bounded projection cannot establish a complete label or value:
        // a discarded suffix may distinguish two execution targets.
        if text.utf8.prefix(513).count > 512 { mark("AX text budget exceeded: \(name)") }
        return boundedText(text)
    }

    func semanticValue(_ text: String, registeredEditor: Bool) -> String {
        let bytes = registeredEditor ? 2048 : 512
        if text.utf8.prefix(bytes + 1).count > bytes { mark("AX text budget exceeded: \(kAXValueAttribute)") }
        // Values participate in exact predicates. Do not strip Unicode or
        // control scalars and turn a different UI value into a matching one.
        var result = String(decoding: text.utf8.prefix(bytes), as: UTF8.self)
        while result.utf8.count > bytes { result.removeLast() }
        return result
    }

    func string(_ element: AXUIElement, _ name: String, required: Bool = false) -> String? {
        attribute(element, name, required: required).flatMap { $0 as? String }
            .map { semanticText($0, attribute: name) }
    }

    func boolean(_ element: AXUIElement, _ name: String) -> Bool? {
        (attribute(element, name) as? NSNumber)?.boolValue
    }

    func strictBoolean(_ element: AXUIElement, _ name: String) -> Bool? {
        guard let raw = attribute(element, name, required: true) else { return nil }
        guard CFGetTypeID(raw) == CFBooleanGetTypeID(), let number = raw as? NSNumber else {
            mark("AX Boolean type unavailable: \(name)")
            return nil
        }
        return number.boolValue
    }

    func proofString(_ element: AXUIElement, _ name: String, required: Bool) -> String? {
        guard let raw = attribute(element, name, required: required) else { return nil }
        guard let value = raw as? String else {
            mark("AX string type unavailable: \(name)")
            return nil
        }
        return semanticText(value, attribute: name)
    }

    private func registeredWindowRootObservations(_ elements: [AXUIElement],
                                                  nativeWindows: [NativeWindow]) -> [RegisteredAuxiliaryAXWindowRootObservation] {
        var observations = elements.map { element in
            var pid: pid_t = 0
            let processPID: UInt32? = beforeQuery(element)
                && AXUIElementGetPid(element, &pid) == .success && pid > 0
                ? UInt32(pid) : nil
            if processPID != app.pid { mark("AX window process identity unavailable") }
            let role = proofString(element, kAXRoleAttribute, required: true)
            let subrole = proofString(element, kAXSubroleAttribute, required: elements.count > 1)
            let rootFrame = frame(element)
            let matches = rootFrame.map { frame in
                nativeWindows.filter { $0.pid == app.pid && $0.frame == frame }
            } ?? []
            return RegisteredAuxiliaryAXWindowRootObservation(
                element: MenuRetainedToken(element),
                facts: RegisteredAuxiliaryAXWindowFacts(pid: processPID, role: role, subrole: subrole,
                    frame: rootFrame, modal: nil, focused: nil, exactCGMatches: matches))
        }
        let standardIndices = observations.indices.filter {
            observations[$0].facts.role == kAXWindowRole
                && observations[$0].facts.subrole == kAXStandardWindowSubrole
        }
        let dialogIndices = observations.indices.filter {
            observations[$0].facts.role == kAXWindowRole && observations[$0].facts.subrole == "AXDialog"
        }
        if observations.count == 2, standardIndices.count == 1, dialogIndices.count == 1 {
            for index in observations.indices {
                let element = elements[index]
                let modal = strictBoolean(element, kAXModalAttribute)
                let focused = index == dialogIndices[0] ? strictBoolean(element, kAXFocusedAttribute) : nil
                let old = observations[index]
                observations[index] = RegisteredAuxiliaryAXWindowRootObservation(
                    element: old.element,
                    facts: RegisteredAuxiliaryAXWindowFacts(pid: old.facts.pid, role: old.facts.role,
                        subrole: old.facts.subrole, frame: old.facts.frame, modal: modal,
                        focused: focused, exactCGMatches: old.facts.exactCGMatches))
            }
        }
        return observations
    }

    private func ownsAuxiliaryPrivacyAuditInput(_ input: RegisteredAuxiliaryPrivacyAuditInput) -> Bool {
        guard let current = auxiliaryPrivacyAuditInput else { return false }
        return current.bundleID == input.bundleID && current.processID == input.processID
            && current.standardRoot.token === input.standardRoot.token
            && current.standardRoot.facts == input.standardRoot.facts
            && current.dialogRoot.token === input.dialogRoot.token
            && current.dialogRoot.facts == input.dialogRoot.facts
            && current.processStamp == input.processStamp
            && current.cgInventory == input.cgInventory
    }

    /// Return the retained actual roots only to code running synchronously on
    /// this reader's AX worker. The caller must revalidate before and after its
    /// descendant audit; these references never enter Structure or Source wire.
    func auxiliaryPrivacyAuditRootElements(
        _ input: RegisteredAuxiliaryPrivacyAuditInput
    ) -> (standard: AXUIElement, dialog: AXUIElement)? {
        guard budget(), ownsAuxiliaryPrivacyAuditInput(input),
              CFGetTypeID(input.standardRoot.token.element) == AXUIElementGetTypeID(),
              CFGetTypeID(input.dialogRoot.token.element) == AXUIElementGetTypeID() else { return nil }
        return (unsafeDowncast(input.standardRoot.token.element, to: AXUIElement.self),
                unsafeDowncast(input.dialogRoot.token.element, to: AXUIElement.self))
    }

    /// Re-read the exact root/focus/process/CG boundary under the original AX
    /// deadline. An equal frame with a replacement AX object is rejected.
    func revalidateAuxiliaryPrivacyAuditInput(
        _ input: RegisteredAuxiliaryPrivacyAuditInput,
        application: AXUIElement,
        expectedStandard: AXUIElement
    ) -> Bool {
        guard budget(), ownsAuxiliaryPrivacyAuditInput(input),
              input.bundleID == app.bundle_id, input.processID == app.pid,
              frontmost, !unsupportedModalFound, !transientMenuFound,
              !auxiliaryPrivacyMenuProven,
              CFGetTypeID(application) == AXUIElementGetTypeID(),
              CFGetTypeID(expectedStandard) == AXUIElementGetTypeID() else { return false }

        let system = AXUIElementCreateSystemWide()
        guard AXUIElementSetMessagingTimeout(system, 0.04) == .success,
              let liveAXWindows = boundedRootWindows(application), liveAXWindows.count == 2,
              budget(),
              let focusedRaw = attribute(application, kAXFocusedWindowAttribute, required: true),
              CFGetTypeID(focusedRaw) == AXUIElementGetTypeID(),
              CFEqual(focusedRaw, expectedStandard),
              let focusedApplicationRaw = attribute(system, kAXFocusedApplicationAttribute, required: true),
              CFGetTypeID(focusedApplicationRaw) == AXUIElementGetTypeID() else { return false }

        let focusedApplication = unsafeDowncast(focusedApplicationRaw, to: AXUIElement.self)
        var focusedPID: pid_t = 0
        guard AXUIElementGetPid(focusedApplication, &focusedPID) == .success,
              focusedPID > 0, UInt32(focusedPID) == input.processID,
              budget() else { return false }

        let liveCGInventory = targetWindows(pid: input.processID)
        let liveRoots = registeredWindowRootObservations(liveAXWindows, nativeWindows: liveCGInventory)
            .map { RegisteredAuxiliaryPrivacyAuditRoot(token: $0.element, facts: $0.facts) }
        let currentProcessStamp = ProcessStamp.read(pid: input.processID)
        let menuDrawingFound = !nativeMenuDrawingWindows(pid: input.processID).isEmpty
        guard budget() else { return false }
        return registeredAuxiliaryPrivacyAuditRevalidationMatches(
            input: input, currentRoots: liveRoots, expectedStandard: expectedStandard,
            focusedWindow: focusedRaw, currentProcessStamp: currentProcessStamp,
            currentCGInventory: liveCGInventory, frontmost: true,
            transientMenuFound: transientMenuFound, menuDrawingFound: menuDrawingFound,
            menuProven: auxiliaryPrivacyMenuProven)
    }

    func frame(_ element: AXUIElement) -> Rect? {
        guard let position = attribute(element, kAXPositionAttribute, required: true),
              CFGetTypeID(position) == AXValueGetTypeID(),
              let size = attribute(element, kAXSizeAttribute, required: true),
              CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var p = CGPoint.zero; var s = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &p),
              AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &s) else {
            mark("AX geometry type unavailable"); return nil
        }
        let result = Rect(CGRect(origin: p, size: s))
        guard result.valid else { mark("AX geometry invalid"); return nil }
        return result
    }

    func children(_ element: AXUIElement, attribute name: String, maximum: Int, required: Bool) -> [AXUIElement] {
        guard budget(), beforeQuery(element) else { return [] }
        var count = 0
        let countError = AXUIElementGetAttributeValueCount(element, name as CFString, &count)
        if request.background_target != nil, !budget() { return [] }
        if countError == .attributeUnsupported || countError == .noValue {
            if required { mark("AX child list unavailable: \(name)") }
            return []
        }
        guard countError == .success else { mark("AX child count failed: \(countError.rawValue)"); return [] }
        guard count > 0 else { return [] }
        let remaining = min(maximum, remainingTableScopeNodeBudget)
        if count > remaining { mark("AX child list truncated") }
        guard remaining > 0, budget(), beforeQuery(element) else { return [] }
        var result: CFArray?
        let error = AXUIElementCopyAttributeValues(element, name as CFString, 0, min(count, remaining), &result)
        if request.background_target != nil, !budget() { return [] }
        guard error == .success, let values = result as? [AXUIElement] else {
            mark("AX child read failed: \(error.rawValue)"); return []
        }
        return values
    }

    func boundedRootWindows(_ application: AXUIElement) -> [AXUIElement]? {
        guard budget(), beforeQuery(application) else { return nil }
        var count = 0
        let countError = AXUIElementGetAttributeValueCount(application, kAXWindowsAttribute as CFString, &count)
        if request.background_target != nil, !budget() { return nil }
        guard countError == .success, count > 0, count <= 32 else {
            mark("AX root window inventory unavailable or over budget")
            return nil
        }
        let elements = children(application, attribute: kAXWindowsAttribute, maximum: 32, required: true)
        guard elements.count == count, elements.count <= 32 else { return nil }
        return elements
    }

    private func rootFacts(_ elements: [AXUIElement]) -> [AXRootIdentityFact]? {
        guard !elements.isEmpty, elements.count <= 32 else { return nil }
        var facts: [AXRootIdentityFact] = []
        for element in elements {
            guard budget(), beforeQuery(element) else { return nil }
            var pid: pid_t = 0
            let pidError = AXUIElementGetPid(element, &pid)
            if request.background_target != nil, !budget() { return nil }
            guard pidError == .success, pid > 0,
                  UInt32(pid) == app.pid,
                  let role = string(element, kAXRoleAttribute, required: true),
                  role == kAXWindowRole,
                  let rect = frame(element) else { return nil }
            facts.append(AXRootIdentityFact(element: element, role: role,
                subrole: string(element, kAXSubroleAttribute), frame: rect))
        }
        return facts
    }

    private func sameRootFacts(_ before: [AXRootIdentityFact]?,
                               _ after: [AXRootIdentityFact]?) -> Bool {
        guard let before, let after, before.count == after.count,
              before.count > 0, before.count <= 32 else { return false }
        var unmatched = after
        for old in before {
            let matches = unmatched.indices.filter { CFEqual(old.element, unmatched[$0].element) }
            guard matches.count == 1 else { return false }
            let current = unmatched.remove(at: matches[0])
            guard old.role == current.role, old.subrole == current.subrole,
                  old.frame == current.frame else { return false }
        }
        return unmatched.isEmpty
    }

    func actions(_ element: AXUIElement, secure: Bool) -> [String] {
        guard !secure, budget(), beforeQuery(element) else { return [] }
        var names: CFArray?
        let error = AXUIElementCopyActionNames(element, &names)
        var result: [String] = []
        if error == .success, let actions = names as? [String] {
            for (ax, value) in [(kAXPressAction, "press"), (kAXShowMenuAction, "show_menu")] {
                if actions.contains(ax) { result.append(value) }
            }
        } else if error != .notImplemented && error != .attributeUnsupported {
            mark("AX actions unavailable: \(error.rawValue)")
        }
        if budget(), beforeQuery(element) {
            var settable = DarwinBoolean(false)
            let setError = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
            if setError == .success, settable.boolValue { result.append("set_value") }
            else if setError != .attributeUnsupported && setError != .noValue && setError != .success {
                mark("AX value capability unavailable: \(setError.rawValue)")
            }
        }
        return result
    }

    func scrollAxis(_ element: AXUIElement, attribute name: String) -> ScrollAxisState? {
        guard budget(), objects.count < request.nodeLimit,
              let raw = attribute(element, name), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        let bar = unsafeDowncast(raw, to: AXUIElement.self)
        var owner: pid_t = 0
        // Do not read any scrollbar content from a foreign or reused process.
        guard budget(), beforeQuery(bar), AXUIElementGetPid(bar, &owner) == .success, budget(),
              owner > 0, UInt32(owner) == app.pid else {
            mark("AX scrollbar process identity unavailable"); return nil
        }
        guard string(bar, kAXRoleAttribute) == kAXScrollBarRole,
              let value = attribute(bar, kAXValueAttribute) else { return nil }
        // Stock NSScroller supplies AXValue but does not expose AXMin/MaxValue.
        // Preserve that observed value; missing limits remain unknown rather
        // than importing a guessed numeric domain from the scrollbar's role.
        let minimum = attribute(bar, kAXMinValueAttribute)
        let maximum = attribute(bar, kAXMaxValueAttribute)
        guard budget() else { return nil }
        return axScrollAxisState(value: value, minimum: minimum, maximum: maximum)
    }

    func scrollState(_ element: AXUIElement, role: String, secure: Bool) -> ScrollState? {
        guard !secure, role == kAXScrollAreaRole else { return nil }
        let horizontal = scrollAxis(element, attribute: kAXHorizontalScrollBarAttribute)
        let vertical = scrollAxis(element, attribute: kAXVerticalScrollBarAttribute)
        guard horizontal != nil || vertical != nil, budget() else { return nil }
        return ScrollState(horizontal: horizontal, vertical: vertical)
    }

    /// Materialize only objects already enumerated by the same table viewport
    /// read. Header labels are followed upward through their real AXParent chain
    /// and never cause AXColumn children to be enumerated.
    private func materializeScopedTableViewport(
        _ table: ObservedAXTable,
        tableElement scopeTable: AXUIElement,
        tableRole: String,
        tableSubrole: String?,
        tableDepth: Int,
        window: NativeWindow,
        viewport: Rect,
        group: String?,
        sheetRoot: AXUIElement?,
        ownerWindowRoot: MenuRetainedToken
    ) -> Set<String>? {
        guard table.rowsComplete, table.columnsComplete,
              table.rows.allSatisfy(\.complete), budget() else {
            mark("AX scoped table viewport is incomplete")
            return nil
        }

        var plans: [ScopedTableVisitPlan] = []

        func same(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool { CFEqual(lhs, rhs) }

        func parentOf(_ element: AXUIElement) -> AXUIElement? {
            guard budget(), let raw = attribute(element, kAXParentAttribute, required: true),
                  CFGetTypeID(raw) == AXUIElementGetTypeID() else {
                mark("AX scoped table parent is unavailable")
                return nil
            }
            let parent = unsafeDowncast(raw, to: AXUIElement.self)
            var pid: pid_t = 0
            guard budget(), AXUIElementGetPid(parent, &pid) == .success,
                  budget(), pid > 0, UInt32(pid) == app.pid else {
                mark("AX scoped table parent process identity is unavailable")
                return nil
            }
            return parent
        }

        func roleInfo(_ element: AXUIElement) -> (String, String?)? {
            if same(element, scopeTable) { return (tableRole, tableSubrole) }
            if let plan = plans.first(where: { same($0.element, element) }) {
                return (plan.role, plan.subrole)
            }
            guard let role = string(element, kAXRoleAttribute, required: true) else { return nil }
            return (role, string(element, kAXSubroleAttribute))
        }

        func add(
            _ element: AXUIElement,
            expectedRole: String?,
            expectedParent: AXUIElement,
            expectedFrame: Rect?,
            depth: Int,
            siblingIndex: Int?,
            allowExactDuplicate: Bool = false
        ) -> Bool {
            guard budget(), depth <= request.depthLimit else {
                mark("AX scoped table materialization exceeded its depth or time budget")
                return false
            }
            var pid: pid_t = 0
            guard AXUIElementGetPid(element, &pid) == .success,
                  pid > 0, UInt32(pid) == app.pid,
                  let role = string(element, kAXRoleAttribute, required: true),
                  (expectedRole.map({ role == $0 }) ?? true),
                  let actualParent = parentOf(element), same(actualParent, expectedParent),
                  let rect = frame(element), (expectedFrame.map({ rect == $0 }) ?? true) else {
                mark("AX scoped table object role, parent, process, or frame changed")
                return false
            }
            if let existing = plans.first(where: { same($0.element, element) }) {
                let exact = same(existing.parent, expectedParent) && existing.role == role
                    && existing.frame == rect
                guard allowExactDuplicate && exact else {
                    mark("AX scoped table object was repeated")
                    return false
                }
                return true
            }
            guard !seen.contains(where: { same($0, element) }),
                  !observedElements.contains(where: { same($0.element, element) }) else {
                mark("AX scoped table object is already present in the global walk")
                return false
            }
            guard objects.count + plans.count < request.nodeLimit,
                  reserveTableScopeNode(element),
                  let parentInfo = roleInfo(expectedParent) else {
                mark("AX scoped table materialization exceeded its node budget or lost its parent")
                return false
            }
            plans.append(ScopedTableVisitPlan(element: element, parent: expectedParent,
                role: role, subrole: string(element, kAXSubroleAttribute), frame: rect,
                parentRole: parentInfo.0, parentSubrole: parentInfo.1,
                depth: depth, siblingIndex: siblingIndex))
            return true
        }

        for row in table.rows {
            guard add(row.element, expectedRole: kAXRowRole, expectedParent: scopeTable,
                      expectedFrame: row.frame, depth: tableDepth + 1,
                      siblingIndex: nil) else { return nil }
            for cell in row.cells {
                guard add(cell.element, expectedRole: kAXCellRole, expectedParent: row.element,
                          expectedFrame: cell.frame, depth: tableDepth + 2,
                          siblingIndex: nil) else { return nil }
            }
        }

        for column in table.columns {
            guard add(column.element, expectedRole: kAXColumnRole, expectedParent: scopeTable,
                      expectedFrame: column.frame, depth: tableDepth + 1,
                      siblingIndex: nil) else { return nil }
            guard let header = column.header else { continue }
            guard !same(header, column.element), !same(header, scopeTable) else {
                mark("AX scoped table header aliases its column or table")
                return nil
            }

            var chain: [AXUIElement] = []
            var chainVisited: [AXUIElement] = []
            var current = header
            while !same(current, column.element) && !same(current, scopeTable) {
                guard chain.count < request.depthLimit,
                      !chainVisited.contains(where: { same($0, current) }),
                      !seen.contains(where: { same($0, current) }) else {
                    mark("AX scoped table header parent chain is repeated or too deep")
                    return nil
                }
                let currentRole = string(current, kAXRoleAttribute, required: true)
                guard let currentRole,
                      scopedTableHeaderRoleAllowed(currentRole, isHeaderLeaf: same(current, header)) else {
                    let knownRoles = [kAXButtonRole, kAXScrollAreaRole, kAXWindowRole,
                                      kAXColumnRole, kAXTableRole, kAXCellRole, kAXRowRole]
                    let diagnosticRole = currentRole.flatMap { knownRoles.contains($0) ? $0 : nil } ?? "unknown"
                    mark("AX scoped table header parent chain has an unsupported role \(diagnosticRole)")
                    return nil
                }
                chainVisited.append(current)
                chain.append(current)
                guard let parent = parentOf(current) else { return nil }
                current = parent
            }
            guard same(current, column.element) || same(current, scopeTable) else {
                mark("AX scoped table header is detached from its actual column or table")
                return nil
            }
            let parentDepth = same(current, scopeTable) ? tableDepth : tableDepth + 1
            for (offset, element) in chain.reversed().enumerated() {
                guard let expectedRole = string(element, kAXRoleAttribute, required: true) else {
                    mark("AX scoped table header role is unavailable")
                    return nil
                }
                guard let actualParent = parentOf(element),
                      add(element, expectedRole: expectedRole, expectedParent: actualParent,
                          expectedFrame: nil, depth: parentDepth + offset + 1,
                          siblingIndex: nil, allowExactDuplicate: true),
                      let node = plans.first(where: { same($0.element, element) }),
                      scopedTableHeaderRoleAllowed(node.role, isHeaderLeaf: same(element, header)) else {
                    mark("AX scoped table header object has an unsupported role or parent")
                    return nil
                }
            }
        }

        var refs = Set<String>()
        var childGroups: [(element: AXUIElement, value: String?)] = []
        for plan in plans {
            let inheritedGroup: String?
            if same(plan.parent, scopeTable) {
                inheritedGroup = group
            } else if let parentGroup = childGroups.first(where: { same($0.element, plan.parent) }) {
                inheritedGroup = parentGroup.value
            } else {
                mark("AX scoped table object could not link to its parent context")
                return nil
            }
            guard let parentObserved = observedElements.first(where: { same($0.element, plan.parent) }) else {
                mark("AX scoped table object could not link to a materialized parent")
                return nil
            }
            let objectsBefore = objects.count
            let elementsBefore = observedElements.count
            let unsupportedModalBefore = unsupportedModalFound
            visit(plan.element, parent: parentObserved.id, parentRole: plan.parentRole,
                  parentSubrole: plan.parentSubrole, window: window, depth: plan.depth,
                  viewport: viewport, group: inheritedGroup, sheetRoot: sheetRoot,
                  ownerWindowRoot: ownerWindowRoot, parentElement: plan.parent,
                  siblingIndex: plan.siblingIndex, traverseChildren: false)
            if let emitted = observedElements.last, same(emitted.element, plan.element),
               objects.count == objectsBefore + 1,
               objects[..<objectsBefore].contains(where: { $0.instance_ref == emitted.id }) {
                objects.removeLast()
                observedElements.removeLast()
                if let last = seen.last, same(last, plan.element) { seen.removeLast() }
                mark("AX scoped table projection produced a duplicate instance reference")
                return nil
            }
            guard objects.count == objectsBefore + 1,
                  observedElements.count == elementsBefore + 1,
                  let observed = observedElements.last, same(observed.element, plan.element),
                  let projected = objects.last, projected.role == plan.role,
                  projected.subrole == plan.subrole, projected.frame == plan.frame,
                  projected.parent == parentObserved.id, projected.window_id == window.ref,
                  !unsupportedModalFound || unsupportedModalBefore,
                  refs.insert(observed.id).inserted else {
                mark("AX scoped table object could not be safely projected")
                return nil
            }
            let childGroup = sourceGroupContext(
                for: projected.role, title: projected.title,
                description: projected.description, inherited: inheritedGroup)
            childGroups.append((plan.element, childGroup))
        }
        return refs
    }

    func visit(_ element: AXUIElement, parent: String?, parentRole: String?, parentSubrole: String?,
               window: NativeWindow, depth: Int, viewport: Rect, group: String?,
               sheetRoot: AXUIElement?, ownerWindowRoot: MenuRetainedToken,
               parentElement: AXUIElement?, siblingIndex: Int?, traverseChildren: Bool = true) {
        guard budget() else { return }
        guard objects.count < request.nodeLimit, reserveTableScopeNode(element) else {
            mark("AX node budget exceeded"); return
        }
        guard depth <= request.depthLimit else { mark("AX depth budget exceeded"); return }
        guard !seen.contains(where: { CFEqual($0, element) }) else { mark("AX cyclic or repeated element"); return }
        seen.append(element)
        var owner: pid_t = 0
        guard beforeQuery(element), AXUIElementGetPid(element, &owner) == .success,
              owner > 0, UInt32(owner) == app.pid else {
            mark("AX child process identity unavailable"); return
        }
        let role = string(element, kAXRoleAttribute, required: true)
        let subrole = string(element, kAXSubroleAttribute)
        guard let role else { return }
        guard let rect = frame(element) else { return }
        let modal = boolean(element, kAXModalAttribute)
        let elementFocused = boolean(element, kAXFocusedAttribute)
        let isSheetRole = role == kAXSheetRole
        let hasSheetRole = isSheetRole || subrole == kAXSheetRole
        let isRegisteredAuxiliaryDialogRoot = isRegisteredAuxiliaryAXDialogRoot(
            bundleID: app.bundle_id, role: role, subrole: subrole,
            topLevel: parent == nil && depth == 0)
        let hasUnsupportedLayerRole = ["AXDialog", "AXPopover"].contains(role)
            || subrole == "AXPopover"
            || (subrole == "AXDialog" && !isRegisteredAuxiliaryDialogRoot)
        if modal == true {
            modalFound = true
            unsupportedModalFound = true
        }
        if hasSheetRole || hasUnsupportedLayerRole || isRegisteredAuxiliaryDialogRoot { modalFound = true }
        if hasUnsupportedLayerRole || (subrole == kAXSheetRole && !isSheetRole) {
            unsupportedModalFound = true
        }
        if isRegisteredAuxiliaryDialogRoot { auxiliaryDialogVisitCount += 1 }
        if isSheetRole { modalSheetCount += 1 }

        var projectedWindow = window
        var projectedParent = parent
        var projectedSheet = false
        let nextSheetRoot: AXUIElement?
        if isSheetRole {
            let focusedWindowMatchesSheet = focusedWindowElement.map { CFEqual($0, element) } ?? false
            if canProjectMvpAXSheet(
                bundleID: app.bundle_id, frontmost: frontmost,
                focusedWindowMatchesSheet: focusedWindowMatchesSheet,
                sheetRole: role, sheetFocused: elementFocused, sheetModal: modal,
                sheetSubrole: subrole, parentRole: parentRole, parentSubrole: parentSubrole,
                depth: depth,
                axWindowCount: axWindowRootCount, cgWindowCount: nativeWindows.count),
               let sheetWindow = matchAXSheetWindow(rect, attachedTo: window, windows: nativeWindows) {
                projectedWindow = sheetWindow
                projectedParent = nil
                projectedSheet = true
                modalSheetWindows.append((window: sheetWindow, title: nil))
            }
        }
        nextSheetRoot = projectedSheet ? element : sheetRoot
        if let sheetRoot, !CFEqual(element, sheetRoot) {
            guard let topLevel = attribute(element, kAXTopLevelUIElementAttribute, required: true),
                  CFGetTypeID(topLevel) == AXUIElementGetTypeID(), CFEqual(topLevel, sheetRoot) else {
                mark("AX sheet descendant is outside its certified top-level root")
                return
            }
        }
        // Editable text is private unless the registered policy matches this
        // exact process and CG-matched window; secure/unknown subroles stay private.
        let registered = request.text_policy?.valid(bundle: app.bundle_id, pid: request.pid) == true &&
            request.pid == app.pid && request.text_policy?.window_id == projectedWindow.ref
        let secure = isSensitiveField(role: role, subrole: subrole, registeredEditor: registered)
        if secure { secureFrames.append(rect) }
        let title = secure ? nil : string(element, kAXTitleAttribute)
        let description = secure ? nil : string(element, kAXDescriptionAttribute)
        var value: UiValue?
        if !secure, let raw = attribute(element, kAXValueAttribute) {
            if let number = raw as? NSNumber {
                value = axNumericValue(number, role: role)
            } else if let text = raw as? String { value = .text(semanticValue(text, registeredEditor: registered && [kAXTextFieldRole, kAXTextAreaRole].contains(role))) }
        }
        let assignment: AXIdentityAssignment
        if let identityProvider {
            guard let provided = identityProvider(element, role, subrole, rect, projectedWindow.ref,
                    ownerWindowRoot) else {
                mark("AX instance continuity could not be established")
                return
            }
            assignment = provided
        } else {
            assignment = AXIdentityAssignment(instance_ref: "ax-\(app.pid)-\(runID)-\(objects.count)",
                identity_continuity: .readScoped)
        }
        let id = assignment.instance_ref
        if role == kAXMenuRole { transientMenuFound = true }
        let nextGroup = sourceGroupContext(
            for: role, title: title, description: description, inherited: group)
        let objectViewport = projectedSheet ? rect : viewport
        objects.append(UiObject(instance_ref: id, parent: projectedParent, window_id: projectedWindow.ref,
                                role: role, subrole: subrole, title: title, description: description,
                                value: value, enabled: boolean(element, kAXEnabledAttribute) ?? false,
                                focused: elementFocused ?? false, frame: rect,
                                actions: request.background_target == nil
                                    ? actions(element, secure: secure) : [],
                                in_view: rect.intersects(objectViewport),
                                group: group, secure: secure, identity_continuity: assignment.identity_continuity,
                                scroll: scrollState(element, role: role, secure: secure)))
        observedElements.append(ObservedAXElement(element: element, id: id, parentElement: parentElement,
            siblingIndex: siblingIndex, identity_continuity: assignment.identity_continuity))
        let clip = projectedSheet || role == kAXMenuRole ? rect :
            role == kAXScrollAreaRole ? Rect(rect.cgRect.intersection(viewport.cgRect)) : viewport
        var observedTableRegistered = false
        var observedTable: ObservedAXTable?
        if role == kAXTableRole, let table = observeTableViewport(element, tableID: id,
            parentID: projectedParent, viewport: viewport) {
            observedTable = table
            observedTableRegistered = true
        }
        let scopeCensusComplete = pendingTableScopeSearch.map { $0.incompleteReason == nil } ?? false
        let prunableScopeTable = pendingTableScopeSearch.map {
            $0.incompleteReason == nil
                && $0.prunableTables.contains(where: { CFEqual($0, element) })
        } ?? false
        let materializeThisTable = pendingTableScopeSearch.map {
            $0.incompleteReason == nil && $0.candidates.count == 1
                && CFEqual($0.candidates[0].table, element)
        } ?? false
        let scopeWalkDecision = TableScopeSearchValidation.globalWalkDecision(
            scopeRequested: request.table_scope != nil, censusComplete: scopeCensusComplete,
            roleIsTable: role == kAXTableRole, viewportRegistered: observedTableRegistered,
            exactScopeReference: prunableScopeTable)
        switch scopeWalkDecision {
        case .pruneTableRowsAndMarkGlobalPartial:
            mark(scopedTableRowsOmittedReason)
            if var table = observedTable {
                if materializeThisTable {
                    table.scopedMaterializedRefs = materializeScopedTableViewport(
                        table, tableElement: element, tableRole: role, tableSubrole: subrole,
                        tableDepth: depth, window: projectedWindow, viewport: clip,
                        group: nextGroup, sheetRoot: nextSheetRoot,
                        ownerWindowRoot: ownerWindowRoot) ?? []
                    if table.scopedMaterializedRefs?.isEmpty == true,
                       !table.rows.isEmpty || !table.columns.isEmpty {
                        mark("AX scoped table visible-object materialization is incomplete")
                    }
                }
                observedTables.append(table)
            } else {
                mark("AX scoped table viewport disappeared before materialization")
            }
            return
        case .traverseChildren:
            if let observedTable { observedTables.append(observedTable) }
            break
        }
        // The viewport becomes eligible only if the completed read proves the
        // menu context below; otherwise the whole transient read stays partial.
        guard traverseChildren else { return }
        let childElements = children(element, attribute: kAXChildrenAttribute,
                                     maximum: min(request.nodeLimit - objects.count,
                                                  remainingTableScopeNodeBudget), required: projectedSheet)
        if projectedSheet && childElements.isEmpty { mark("AX sheet child list unavailable or empty") }
        for (index, child) in childElements.enumerated() {
            visit(child, parent: id, parentRole: role, parentSubrole: subrole,
                  window: projectedWindow, depth: depth + 1,
                  viewport: clip, group: nextGroup, sheetRoot: nextSheetRoot,
                  ownerWindowRoot: ownerWindowRoot, parentElement: element, siblingIndex: index)
        }
    }

    private func modalAXModalState(_ element: AXUIElement) -> ModalAXModalState {
        guard budget(), beforeQuery(element) else { return .unavailable }
        var raw: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, kAXModalAttribute as CFString, &raw)
        guard budget() else { return .unavailable }
        if result == .attributeUnsupported || result == .noValue { return .absent }
        guard result == .success, let raw, CFGetTypeID(raw) == CFBooleanGetTypeID(),
              let number = raw as? NSNumber else {
            mark("modal AXModal state unavailable")
            return .unavailable
        }
        return number.boolValue ? .trueValue : .falseValue
    }

    private func modalChildren(_ element: AXUIElement, role: String) -> [AXUIElement]? {
        guard budget(), beforeQuery(element) else { return nil }
        var count = 0
        let countResult = AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count)
        guard budget() else { return nil }
        if countResult == .attributeUnsupported || countResult == .noValue {
            let knownLeaves: Set<String> = [
                "AXButton", "AXPopUpButton", "AXMenuItem", "AXStaticText", "AXImage",
                "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton", "AXLink"
            ]
            guard knownLeaves.contains(role) else {
                mark("modal AX child list unavailable for non-leaf role")
                return nil
            }
            return []
        }
        guard countResult == .success, count >= 0, count <= min(request.nodeLimit, 128) else {
            mark("modal AX child list is incomplete or over budget")
            return nil
        }
        if count == 0 { return [] }
        guard budget(), beforeQuery(element) else { return nil }
        var raw: CFArray?
        let copyResult = AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString,
            0, count, &raw)
        guard copyResult == .success, let raw,
              let values = raw as? [AXUIElement], values.count == count,
              values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
              budget() else {
            mark("modal AX child copy was incomplete")
            return nil
        }
        return values
    }

    private func modalSameElements(_ lhs: [AXUIElement], _ rhs: [AXUIElement]) -> Bool {
        lhs.count == rhs.count && zip(lhs, rhs).allSatisfy { CFEqual($0.0, $0.1) }
    }

    private func modalPIDMatches(_ element: AXUIElement) -> Bool {
        guard budget(), beforeQuery(element) else { return false }
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success
            && pid > 0 && UInt32(pid) == app.pid && budget()
    }

    private func modalRole(_ element: AXUIElement) -> String? {
        modalProofString(element, kAXRoleAttribute, required: true)
    }

    private func modalProofString(_ element: AXUIElement, _ name: String, required: Bool) -> String? {
        guard let raw = attribute(element, name, required: required) else { return nil }
        guard let value = raw as? String, validModalAXString(value) else {
            mark("MODAL AX string is malformed: \(name)")
            return nil
        }
        return value
    }

    private func modalFingerprint(role: String, subrole: String?, title: String?, description: String?,
                                  frame: Rect, windowID: String, siblingIndex: Int,
                                  ancestors: [String]) -> MenuFingerprint? {
        guard siblingIndex >= 0, siblingIndex < 256, frame.valid,
              [frame.x, frame.y, frame.width, frame.height].allSatisfy({ (-100_000...100_000).contains($0) }) else {
            return nil
        }
        // Registered modal category controls use the native popup convention:
        // their public editor name is the observed AXDescription, not a
        // selected-value AXTitle. The caller has already required the exact
        // frozen description before this fingerprint is constructed.
        let label = role == "AXPopUpButton" ? (description ?? "") : (title ?? description ?? "")
        return MenuFingerprint(app: app.bundle_id, app_pid: app.pid, window_id: windowID,
            ancestor_roles: ancestors, group: nil, role: role, subrole: subrole,
            label: menuNormalizeLabel(label),
            sibling_index: UInt32(siblingIndex),
            frame: [frame.x, frame.y, frame.width, frame.height].map { Int64($0.rounded()) },
            scroll_container: nil)
    }

    /// Reconstruct the registered LIST-01 radio projection from every actual
    /// direct AXChildren entry of the exact focused normal window. This is an
    /// independent closed census; failure never changes generic completeness.
    private func rowRevisitProjection(
        scope: RowRevisitScopeRequest,
        structure: Structure
    ) -> RowRevisitRawProjection? {
        guard let configuredScope = request.row_revisit_scope,
              request.validRowRevisitScope(), scope == configuredScope,
              request.command == "watch", frontmost, rootIdentityVerified,
              request.background_target == nil, request.row_popup_scope == nil,
              request.modal_scope == nil, request.modal_parent_window_id == nil,
              request.text_policy?.valid(bundle: app.bundle_id, pid: app.pid) == true,
              let expectedWindowID = request.text_policy?.window_id,
              structure.active_layer == expectedWindowID,
              secureFrames.isEmpty, !modalFound, !unsupportedModalFound,
              modalSheetCount == 0, !transientMenuFound,
              structure.menu_context == nil, structure.modal_context == nil,
              structure.modal_completion_context == nil,
              structure.modal_parent_activation_context == nil,
              nativeMenuDrawingWindows(pid: app.pid).isEmpty,
              objects.count == observedElements.count else { return nil }

        let normalWindows = structure.windows.filter {
            $0.window_id == expectedWindowID && $0.kind == "window"
                && !$0.modal && $0.owner_bundle_id == app.bundle_id
        }
        guard let nativeWindow = normalWindows.count == 1 ? normalWindows.first : nil,
              nativeWindows.filter({ $0.ref == expectedWindowID && $0.pid == app.pid }).count == 1,
              let nativeMatch = nativeWindows.first(where: {
                  $0.ref == expectedWindowID && $0.pid == app.pid
              }), nativeMatch.frame == nativeWindow.frame,
              let focusedWindowElement,
              CFGetTypeID(focusedWindowElement) == AXUIElementGetTypeID() else { return nil }

        let rootEntries = zip(objects, observedElements).filter {
            $0.0.window_id == expectedWindowID && $0.0.role == kAXWindowRole
                && $0.0.subrole == kAXStandardWindowSubrole && $0.0.parent == nil
                && $0.1.parentElement == nil
                && CFEqual(focusedWindowElement, $0.1.element)
        }
        guard rootEntries.count == 1 else { return nil }
        let rootObject = rootEntries[0].0
        let rootObserved = rootEntries[0].1
        guard !rootObject.secure, rootObject.frame == nativeWindow.frame,
              rootObject.in_view,
              structure.objects.filter({
                  $0.window_id == expectedWindowID && $0.role == kAXWindowRole && $0.parent == nil
              }).count == 1 else { return nil }

        func ready(_ element: AXUIElement) -> Bool {
            uptimeNs() < deadline
                && AXUIElementSetMessagingTimeout(element, 0.04) == .success
                && uptimeNs() < deadline
        }
        func copy(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?)? {
            guard ready(element) else { return nil }
            var raw: CFTypeRef?
            let error = AXUIElementCopyAttributeValue(element, name as CFString, &raw)
            guard uptimeNs() < deadline else { return nil }
            return (error, raw)
        }
        func requiredString(_ element: AXUIElement, _ name: String) -> String? {
            guard let (error, raw) = copy(element, name), error == .success,
                  let raw, CFGetTypeID(raw) == CFStringGetTypeID() else { return nil }
            return raw as? String
        }
        func optionalString(_ element: AXUIElement, _ name: String) -> (valid: Bool, value: String?) {
            guard let (error, raw) = copy(element, name) else { return (false, nil) }
            if error == .attributeUnsupported || error == .noValue { return (true, nil) }
            guard error == .success, let raw,
                  CFGetTypeID(raw) == CFStringGetTypeID(), let value = raw as? String else {
                return (false, nil)
            }
            return (true, value)
        }
        func readFrame(_ element: AXUIElement) -> Rect? {
            guard let (positionError, position) = copy(element, kAXPositionAttribute),
                  positionError == .success, let position,
                  CFGetTypeID(position) == AXValueGetTypeID(),
                  let (sizeError, size) = copy(element, kAXSizeAttribute),
                  sizeError == .success, let size,
                  CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
            var point = CGPoint.zero
            var dimensions = CGSize.zero
            guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
                  AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &dimensions) else {
                return nil
            }
            let result = Rect(CGRect(origin: point, size: dimensions))
            return result.valid ? result : nil
        }
        func directChildren() -> [AXUIElement]? {
            guard ready(rootObserved.element) else { return nil }
            var count = 0
            let countError = AXUIElementGetAttributeValueCount(
                rootObserved.element, kAXChildrenAttribute as CFString, &count)
            guard countError == .success, (2...64).contains(count), uptimeNs() < deadline,
                  ready(rootObserved.element) else { return nil }
            var raw: CFArray?
            let error = AXUIElementCopyAttributeValues(
                rootObserved.element, kAXChildrenAttribute as CFString, 0, count, &raw)
            guard error == .success, uptimeNs() < deadline,
                  let children = raw as? [AXUIElement], children.count == count else { return nil }
            return children
        }
        func exactElementParent(_ element: AXUIElement, _ expected: AXUIElement) -> Bool {
            guard let (error, raw) = copy(element, kAXParentAttribute), error == .success,
                  let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return false }
            return CFEqual(unsafeDowncast(raw, to: AXUIElement.self), expected)
        }
        func strictAXBoolean(_ element: AXUIElement, _ name: String) -> Bool? {
            guard let (error, raw) = copy(element, name), error == .success,
                  let raw, CFGetTypeID(raw) == CFBooleanGetTypeID(),
                  let number = raw as? NSNumber else { return nil }
            return number.boolValue
        }
        func selectedRadioValue(_ element: AXUIElement) -> Bool? {
            guard let (error, raw) = copy(element, kAXValueAttribute), error == .success,
                  let raw, let number = raw as? NSNumber else { return nil }
            if CFGetTypeID(raw) == CFBooleanGetTypeID() { return number.boolValue }
            guard CFGetTypeID(raw) == CFNumberGetTypeID() else { return nil }
            if number.doubleValue == 0 { return false }
            if number.doubleValue == 1 { return true }
            return nil
        }
        func pressAction(_ element: AXUIElement) -> Bool? {
            guard ready(element) else { return nil }
            var raw: CFArray?
            let error = AXUIElementCopyActionNames(element, &raw)
            guard error == .success, uptimeNs() < deadline,
                  let names = raw as? [String], names.count <= 64,
                  names.allSatisfy({ $0.utf8.count <= 128 }) else { return nil }
            return names.contains(kAXPressAction)
        }

        let application = AXUIElementCreateApplication(pid_t(app.pid))
        var rootPID: pid_t = 0
        guard ready(rootObserved.element),
              AXUIElementGetPid(rootObserved.element, &rootPID) == .success,
              rootPID > 0, UInt32(rootPID) == app.pid,
              exactElementParent(rootObserved.element, application),
              let rootFrame = readFrame(rootObserved.element),
              rootFrame == nativeWindow.frame,
              requiredString(rootObserved.element, kAXRoleAttribute) == kAXWindowRole,
              requiredString(rootObserved.element, kAXSubroleAttribute) == kAXStandardWindowSubrole,
              strictAXBoolean(rootObserved.element, kAXModalAttribute) == false,
              let childrenBefore = directChildren() else { return nil }

        let observedDirectChildren = observedElements.filter {
            guard let parent = $0.parentElement else { return false }
            return CFEqual(parent, rootObserved.element)
        }
        guard observedDirectChildren.count == childrenBefore.count else { return nil }
        var censusChildren: [RowRevisitNavigationChild] = []
        censusChildren.reserveCapacity(childrenBefore.count)
        for (index, childElement) in childrenBefore.enumerated() {
            var childPID: pid_t = 0
            guard ready(childElement),
                  AXUIElementGetPid(childElement, &childPID) == .success,
                  childPID > 0, UInt32(childPID) == app.pid,
                  exactElementParent(childElement, rootObserved.element) else { return nil }
            let matchingObserved = observedElements.filter { CFEqual($0.element, childElement) }
            guard matchingObserved.count == 1,
                  let observed = matchingObserved.first,
                  observed.parentElement.map({ CFEqual($0, rootObserved.element) }) == true,
                  observed.siblingIndex == index,
                  let objectIndex = observedElements.firstIndex(where: { $0.id == observed.id }),
                  objectIndex < objects.count else { return nil }
            let object = objects[objectIndex]
            guard object.instance_ref == observed.id, object.parent == rootObject.instance_ref,
                  object.window_id == expectedWindowID,
                  let role = requiredString(childElement, kAXRoleAttribute),
                  role == object.role,
                  let frame = readFrame(childElement), frame == object.frame else { return nil }
            let subroleResult = optionalString(childElement, kAXSubroleAttribute)
            guard subroleResult.valid, subroleResult.value == object.subrole,
                  frame.intersects(nativeWindow.frame) == object.in_view else { return nil }

            let secureFact: Bool?
            if object.secure || role == "AXSecureTextField"
                || subroleResult.value == kAXSecureTextFieldSubrole {
                secureFact = true
            } else if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role)
                        && subroleResult.value == nil {
                secureFact = nil
            } else {
                secureFact = false
            }
            guard secureFact == false else { return nil }
            let title = optionalString(childElement, kAXTitleAttribute)
            let description = optionalString(childElement, kAXDescriptionAttribute)
            guard title.valid, description.valid,
                  title.value == object.title,
                  description.value == object.description else { return nil }

            let isRadio = role == kAXRadioButtonRole
            let enabled: Bool?
            let selected: Bool?
            let hasPress: Bool
            if isRadio {
                guard let currentEnabled = strictAXBoolean(childElement, kAXEnabledAttribute),
                      currentEnabled == object.enabled,
                      let currentSelected = selectedRadioValue(childElement),
                      case .bool(let sourceSelected)? = object.value,
                      sourceSelected == currentSelected,
                      let currentPress = pressAction(childElement),
                      currentPress == object.actions.contains("press") else { return nil }
                enabled = currentEnabled
                selected = currentSelected
                hasPress = currentPress
            } else {
                enabled = nil
                selected = nil
                hasPress = object.actions.contains("press")
            }
            censusChildren.append(RowRevisitNavigationChild(
                instance_ref: object.instance_ref,
                parent_instance_ref: rootObject.instance_ref,
                window_id: object.window_id,
                role: role,
                title: title.value,
                description: description.value,
                frame: frame,
                enabled: enabled,
                in_view: object.in_view,
                secure: secureFact,
                group: object.group,
                has_scroll: role == kAXScrollAreaRole || object.scroll != nil,
                actions: hasPress ? ["press"] : [],
                selected: selected))
        }
        guard let childrenAfter = directChildren(), childrenAfter.count == childrenBefore.count,
              zip(childrenBefore, childrenAfter).allSatisfy({ CFEqual($0, $1) }) else { return nil }
        let census = RowRevisitNavigationChildCensus(
            child_list_complete: true,
            membership_stable: true,
            reported_child_count: childrenBefore.count,
            children: censusChildren)
        return RowRevisitNavigationProjection.build(
            scope: scope,
            rootInstanceRef: rootObject.instance_ref,
            windowID: expectedWindowID,
            windowFrame: nativeWindow.frame,
            census: census)?.projection
    }

    func read(frontmostPID: UInt32?) -> StructureRead {
        if let modalScope = request.modal_scope {
            return readModalScoped(scope: modalScope, frontmostPID: frontmostPID)
        }
        var structure = Structure(app: app)
        auxiliaryPrivacyAuditInput = nil
        auxiliaryPrivacyMenuProven = false
        let system = AXUIElementCreateSystemWide()
        // Applying the timeout to the system-wide element sets the default for
        // every AX element in this helper, including descendants.
        let inheritedTimeout: Float = request.background_target == nil ? 0.04 : 0.025
        let systemTimeoutReady = request.background_target == nil
            ? AXUIElementSetMessagingTimeout(system, inheritedTimeout) == .success
            : beforeQuery(system)
        guard systemTimeoutReady else {
            structure.incomplete_reason = "AX global messaging timeout could not be installed"
            return StructureRead(structure: structure, started: started, finished: uptimeNs(), secureFrames: [],
                                 privacyRejection: .readUnavailable)
        }
        let application = AXUIElementCreateApplication(pid_t(app.pid))
        let applicationTimeoutReady = request.background_target == nil
            ? AXUIElementSetMessagingTimeout(application, inheritedTimeout) == .success
            : beforeQuery(application)
        guard applicationTimeoutReady else {
            structure.incomplete_reason = "AX application timeout could not be installed"
            return StructureRead(structure: structure, started: started, finished: uptimeNs(), secureFrames: [],
                                 privacyRejection: .readUnavailable)
        }
        let registeredAuxiliaryProofScope = request.background_target == nil
            && supportsRegisteredAuxiliaryAXDialogMetadata(bundleID: app.bundle_id)
        let processBefore = registeredAuxiliaryProofScope ? ProcessStamp.read(pid: app.pid) : nil
        let nativeWindows = targetWindows(pid: app.pid)
        let axWindows = boundedRootWindows(application) ?? []
        let rootFactsBefore = rootFacts(axWindows)
        let focused = request.background_target == nil
            ? attribute(application, kAXFocusedWindowAttribute,
                required: registeredAuxiliaryProofScope && axWindows.count > 1)
            : nil
        self.nativeWindows = nativeWindows
        self.axWindowRootCount = axWindows.count
        self.frontmost = frontmostPID == app.pid
        self.focusedWindowElement = focused
        let auxiliaryRootsBefore = registeredAuxiliaryProofScope
            ? registeredWindowRootObservations(axWindows, nativeWindows: nativeWindows) : []
        var focusedNativeWindowMatches: [NativeWindow] = []
        if let tableScope = request.table_scope {
            pendingTableScopeSearch = captureTableScopeSearch(request: tableScope,
                frontmostPID: frontmostPID, axWindows: axWindows, focusedWindow: focused,
                nativeWindows: nativeWindows)
        }
        for (index, axWindow) in axWindows.enumerated() {
            guard budget(), let rect = frame(axWindow) else { continue }
            guard let window = matchAXWindow(rect, windows: nativeWindows) else {
                mark("AX window could not be uniquely matched to an on-screen window"); continue
            }
            let modal = boolean(axWindow, kAXModalAttribute) ?? false
            structure.windows.append(window.structureInfo(title: string(axWindow, kAXTitleAttribute),
                                                          modal: modal, ownerBundleID: app.bundle_id))
            if frontmostPID == app.pid, let focused,
               CFGetTypeID(focused) == AXUIElementGetTypeID(), CFEqual(focused, axWindow) {
                structure.active_layer = window.ref
            }
            if request.background_target == nil, frontmostPID == app.pid, let focused,
               CFGetTypeID(focused) == AXUIElementGetTypeID(), CFEqual(focused, axWindow) {
                focusedNativeWindowMatches.append(window)
            }
            let ownerWindowRoot = MenuRetainedToken(axWindow)
            actualAXWindowRoots.append(ownerWindowRoot)
            visit(axWindow, parent: nil, parentRole: nil, parentSubrole: nil,
                  window: window, depth: 0,
                  viewport: rect, group: nil, sheetRoot: nil,
                  ownerWindowRoot: ownerWindowRoot, parentElement: nil, siblingIndex: index)
        }
        if axWindows.isEmpty { mark("target has no readable AX windows") }

        let postAXWindows = boundedRootWindows(application) ?? []
        let postNativeWindows = targetWindows(pid: app.pid)
        rootIdentityVerified = sameRootFacts(rootFactsBefore, rootFacts(postAXWindows))
        let shouldVerifyFocusedWindow = request.table_scope != nil
            || (request.background_target == nil && frontmostPID == app.pid)
        let postFocusedWindow = shouldVerifyFocusedWindow
            ? attribute(application, kAXFocusedWindowAttribute) : nil
        let focusedRootMatchCount: Int
        if let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() {
            focusedRootMatchCount = axWindows.filter { CFEqual($0, focused) }.count
        } else {
            focusedRootMatchCount = 0
        }
        let focusedNativeWindowRemained: Bool
        if let focusedWindow = focusedNativeWindowMatches.first {
            focusedNativeWindowRemained = postNativeWindows.filter {
                $0.id == focusedWindow.id && $0.pid == app.pid && $0.frame == focusedWindow.frame
            }.count == 1
        } else {
            focusedNativeWindowRemained = false
        }
        if request.background_target == nil, frontmostPID == app.pid,
           focusedRootMatchCount == 1, focusedNativeWindowMatches.count == 1,
           let focused, let postFocusedWindow,
           CFGetTypeID(focused) == AXUIElementGetTypeID(),
           CFGetTypeID(postFocusedWindow) == AXUIElementGetTypeID(),
           CFEqual(focused, postFocusedWindow), rootIdentityVerified, focusedNativeWindowRemained,
           let focusedWindow = focusedNativeWindowMatches.first {
            structure.global_focus = GlobalFocusObservation(
                app: .known(app), window_id: .known(focusedWindow.ref))
        }
        let tableScopeBoundaryStable: Bool
        var tableScopeFocusStable: Bool?
        var tableScopeProcessStable: Bool?
        var tableScopeWindowInventoryStable: Bool?
        if let pending = pendingTableScopeSearch {
            let focusStable: Bool
            if let before = focused, let after = postFocusedWindow,
               CFGetTypeID(before) == AXUIElementGetTypeID(),
               CFGetTypeID(after) == AXUIElementGetTypeID() {
                focusStable = CFEqual(before, after) && CFEqual(before, pending.window)
            } else {
                focusStable = false
            }
            let windowStillPresent = postAXWindows.filter { CFEqual($0, pending.window) }.count == 1
            let windowInventoryStable = nativeWindows == postNativeWindows
            let earlierBoundaryStable = frontmostPID == app.pid && focusStable && windowStillPresent
                && rootIdentityVerified && windowInventoryStable
            let processStable: Bool? = earlierBoundaryStable
                ? ProcessStamp.read(pid: app.pid) == pending.processStamp : nil
            tableScopeFocusStable = focusStable
            tableScopeProcessStable = processStable
            tableScopeWindowInventoryStable = windowInventoryStable
            tableScopeBoundaryStable = earlierBoundaryStable && processStable == true
        } else {
            tableScopeBoundaryStable = false
        }

        let menuDrawingFound = !nativeMenuDrawingWindows(pid: app.pid).isEmpty
        var supportedAuxiliaryDialog = false
        var provenAuxiliaryPrivacyAuditInput: RegisteredAuxiliaryPrivacyAuditInput?
        if registeredAuxiliaryProofScope {
            let postFocused = attribute(application, kAXFocusedWindowAttribute,
                                        required: axWindows.count > 1 || postAXWindows.count > 1
                                            || auxiliaryDialogVisitCount > 0)
            let auxiliaryRootsAfter = registeredWindowRootObservations(postAXWindows, nativeWindows: postNativeWindows)
            let candidateSeen = auxiliaryDialogVisitCount > 0
                || auxiliaryRootsBefore.contains(where: { $0.facts.role == kAXWindowRole && $0.facts.subrole == "AXDialog" })
                || auxiliaryRootsAfter.contains(where: { $0.facts.role == kAXWindowRole && $0.facts.subrole == "AXDialog" })
            if candidateSeen {
                let rootsStable = sameRegisteredAXWindowRoots(auxiliaryRootsBefore, auxiliaryRootsAfter)
                let focusedWindowIsStable: Bool
                if let focused, let postFocused,
                   CFGetTypeID(focused) == AXUIElementGetTypeID(),
                   CFGetTypeID(postFocused) == AXUIElementGetTypeID() {
                    focusedWindowIsStable = CFEqual(focused, postFocused)
                } else { focusedWindowIsStable = false }
                let proof = RegisteredAuxiliaryAXDialogProof(
                    bundleID: app.bundle_id, targetPID: app.pid, frontmost: frontmost,
                    processStable: processBefore != nil && processBefore == ProcessStamp.read(pid: app.pid),
                    focusStable: focusedWindowIsStable,
                    focusedParentMatchesBefore: focusedRegisteredStandardRoot(focused, roots: auxiliaryRootsBefore),
                    focusedParentMatchesAfter: focusedRegisteredStandardRoot(postFocused, roots: auxiliaryRootsAfter),
                    rootsStable: rootsStable,
                    cgInventoryStable: nativeWindows.count < 32 && postNativeWindows.count < 32
                        && nativeWindows == postNativeWindows,
                    auxiliaryDialogVisitedOnce: auxiliaryDialogVisitCount == 1,
                    beforeRoots: auxiliaryRootsBefore.map(\.facts), afterRoots: auxiliaryRootsAfter.map(\.facts))
                let metadataReadiness = registeredAuxiliaryAXDialogMetadataReadiness(
                    reasons: reasons, hasValidTableScope: request.table_scope?.valid == true,
                    hasPendingTableScopeSearch: pendingTableScopeSearch != nil,
                    tableScopeBoundaryStable: tableScopeBoundaryStable)
                supportedAuxiliaryDialog = metadataReadiness && !unsupportedModalFound
                    && modalSheetCount == 0 && !transientMenuFound && !menuDrawingFound
                    && canProjectRegisteredAuxiliaryAXDialog(proof)
                let standardRoots = auxiliaryRootsBefore.filter({
                    $0.facts.role == kAXWindowRole && $0.facts.subrole == kAXStandardWindowSubrole
                })
                let dialogRoots = auxiliaryRootsBefore.filter({
                    $0.facts.role == kAXWindowRole && $0.facts.subrole == "AXDialog"
                })
                if supportedAuxiliaryDialog,
                   standardRoots.count == 1, dialogRoots.count == 1,
                   let processBefore {
                    let standardRoot = standardRoots[0]
                    let dialogRoot = dialogRoots[0]
                    provenAuxiliaryPrivacyAuditInput = RegisteredAuxiliaryPrivacyAuditInput(
                        bundleID: app.bundle_id, processID: app.pid,
                        standardRoot: RegisteredAuxiliaryPrivacyAuditRoot(
                            token: standardRoot.element, facts: standardRoot.facts),
                        dialogRoot: RegisteredAuxiliaryPrivacyAuditRoot(
                            token: dialogRoot.element, facts: dialogRoot.facts),
                        processStamp: processBefore, cgInventory: nativeWindows)
                }
                if supportedAuxiliaryDialog && provenAuxiliaryPrivacyAuditInput == nil {
                    supportedAuxiliaryDialog = false
                }
                if !supportedAuxiliaryDialog {
                    modalFound = true
                    unsupportedModalFound = true
                    mark("registered auxiliary AXDialog proof is incomplete or changed")
                }
            }
        }
        for sheet in modalSheetWindows where !structure.windows.contains(where: { $0.window_id == sheet.window.ref }) {
            structure.windows.append(sheet.window.structureInfo(title: sheet.title, modal: true,
                ownerBundleID: app.bundle_id, kind: "sheet"))
        }
        structure.objects = objects
        structure.observer_coverage = ObserverCoverage.project(objects: objects,
            rootAvailable: false, failures: [])
        structure.table_viewports = observedTables.compactMap { projectTableViewport($0) }
        // The dedicated LIST-04 editor audit uses the complete scoped census
        // independently of whole-tree completeness. This preliminary result
        // is still accepted only after the same process/focus/window boundary.
        structure.table_scope_search = finalizeTableScopeSearch(pendingTableScopeSearch,
            structure: structure, boundaryStable: tableScopeBoundaryStable)
        let menuProven: Bool
        if request.background_target == nil, let menuRegistry, let process = ProcessStamp.read(pid: app.pid) {
            menuProven = menuRegistry.project(reader: self, structure: &structure, process: process)
        } else { menuProven = false }
        auxiliaryPrivacyMenuProven = menuProven
        let rowPopupResult: RowPopupProjectionResult
        if request.background_target == nil, let scope = request.row_popup_scope,
           let rowPopupRegistry, let process = ProcessStamp.read(pid: app.pid) {
            rowPopupResult = rowPopupRegistry.project(scope: scope, reader: self,
                structure: structure, process: process)
            if let projection = rowPopupResult.projection,
               (try? projection.validate()) != nil {
                structure.row_popup_edit = projection
            } else {
                structure.row_popup_edit = nil
            }
        } else {
            rowPopupResult = RowPopupProjectionResult(projection: nil, menuProven: false)
        }
        let rowPopupMenuProven = rowPopupResult.menuProven
        if supportedAuxiliaryDialog && menuProven {
            supportedAuxiliaryDialog = false
            provenAuxiliaryPrivacyAuditInput = nil
            unsupportedModalFound = true
            modalFound = true
            mark("registered auxiliary AXDialog cannot overlap a menu context")
        }
        let supportedFixtureSheet = reasons.isEmpty && app.bundle_id == mvpFixtureBundleID
            && frontmost && axWindowRootCount == 1 && modalSheetCount == 1
            && modalSheetWindows.count == 1 && !unsupportedModalFound
            && !transientMenuFound && !menuDrawingFound && !menuProven
            && structure.windows.filter({ $0.window_id == modalSheetWindows[0].window.ref }).count == 1
        if supportedFixtureSheet {
            structure.active_layer = modalSheetWindows[0].window.ref
        } else if supportedAuxiliaryDialog {
            // Keep the proved focused standard root active. The auxiliary
            // AXDialog is separate window metadata and never becomes a layer.
        } else if modalFound {
            structure.active_layer = nil; mark("modal or transient active layer is unresolved")
        }
        if (transientMenuFound || menuDrawingFound) && !menuProven && !rowPopupMenuProven {
            structure.active_layer = nil; mark("modal or transient active layer is unresolved")
        }
        structure.complete = reasons.isEmpty
        if !structure.complete { structure.menu_anchors = []; structure.menu_context = nil }
        structure.incomplete_reason = reasons.isEmpty ? nil : reasons.joined(separator: "; ")
        let scopeWindowRemainedActive = pendingTableScopeSearch.map {
            structure.active_layer == $0.windowID
        } ?? false
        let scopeContextStable: Bool
        if rowPopupMenuProven {
            // Keep only the exact same-window LIST-04 census available for the
            // dedicated menu proof. This does not certify pixels, global
            // privacy coverage, or generic menu authority.
            scopeContextStable = tableScopeBoundaryStable && scopeWindowRemainedActive
                && !modalFound && !unsupportedModalFound
                && pendingTableScopeSearch?.windowID == structure.active_layer
        } else {
            scopeContextStable = scopedTableMetadataBoundaryStable(
                tableScopeBoundaryStable: tableScopeBoundaryStable,
                scopeWindowRemainedActive: scopeWindowRemainedActive,
                modalFound: modalFound, supportedAuxiliaryDialog: supportedAuxiliaryDialog,
                unsupportedModalFound: unsupportedModalFound,
                transientMenuFound: transientMenuFound, menuDrawingFound: menuDrawingFound)
        }
        auxiliaryPrivacyAuditInput = supportedAuxiliaryDialog && scopeContextStable
            ? provenAuxiliaryPrivacyAuditInput : nil
        structure.table_scope_search = finalizeTableScopeSearch(pendingTableScopeSearch,
            structure: structure, boundaryStable: scopeContextStable)
        var visiblePrivacy: VisiblePrivacyCoverage?
        var visibleCoverageRejected = false
        if !structure.complete, !rowPopupMenuProven, let pending = pendingTableScopeSearch {
            switch captureVisiblePrivacyCoverage(structure: structure, pending: pending,
                application: application, preReadWindows: axWindows, postReadWindows: postAXWindows,
                scopeBoundaryStable: scopeContextStable, menuDrawingFound: menuDrawingFound,
                menuProven: menuProven) {
            case .success(let coverage):
                visiblePrivacy = coverage
            case .failure(let failure):
                visibleCoverageRejected = true
                mark("visible privacy coverage unavailable: \(failure.reason)")
                structure.complete = false
                structure.incomplete_reason = reasons.joined(separator: "; ")
            }
        }
        let privacyRejection: ReadPrivacyRejection?
        if !frontmost {
            privacyRejection = .notFrontmost
        } else if tableScopeProcessStable == false {
            privacyRejection = .processUnavailable
        } else if !rootIdentityVerified {
            privacyRejection = .rootContinuityChanged
        } else if tableScopeFocusStable == false {
            privacyRejection = .focusedWindowChanged
        } else if unresolvedModalOrMenuForPrivacyRead(
                    tableScoped: request.table_scope != nil,
                    modalFound: modalFound,
                    supportedFixtureSheet: supportedFixtureSheet,
                    supportedAuxiliaryDialog: supportedAuxiliaryDialog,
                    unsupportedModalFound: unsupportedModalFound,
                    transientMenuFound: transientMenuFound,
                    menuDrawingFound: menuDrawingFound,
                    menuProven: menuProven) {
            privacyRejection = .modalOrMenuUnresolved
        } else if request.table_scope != nil
                    && (!tableScopeBoundaryStable || !scopeWindowRemainedActive
                        || tableScopeWindowInventoryStable == false) {
            privacyRejection = .scopeBoundaryChanged
        } else if visibleCoverageRejected {
            privacyRejection = .visibleCoverageRejected
        } else if !structure.complete && visiblePrivacy == nil {
            privacyRejection = .readUnavailable
        } else {
            privacyRejection = nil
        }
        if let scope = request.row_revisit_scope {
            structure.row_revisit = rowRevisitProjection(scope: scope, structure: structure)
        }
        return StructureRead(structure: structure, started: started, finished: uptimeNs(),
                             secureFrames: secureFrames, visiblePrivacy: visiblePrivacy,
                             privacyRejection: privacyRejection)
    }
}
