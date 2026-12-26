import Foundation
import ApplicationServices

struct NativeSurface: Codable, Sendable, Equatable { let id: String; let epoch: UInt64 }
struct NativePermit: Codable, Sendable, Equatable { let id: String; let generation: UInt64 }

func nativeID(_ value: String) -> Bool {
    !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && value.utf8.count <= 256 &&
        !value.unicodeScalars.contains { $0.properties.generalCategory == .control }
}

func nativeBindingContextDigest(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    return bytes.count == 68 && Array(bytes.prefix(4)) == Array("bc1:".utf8) &&
        bytes.dropFirst(4).allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
}

func nativeTargetContextHash(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    return bytes.count == 68 && Array(bytes.prefix(4)) == Array("tc1:".utf8) &&
        bytes.dropFirst(4).allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
}

private func nativeRowRevisitDestinationLabel(_ scope: NativeRowRevisitNavigationScope) -> String {
    scope.transition == .homeToAway ? scope.awayLabel : scope.homeLabel
}

private func nativeRowRevisitDestinationSemantic(_ scope: NativeRowRevisitNavigationScope) -> String? {
    switch (scope.profile_id, scope.transition) {
    case ("list01-saved-views-en-v1", .homeToAway): "page-overview"
    case ("list01-saved-views-en-v1", .awayToHome): "page-settings"
    case ("list01-saved-views-zh-v1", .homeToAway): "page-overview-zh"
    case ("list01-saved-views-zh-v1", .awayToHome): "page-settings-zh"
    default: nil
    }
}

enum NativeObjectIdentityContinuity: String, Codable, Sendable, Equatable {
    case notificationCovered = "notification_covered"
    case readScoped = "read_scoped"
}

enum NativeBindingProofScope: Equatable, Sendable, Codable {
    case wholeStructure
    case tableViewport(table: String, scrollContainer: String, viewportFrame: HitRect,
                       visibleRowsComplete: Bool, columnsComplete: Bool)
    case tableViewportScroll(table: String, scrollContainer: String, viewportFrame: HitRect,
                             visibleRowsComplete: Bool, columnsComplete: Bool,
                             target: NativeDeviceContextRowTargetSpec)
    case rowPopupEdit(NativeRowPopupEditScope)
    case modalV1(NativeModalAllowedScope)
    case modalParentActivationV1(NativeModalParentActivationBindingScope)
    case rowRevisitNavigationV1(NativeRowRevisitNavigationScope)
    case windowRoot(tableScope: NativeDeviceContextRowTableScope)
    case backgroundAX(targetContextHash: String)

    private enum CodingKeys: String, CodingKey {
        case kind, table_instance_ref, scroll_container_instance_ref, viewport_frame
        case visible_rows_complete, columns_complete, target, table_scope, target_context_hash
        case application, profile_id, value_column, editor_semantic, editor_label
        case allowed_choices, desired_choice, no_unrelated_rows, no_unrelated_controls
        case allowed_scope, parent_window_id, scope
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "whole_structure":
            self = .wholeStructure
        case "table_viewport":
            self = .tableViewport(
                table: try values.decode(String.self, forKey: .table_instance_ref),
                scrollContainer: try values.decode(String.self, forKey: .scroll_container_instance_ref),
                viewportFrame: try values.decode(HitRect.self, forKey: .viewport_frame),
                visibleRowsComplete: try values.decode(Bool.self, forKey: .visible_rows_complete),
                columnsComplete: try values.decode(Bool.self, forKey: .columns_complete))
        case "table_viewport_scroll":
            self = .tableViewportScroll(
                table: try values.decode(String.self, forKey: .table_instance_ref),
                scrollContainer: try values.decode(String.self, forKey: .scroll_container_instance_ref),
                viewportFrame: try values.decode(HitRect.self, forKey: .viewport_frame),
                visibleRowsComplete: try values.decode(Bool.self, forKey: .visible_rows_complete),
                columnsComplete: try values.decode(Bool.self, forKey: .columns_complete),
                target: try values.decode(NativeDeviceContextRowTargetSpec.self, forKey: .target))
        case "window_root":
            self = .windowRoot(tableScope: try values.decode(NativeDeviceContextRowTableScope.self,
                forKey: .table_scope))
        case "background_ax":
            self = .backgroundAX(targetContextHash: try values.decode(String.self, forKey: .target_context_hash))
        case "row_popup_edit":
            self = .rowPopupEdit(NativeRowPopupEditScope(
                application: try values.decode(String.self, forKey: .application),
                profile_id: try values.decode(String.self, forKey: .profile_id),
                target: try values.decode(NativeDeviceContextRowTargetSpec.self, forKey: .target),
                value_column: try values.decode(String.self, forKey: .value_column),
                editor_semantic: try values.decode(String.self, forKey: .editor_semantic),
                editor_label: try values.decode(String.self, forKey: .editor_label),
                allowed_choices: try values.decode([String].self, forKey: .allowed_choices),
                desired_choice: try values.decode(String.self, forKey: .desired_choice),
                no_unrelated_rows: try values.decode(Bool.self, forKey: .no_unrelated_rows),
                no_unrelated_controls: try values.decode(Bool.self, forKey: .no_unrelated_controls)))
        case "modal_v1":
            guard Set(values.allKeys) == Set([.kind, .allowed_scope]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values,
                    debugDescription: "MODAL binding scope must contain only its frozen allowed scope")
            }
            self = .modalV1(try values.decode(NativeModalAllowedScope.self, forKey: .allowed_scope))
        case "modal_parent_activation_v1":
            guard Set(values.allKeys) == Set([.kind, .allowed_scope, .parent_window_id]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values,
                    debugDescription: "modal parent activation scope must contain its fixed parent and modal scope")
            }
            self = .modalParentActivationV1(NativeModalParentActivationBindingScope(
                allowed_scope: try values.decode(NativeModalAllowedScope.self, forKey: .allowed_scope),
                parent_window_id: try values.decode(String.self, forKey: .parent_window_id)))
        case "row_revisit_navigation_v1":
            guard Set(values.allKeys) == Set([.kind, .scope]) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: values,
                    debugDescription: "row revisit navigation scope must contain only its registered profile, target and transition")
            }
            self = .rowRevisitNavigationV1(
                try values.decode(NativeRowRevisitNavigationScope.self, forKey: .scope))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: values,
                debugDescription: "unknown binding proof scope")
        }
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .wholeStructure:
            try values.encode("whole_structure", forKey: .kind)
        case .tableViewport(let table, let scrollContainer, let viewportFrame,
                            let visibleRowsComplete, let columnsComplete):
            try values.encode("table_viewport", forKey: .kind)
            try values.encode(table, forKey: .table_instance_ref)
            try values.encode(scrollContainer, forKey: .scroll_container_instance_ref)
            try values.encode(viewportFrame, forKey: .viewport_frame)
            try values.encode(visibleRowsComplete, forKey: .visible_rows_complete)
            try values.encode(columnsComplete, forKey: .columns_complete)
        case .tableViewportScroll(let table, let scrollContainer, let viewportFrame,
                                  let visibleRowsComplete, let columnsComplete, let target):
            try values.encode("table_viewport_scroll", forKey: .kind)
            try values.encode(table, forKey: .table_instance_ref)
            try values.encode(scrollContainer, forKey: .scroll_container_instance_ref)
            try values.encode(viewportFrame, forKey: .viewport_frame)
            try values.encode(visibleRowsComplete, forKey: .visible_rows_complete)
            try values.encode(columnsComplete, forKey: .columns_complete)
            try values.encode(target, forKey: .target)
        case .windowRoot(let tableScope):
            try values.encode("window_root", forKey: .kind)
            try values.encode(tableScope, forKey: .table_scope)
        case .backgroundAX(let targetContextHash):
            try values.encode("background_ax", forKey: .kind)
            try values.encode(targetContextHash, forKey: .target_context_hash)
        case .rowPopupEdit(let scope):
            try values.encode("row_popup_edit", forKey: .kind)
            try values.encode(scope.application, forKey: .application)
            try values.encode(scope.profile_id, forKey: .profile_id)
            try values.encode(scope.target, forKey: .target)
            try values.encode(scope.value_column, forKey: .value_column)
            try values.encode(scope.editor_semantic, forKey: .editor_semantic)
            try values.encode(scope.editor_label, forKey: .editor_label)
            try values.encode(scope.allowed_choices, forKey: .allowed_choices)
            try values.encode(scope.desired_choice, forKey: .desired_choice)
            try values.encode(scope.no_unrelated_rows, forKey: .no_unrelated_rows)
            try values.encode(scope.no_unrelated_controls, forKey: .no_unrelated_controls)
        case .modalV1(let allowedScope):
            try values.encode("modal_v1", forKey: .kind)
            try values.encode(allowedScope, forKey: .allowed_scope)
        case .modalParentActivationV1(let scope):
            try values.encode("modal_parent_activation_v1", forKey: .kind)
            try values.encode(scope.allowed_scope, forKey: .allowed_scope)
            try values.encode(scope.parent_window_id, forKey: .parent_window_id)
        case .rowRevisitNavigationV1(let scope):
            try values.encode("row_revisit_navigation_v1", forKey: .kind)
            try values.encode(scope, forKey: .scope)
        }
    }

    var valid: Bool {
        switch self {
        case .wholeStructure:
            return true
        case .tableViewport(let table, let scrollContainer, let viewportFrame,
                            let visibleRowsComplete, let columnsComplete):
            return nativeID(table) && nativeID(scrollContainer) && table != scrollContainer && viewportFrame.valid &&
                visibleRowsComplete && columnsComplete
        case .tableViewportScroll(let table, let scrollContainer, let viewportFrame,
                                  let visibleRowsComplete, let columnsComplete, let target):
            return nativeID(table) && nativeID(scrollContainer) && table != scrollContainer
                && viewportFrame.valid && visibleRowsComplete && columnsComplete && target.valid
        case .windowRoot(let tableScope):
            return tableScope.valid
        case .backgroundAX(let targetContextHash):
            return nativeTargetContextHash(targetContextHash)
        case .rowPopupEdit(let scope):
            return scope.valid
        case .modalV1(let scope):
            return scope.valid
        case .modalParentActivationV1(let scope):
            return scope.valid
        case .rowRevisitNavigationV1(let scope):
            return scope.valid
        }
    }

    /// Generic Native actions still require a whole-structure proof. Row
    /// selection uses the separate value-only TableViewportV1 comparator.
    var supportedForAtomicInput: Bool {
        if case .wholeStructure = self { return true }
        return false
    }

    var modalAllowedScope: NativeModalAllowedScope? {
        guard case .modalV1(let scope) = self else { return nil }
        return scope
    }

    func supportsRowViewportScroll(witness: NativeDeviceContextWitness) -> Bool {
        guard case let .tableViewportScroll(table, scrollContainer, viewportFrame,
                visibleRowsComplete, columnsComplete, target) = self,
              let context = witness.tableViewportScroll else { return false }
        return nativeID(table) && nativeID(scrollContainer) && table != scrollContainer
            && viewportFrame == context.viewport_frame
            && visibleRowsComplete && columnsComplete && context.valid
            && target.table_scope == context.table_scope
            && target.conditions.count == context.selector_columns.count
            && zip(target.conditions, context.selector_columns).allSatisfy { pair in
                pair.0.column_name == pair.1.header
                    && pair.0.value == pair.1.expected_value
            }
    }

    func supportsRowPopupEdit(witness: NativeDeviceContextWitness) -> Bool {
        guard case .rowPopupEdit(let scope) = self,
              let context = witness.rowPopupEdit else { return false }
        return scope.valid && context.valid(for: scope)
    }

    func supportsModal(witness: NativeDeviceContextWitness) -> Bool {
        guard case .modalV1(let allowedScope) = self,
              let context = witness.modalSheet else { return false }
        return allowedScope.valid && context.valid(for: allowedScope)
    }

    /// This parent-only activation proof is purpose-specific and remains
    /// separate from the ordinary WindowRoot activation contract.
    func supportsModalParentActivation(witness: NativeDeviceContextWitness) -> Bool {
        guard case .modalParentActivationV1(let scope) = self,
              let context = witness.modalParentActivation else { return false }
        return context.valid(for: scope)
    }

    func supportsRowRevisitNavigation(witness: NativeDeviceContextWitness) -> Bool {
        guard case .rowRevisitNavigationV1(let scope) = self,
              let context = witness.rowRevisitNavigation else { return false }
        return context.valid(for: scope)
    }

    func supportsRowSelection(witness: NativeDeviceContextWitness) -> Bool {
        guard case let .tableViewport(table, scrollContainer, viewportFrame, visibleRowsComplete, columnsComplete) = self,
              let context = witness.tableViewport else { return false }
        return nativeID(table) && nativeID(scrollContainer) && table != scrollContainer
            && viewportFrame == context.viewport_frame
            && visibleRowsComplete && columnsComplete && context.valid
    }

    /// Window activation is a separate purpose-bound lane. The frozen row
    /// scope is validated here, while its Device witness intentionally carries
    /// only value-only root and Source provenance facts.
    func supportsWindowActivation(witness: NativeDeviceContextWitness) -> Bool {
        switch (self, witness) {
        case (.wholeStructure, .wholeStructureV1):
            return witness.valid
        case (.windowRoot(let tableScope), .windowRootV1(let context)):
            return tableScope.valid && context.valid
        default:
            return false
        }
    }

    func supportsBackgroundAXPress(witness: NativeDeviceContextWitness) -> Bool {
        guard case let .backgroundAX(targetContextHash) = self,
              case let .backgroundAxV1(context) = witness else { return false }
        return nativeTargetContextHash(targetContextHash)
            && targetContextHash == context.target_context_hash
            && context.valid
    }
}

private func backgroundTargetContextHash(_ scope: NativeBindingProofScope) -> String? {
    guard case .backgroundAX(let hash) = scope else { return nil }
    return hash
}

/// Keeps TargetObject and the background purpose together at the native wire
/// boundary. Missing optional mode fields remain compatible with older
/// foreground packets, but no packet can claim TargetObject outside this lane.
func nativeRequestExecutionModeIsValid(
    executionDomain: String?,
    purpose: String?,
    action: String,
    coordinateSpace: String?,
    contextWitness: NativeDeviceContextWitness,
    originalScope: NativeBindingProofScope,
    currentScope: NativeBindingProofScope,
    modalScope: NativeModalBindingScope? = nil
) -> Bool {
    let rowRevisitNavigationClaim = purpose == "row_revisit_navigation"
        || contextWitness.rowRevisitNavigation != nil
        || {
            if case .rowRevisitNavigationV1 = originalScope { return true }
            if case .rowRevisitNavigationV1 = currentScope { return true }
            return false
        }()
    if rowRevisitNavigationClaim {
        guard executionDomain == nil, coordinateSpace == nil,
              purpose == "row_revisit_navigation", action == "ax_press", modalScope == nil,
              let context = contextWitness.rowRevisitNavigation,
              case .rowRevisitNavigationV1(let original) = originalScope,
              case .rowRevisitNavigationV1(let current) = currentScope,
              original == current, context.valid(for: current) else { return false }
        return true
    }
    let modalParentActivationClaim = contextWitness.modalParentActivation != nil
        || {
            if case .modalParentActivationV1 = originalScope { return true }
            if case .modalParentActivationV1 = currentScope { return true }
            return false
        }()
    if modalParentActivationClaim {
        guard executionDomain == nil, coordinateSpace == nil,
              purpose == "window_activation", action == "activate_window", modalScope == nil,
              let context = contextWitness.modalParentActivation,
              case .modalParentActivationV1(let original) = originalScope,
              case .modalParentActivationV1(let current) = currentScope,
              original == current, context.valid(for: current) else { return false }
        return true
    }
    let modalClaim = purpose.map({ ["modal_button", "modal_category_open", "modal_category_choice"].contains($0) }) ?? false
        || action == "modal_category_open" || action == "modal_category_choice"
        || contextWitness.modalSheet != nil
        || {
            if case .modalV1 = originalScope { return true }
            if case .modalV1 = currentScope { return true }
            return false
        }()
    if modalClaim {
        guard executionDomain == nil, coordinateSpace == nil,
              let context = contextWitness.modalSheet,
              context.validShape,
              originalScope.supportsModal(witness: contextWitness),
              currentScope.supportsModal(witness: contextWitness),
              case .modalV1(let originalAllowed) = originalScope,
              case .modalV1(let currentAllowed) = currentScope,
              originalAllowed == currentAllowed,
              let modalScope, modalScope.matchesStage(context, allowed: currentAllowed) else { return false }
        switch (purpose, action, context.stage) {
        case ("modal_button", "ax_press", .button): return true
        case ("modal_category_open", "ax_show_menu", .categoryOpener): return true
        case ("modal_category_choice", "ax_menu_press", .categoryChoice): return true
        default: return false
        }
    }
    let rowPopupClaim = purpose == "row_popup_edit_open" || purpose == "row_popup_edit_choice"
        || action == "row_popup_edit_open" || action == "row_popup_edit_choice"
        || contextWitness.rowPopupEdit != nil
        || {
            if case .rowPopupEdit = originalScope { return true }
            if case .rowPopupEdit = currentScope { return true }
            return false
        }()
    if rowPopupClaim {
        guard executionDomain == nil, coordinateSpace == nil,
              let context = contextWitness.rowPopupEdit,
              context.valid,
              originalScope.supportsRowPopupEdit(witness: contextWitness),
              currentScope.supportsRowPopupEdit(witness: contextWitness) else { return false }
        switch (purpose, action, context.stage) {
        case ("row_popup_edit_open", "ax_show_menu", .opener): return true
        case ("row_popup_edit_choice", "ax_menu_press", .choice): return true
        default: return false
        }
    }
    let rowViewportScrollClaim = purpose == "row_viewport_scroll"
        || purpose == "row_viewport_scroll_prepare"
        || action == "row_viewport_scroll_prepare"
        || contextWitness.tableViewportScroll != nil
        || {
            if case .tableViewportScroll = originalScope { return true }
            if case .tableViewportScroll = currentScope { return true }
            return false
        }()
    if rowViewportScrollClaim {
        let preparation = purpose == "row_viewport_scroll_prepare"
            || action == "row_viewport_scroll_prepare"
        guard executionDomain == nil, coordinateSpace == nil,
              contextWitness.supportsNativeInput(action: action),
              originalScope.supportsRowViewportScroll(witness: contextWitness),
              currentScope.supportsRowViewportScroll(witness: contextWitness) else { return false }
        return preparation
            ? purpose == "row_viewport_scroll_prepare" && action == "row_viewport_scroll_prepare"
            : purpose == "row_viewport_scroll" && action == "scroll"
    }
    let witnessHash = contextWitness.backgroundAXV1?.target_context_hash
    let originalHash = backgroundTargetContextHash(originalScope)
    let currentHash = backgroundTargetContextHash(currentScope)
    let backgroundClaim = executionDomain == "background_ax" || purpose == "background_ax_action"
        || coordinateSpace == "target_object" || witnessHash != nil
        || originalHash != nil || currentHash != nil
    if backgroundClaim {
        guard executionDomain == "background_ax", purpose == "background_ax_action",
              action == "ax_press", coordinateSpace == "target_object",
              let witnessHash, let originalHash, let currentHash,
              case .backgroundAxV1(let context) = contextWitness else { return false }
        return nativeTargetContextHash(witnessHash)
            && witnessHash == originalHash && witnessHash == currentHash
            && witnessHash == context.source.target_context_hash
    }
    guard executionDomain.map({ ["foreground_native", "simulated"].contains($0) }) ?? true,
          purpose.map({ ["target_input", "window_activation", "menu_selection", "focused_control", "row_selection"].contains($0) }) ?? true,
          coordinateSpace == nil || coordinateSpace == "display_points" else { return false }
    return true
}

struct NativeBindingContinuityProof: Codable, Sendable, Equatable {
    let kind: NativeObjectIdentityContinuity
    let source_sequence: UInt64
    let context_digest: String
    let scope: NativeBindingProofScope

    static let keys: Set<String> = ["kind", "source_sequence", "context_digest", "scope"]
    var valid: Bool {
        // The digest is an opaque Source commitment. The native worker pins it
        // across proofs; AtomicHitTest independently rereads the live AX path
        // but does not recompute this source digest.
        source_sequence > 0 && nativeBindingContextDigest(context_digest) &&
            scope.valid
    }
    func sameBindingContext(_ other: Self) -> Bool {
        kind == other.kind && context_digest == other.context_digest && scope == other.scope
    }
}

struct NativeSourceProof: Codable, Sendable, Equatable {
    let binding: String, instance: String, snapshot_id: String
    let environment_revision: UInt64, layer_revision: UInt64
    let fingerprint: NativeBindingFingerprint
    let display_frame: HitRect
    let continuity: NativeBindingContinuityProof
    let menu_scope: NativeMenuBindingScope?
    let focus_scope: NativeFocusedControlScope?
    let row_popup_scope: NativeRowPopupBindingScope?
    let modal_scope: NativeModalBindingScope?
    static let keys: Set<String> = ["binding", "instance", "snapshot_id", "environment_revision", "layer_revision", "fingerprint", "display_frame", "continuity"]
    var valid: Bool {
        let rowPopupValid: Bool
        let fingerprintValid: Bool
        let modalValid: Bool
        let menuFingerprintValid: Bool
        if case .modalV1(let scope) = continuity.scope {
            modalValid = menu_scope == nil && focus_scope == nil && row_popup_scope == nil
                && modal_scope?.allows(self, allowed: scope) == true
            rowPopupValid = row_popup_scope == nil
            fingerprintValid = fingerprint.valid
            // MODAL category choice carries a typed, bounded menu census in
            // its own proof stage. Its desired AXMenuItem is therefore
            // validated by modal_scope above, not the generic menu_scope lane.
            menuFingerprintValid = modalValid
        } else if case .rowPopupEdit(let scope) = continuity.scope {
            modalValid = modal_scope == nil
            rowPopupValid = menu_scope == nil && focus_scope == nil
                && row_popup_scope?.allows(self, editScope: scope) == true
            menuFingerprintValid = row_popup_scope != nil
            switch row_popup_scope {
            case .some(.opener(_, _)): fingerprintValid = fingerprint.validForRowPopup
            case .some(.item(_, _)): fingerprintValid = fingerprint.valid
            case nil: fingerprintValid = false
            }
        } else if case .modalParentActivationV1 = continuity.scope {
            modalValid = modal_scope == nil && menu_scope == nil && focus_scope == nil
                && row_popup_scope == nil
            rowPopupValid = row_popup_scope == nil
            menuFingerprintValid = fingerprint.role != kAXMenuItemRole
                && !fingerprint.ancestor_roles.contains(where: { [kAXMenuRole, kAXMenuBarRole].contains($0) })
            fingerprintValid = fingerprint.valid
        } else if case .rowRevisitNavigationV1(let scope) = continuity.scope {
            modalValid = modal_scope == nil && menu_scope == nil && focus_scope == nil
                && row_popup_scope == nil
            rowPopupValid = row_popup_scope == nil
            menuFingerprintValid = fingerprint.role == kAXRadioButtonRole
                && !fingerprint.ancestor_roles.contains(where: { [kAXMenuRole, kAXMenuItemRole, kAXMenuBarRole].contains($0) })
            fingerprintValid = fingerprint.valid
                && fingerprint.label == bindingLabel(nativeRowRevisitDestinationLabel(scope))
        } else {
            modalValid = modal_scope == nil
            rowPopupValid = row_popup_scope == nil
            menuFingerprintValid = menu_scope.map { $0.allows(self) }
                ?? (fingerprint.role != kAXMenuItemRole
                    && !fingerprint.ancestor_roles.contains(where: { [kAXMenuRole, kAXMenuBarRole].contains($0) }))
            fingerprintValid = fingerprint.valid
        }
        return [binding, instance, snapshot_id].allSatisfy(nativeID) && environment_revision > 0 && layer_revision > 0 &&
            fingerprintValid && display_frame.valid && fingerprint.frame == display_frame.rounded && continuity.valid &&
            rowPopupValid && modalValid &&
            !(menu_scope != nil && focus_scope != nil) && (focus_scope?.allows(self) ?? true) &&
            menuFingerprintValid
    }
    func sameInstance(_ other: Self) -> Bool {
        binding == other.binding && instance == other.instance && layer_revision == other.layer_revision &&
            fingerprint == other.fingerprint && display_frame == other.display_frame &&
            continuity.sameBindingContext(other.continuity) &&
            (continuity.kind == .notificationCovered ||
                (continuity.source_sequence == other.continuity.source_sequence &&
                 snapshot_id == other.snapshot_id && environment_revision == other.environment_revision)) &&
            (menu_scope == nil && other.menu_scope == nil || menu_scope.map { scope in other.menu_scope.map(scope.sameIdentity) ?? false } == true) &&
            (focus_scope == nil && other.focus_scope == nil || focus_scope.map { scope in other.focus_scope.map(scope.sameIdentity) ?? false } == true) &&
            (row_popup_scope == nil && other.row_popup_scope == nil || row_popup_scope.map { scope in other.row_popup_scope.map(scope.sameIdentity) ?? false } == true) &&
            (modal_scope == nil && other.modal_scope == nil || modal_scope.map { scope in other.modal_scope.map(scope.sameIdentity) ?? false } == true)
    }
}

struct NativeMouseModifiers: Decodable, Sendable, Equatable {
    let shift: Bool, control: Bool, option: Bool, command: Bool
    var flags: CGEventFlags {
        var flags: CGEventFlags = []
        if shift { flags.insert(.maskShift) }
        if control { flags.insert(.maskControl) }
        if option { flags.insert(.maskAlternate) }
        if command { flags.insert(.maskCommand) }
        return flags
    }
}
struct NativeMouse: Decodable, Sendable, Equatable {
    let button: String
    let modifiers: NativeMouseModifiers
    var valid: Bool { ["left", "right", "middle"].contains(button) }
}

struct NativeScroll: Decodable, Sendable, Equatable {
    let dx: Int32, dy: Int32
    var valid: Bool { (-120...120).contains(dx) && (-120...120).contains(dy) && (dx != 0 || dy != 0) }
}

func nativeRowViewportScrollGeometryIsValid(dx: Int32, dy: Int32, x: Double, y: Double,
                                            viewport: HitRect, scrollArea: HitRect) -> Bool {
    guard dx == 0, (-120 ... -1).contains(dy),
          nativeRowViewportCenterPointIsValid(x: x, y: y,
              viewport: viewport, scrollArea: scrollArea) else { return false }
    return true
}

func nativeRowViewportCenterPointIsValid(x: Double, y: Double,
                                         viewport: HitRect, scrollArea: HitRect) -> Bool {
    guard viewport.valid, scrollArea.valid else { return false }
    let centerX = viewport.x + viewport.width / 2
    let centerY = viewport.y + viewport.height / 2
    let inputX = centerX.rounded()
    let inputY = centerY.rounded()
    return viewport.contains(x: centerX, y: centerY)
        && scrollArea.contains(x: centerX, y: centerY)
        && viewport.contains(x: inputX, y: inputY)
        && scrollArea.contains(x: inputX, y: inputY)
        && x == inputX && y == inputY
}

/// A parsed immutable packet is shared by admission, the serial AX worker and
/// submission. Keeping its two complete Source proofs on the heap prevents
/// value copies in nested validation from exhausting the default worker stack.
/// Sendable is compiler checked; this object contains no AX references.
final class NativeProbe: Decodable, Sendable, Equatable {
    let request_id: String, intent_id: String, task_id: String
    let attempt_id: String?
    let task_revision: UInt64, root_epoch: UInt64
    let permit: NativePermit
    let stop_seq: UInt64, guard_revision: UInt64
    let clock_domain: String, surface: NativeSurface
    let execution_domain: String?
    let purpose: String?
    let evidence_id: String, intent_evidence_id: String
    let source_sequence: UInt64, observed_ms: UInt64, valid_until_ms: UInt64, command_end_ms: UInt64
    let started_ms: UInt64, duration_ms: UInt64, latest_start_ms: UInt64
    let original_proof: NativeSourceProof, current_proof: NativeSourceProof
    let context_witness: NativeDeviceContextWitness
    let binding_digest: String, dependencies: [String: UInt64]
    let action: String, x: Double, y: Double
    let coordinate_space: String?
    let value: String?
    let mouse: NativeMouse?
    let scroll: NativeScroll?
    let key: NativeKey?
    let hasModalParentActivationProof: Bool
    let hasRowRevisitNavigationProof: Bool
    private enum CodingKeys: String, CodingKey {
        case request_id, intent_id, task_id, attempt_id, task_revision, root_epoch, permit
        case stop_seq, guard_revision, clock_domain, surface, execution_domain, purpose
        case evidence_id, intent_evidence_id, source_sequence, observed_ms, valid_until_ms
        case command_end_ms, started_ms, duration_ms, latest_start_ms
        case original_proof, current_proof, row_popup_proof, row_selection_proof, row_revisit_proof, modal_proof
        case modal_parent_activation_proof, context_witness, binding_digest
        case dependencies, action, x, y, coordinate_space, value, mouse, scroll, key
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        request_id = try values.decode(String.self, forKey: .request_id)
        intent_id = try values.decode(String.self, forKey: .intent_id)
        task_id = try values.decode(String.self, forKey: .task_id)
        attempt_id = try values.decodeIfPresent(String.self, forKey: .attempt_id)
        task_revision = try values.decode(UInt64.self, forKey: .task_revision)
        root_epoch = try values.decode(UInt64.self, forKey: .root_epoch)
        permit = try values.decode(NativePermit.self, forKey: .permit)
        stop_seq = try values.decode(UInt64.self, forKey: .stop_seq)
        guard_revision = try values.decode(UInt64.self, forKey: .guard_revision)
        clock_domain = try values.decode(String.self, forKey: .clock_domain)
        surface = try values.decode(NativeSurface.self, forKey: .surface)
        execution_domain = try values.decodeIfPresent(String.self, forKey: .execution_domain)
        purpose = try values.decodeIfPresent(String.self, forKey: .purpose)
        evidence_id = try values.decode(String.self, forKey: .evidence_id)
        intent_evidence_id = try values.decode(String.self, forKey: .intent_evidence_id)
        source_sequence = try values.decode(UInt64.self, forKey: .source_sequence)
        observed_ms = try values.decode(UInt64.self, forKey: .observed_ms)
        valid_until_ms = try values.decode(UInt64.self, forKey: .valid_until_ms)
        command_end_ms = try values.decode(UInt64.self, forKey: .command_end_ms)
        started_ms = try values.decode(UInt64.self, forKey: .started_ms)
        duration_ms = try values.decode(UInt64.self, forKey: .duration_ms)
        latest_start_ms = try values.decode(UInt64.self, forKey: .latest_start_ms)
        action = try values.decode(String.self, forKey: .action)
        context_witness = try values.decode(NativeDeviceContextWitness.self, forKey: .context_witness)
        let hasCompactPopupProof = values.contains(.row_popup_proof)
        let hasCompactRowSelectionProof = values.contains(.row_selection_proof)
        let hasCompactRowRevisitProof = values.contains(.row_revisit_proof)
        let hasCompactModalProof = values.contains(.modal_proof)
        let hasCompactModalParentActivationProof = values.contains(.modal_parent_activation_proof)
        let compactPopupProof = try values.decodeIfPresent(NativeSourceProof.self, forKey: .row_popup_proof)
        let compactRowSelectionProof = try values.decodeIfPresent(NativeSourceProof.self, forKey: .row_selection_proof)
        let compactRowRevisitProof = try values.decodeIfPresent(NativeSourceProof.self, forKey: .row_revisit_proof)
        let compactModalProof = try values.decodeIfPresent(NativeSourceProof.self, forKey: .modal_proof)
        let compactModalParentActivationProof = try values.decodeIfPresent(NativeSourceProof.self,
            forKey: .modal_parent_activation_proof)
        hasModalParentActivationProof = hasCompactModalParentActivationProof
        hasRowRevisitNavigationProof = hasCompactRowRevisitProof
        guard hasCompactPopupProof == (compactPopupProof != nil),
              hasCompactRowSelectionProof == (compactRowSelectionProof != nil),
              hasCompactRowRevisitProof == (compactRowRevisitProof != nil),
              hasCompactModalProof == (compactModalProof != nil),
              hasCompactModalParentActivationProof == (compactModalParentActivationProof != nil) else {
            throw DecodingError.dataCorruptedError(forKey: .modal_parent_activation_proof, in: values,
                debugDescription: "compact proof fields cannot be null")
        }
        if let compactRowRevisitProof {
            guard !hasCompactPopupProof, !hasCompactRowSelectionProof, !hasCompactModalProof,
                  !hasCompactModalParentActivationProof,
                  !values.contains(.original_proof), !values.contains(.current_proof),
                  purpose == "row_revisit_navigation", action == "ax_press",
                  !values.contains(.execution_domain), !values.contains(.coordinate_space),
                  !values.contains(.value), !values.contains(.mouse), !values.contains(.scroll), !values.contains(.key),
                  case .rowRevisitNavigationV1 = compactRowRevisitProof.continuity.scope,
                  case .rowRevisitNavigationV1 = context_witness else {
                throw DecodingError.dataCorruptedError(forKey: .row_revisit_proof, in: values,
                    debugDescription: "compact proof is restricted to its fixed LIST-01 navigation transition")
            }
            original_proof = compactRowRevisitProof
            current_proof = compactRowRevisitProof
        } else if let compactModalParentActivationProof {
            guard !hasCompactPopupProof, !hasCompactRowSelectionProof, !hasCompactModalProof,
                  !hasCompactRowRevisitProof,
                  !values.contains(.original_proof), !values.contains(.current_proof),
                  purpose == "window_activation", action == "activate_window",
                  !values.contains(.execution_domain), !values.contains(.coordinate_space),
                  !values.contains(.value), !values.contains(.mouse), !values.contains(.scroll), !values.contains(.key),
                  case .modalParentActivationV1 = compactModalParentActivationProof.continuity.scope,
                  case .modalParentActivationV1 = context_witness else {
                throw DecodingError.dataCorruptedError(forKey: .modal_parent_activation_proof, in: values,
                    debugDescription: "compact proof is restricted to configured modal parent activation")
            }
            original_proof = compactModalParentActivationProof
            current_proof = compactModalParentActivationProof
        } else if let compactModalProof {
            let modalActionMatchesPurpose = (purpose == "modal_button" && action == "ax_press")
                || (purpose == "modal_category_open" && action == "ax_show_menu")
                || (purpose == "modal_category_choice" && action == "ax_menu_press")
            guard !hasCompactPopupProof, !hasCompactRowSelectionProof, !hasCompactRowRevisitProof,
                  !hasCompactModalParentActivationProof,
                  !values.contains(.original_proof), !values.contains(.current_proof),
                  modalActionMatchesPurpose,
                  !values.contains(.execution_domain), !values.contains(.coordinate_space),
                  !values.contains(.value), !values.contains(.mouse), !values.contains(.scroll), !values.contains(.key),
                  case .modalV1 = compactModalProof.continuity.scope,
                  case .modalSheetV1 = context_witness else {
                throw DecodingError.dataCorruptedError(forKey: .modal_proof, in: values,
                    debugDescription: "compact proof is restricted to one scoped MODAL action")
            }
            original_proof = compactModalProof
            current_proof = compactModalProof
        } else if let compactPopupProof {
            guard !hasCompactRowSelectionProof, !hasCompactRowRevisitProof,
                  !hasCompactModalProof, !hasCompactModalParentActivationProof,
                  !values.contains(.original_proof), !values.contains(.current_proof),
                  ["row_popup_edit_open", "row_popup_edit_choice"].contains(purpose ?? ""),
                  ["ax_show_menu", "ax_menu_press"].contains(action) else {
                throw DecodingError.dataCorruptedError(forKey: .row_popup_proof, in: values,
                    debugDescription: "compact proof is restricted to LIST-04 row popup requests")
            }
            original_proof = compactPopupProof
            current_proof = compactPopupProof
        } else if let compactRowSelectionProof {
            guard !hasCompactPopupProof, !hasCompactRowRevisitProof,
                  !hasCompactModalProof, !hasCompactModalParentActivationProof,
                  !values.contains(.original_proof), !values.contains(.current_proof),
                  purpose == "row_selection", action == "ax_set_selected_true",
                  !values.contains(.execution_domain), !values.contains(.coordinate_space),
                  !values.contains(.value), !values.contains(.mouse), !values.contains(.scroll), !values.contains(.key),
                  case .tableViewport = compactRowSelectionProof.continuity.scope,
                  case .tableViewportV1 = context_witness else {
                throw DecodingError.dataCorruptedError(forKey: .row_selection_proof, in: values,
                    debugDescription: "compact proof is restricted to matching LIST row-selection requests")
            }
            original_proof = compactRowSelectionProof
            current_proof = compactRowSelectionProof
        } else {
            guard !hasCompactPopupProof, !hasCompactRowSelectionProof, !hasCompactRowRevisitProof,
                  !hasCompactModalProof,
                  !hasCompactModalParentActivationProof else {
                throw DecodingError.dataCorruptedError(forKey: .row_selection_proof, in: values,
                    debugDescription: "compact proof fields are mutually exclusive")
            }
            original_proof = try values.decode(NativeSourceProof.self, forKey: .original_proof)
            current_proof = try values.decode(NativeSourceProof.self, forKey: .current_proof)
        }
        binding_digest = try values.decode(String.self, forKey: .binding_digest)
        dependencies = try values.decode([String: UInt64].self, forKey: .dependencies)
        x = try values.decode(Double.self, forKey: .x)
        y = try values.decode(Double.self, forKey: .y)
        coordinate_space = try values.decodeIfPresent(String.self, forKey: .coordinate_space)
        value = try values.decodeIfPresent(String.self, forKey: .value)
        mouse = try values.decodeIfPresent(NativeMouse.self, forKey: .mouse)
        scroll = try values.decodeIfPresent(NativeScroll.self, forKey: .scroll)
        key = try values.decodeIfPresent(NativeKey.self, forKey: .key)
    }

    static func == (lhs: NativeProbe, rhs: NativeProbe) -> Bool {
        if lhs === rhs { return true }
        guard lhs.request_id == rhs.request_id, lhs.intent_id == rhs.intent_id, lhs.task_id == rhs.task_id,
              lhs.attempt_id == rhs.attempt_id, lhs.task_revision == rhs.task_revision, lhs.root_epoch == rhs.root_epoch,
              lhs.permit == rhs.permit, lhs.stop_seq == rhs.stop_seq, lhs.guard_revision == rhs.guard_revision,
              lhs.clock_domain == rhs.clock_domain, lhs.surface == rhs.surface,
              lhs.execution_domain == rhs.execution_domain, lhs.purpose == rhs.purpose,
              lhs.evidence_id == rhs.evidence_id, lhs.intent_evidence_id == rhs.intent_evidence_id,
              lhs.source_sequence == rhs.source_sequence, lhs.observed_ms == rhs.observed_ms,
              lhs.valid_until_ms == rhs.valid_until_ms, lhs.command_end_ms == rhs.command_end_ms,
              lhs.started_ms == rhs.started_ms, lhs.duration_ms == rhs.duration_ms, lhs.latest_start_ms == rhs.latest_start_ms,
              lhs.original_proof == rhs.original_proof, lhs.current_proof == rhs.current_proof,
              lhs.context_witness == rhs.context_witness,
              lhs.binding_digest == rhs.binding_digest, lhs.dependencies == rhs.dependencies,
              lhs.action == rhs.action, lhs.x == rhs.x, lhs.y == rhs.y,
              lhs.hasModalParentActivationProof == rhs.hasModalParentActivationProof,
              lhs.hasRowRevisitNavigationProof == rhs.hasRowRevisitNavigationProof,
              lhs.coordinate_space == rhs.coordinate_space,
              lhs.value == rhs.value, lhs.mouse == rhs.mouse, lhs.scroll == rhs.scroll, lhs.key == rhs.key else { return false }
        return true
    }
    var claimsBackgroundAX: Bool {
        if execution_domain == "background_ax" || purpose == "background_ax_action"
            || coordinate_space == "target_object" || context_witness.backgroundAXV1 != nil { return true }
        if case .backgroundAX = original_proof.continuity.scope { return true }
        if case .backgroundAX = current_proof.continuity.scope { return true }
        return false
    }
    var claimsRowViewportScroll: Bool {
        if purpose == "row_viewport_scroll" || purpose == "row_viewport_scroll_prepare"
            || action == "row_viewport_scroll_prepare" || context_witness.tableViewportScroll != nil { return true }
        if case .tableViewportScroll = original_proof.continuity.scope { return true }
        if case .tableViewportScroll = current_proof.continuity.scope { return true }
        return false
    }
    var claimsRowViewportScrollPreparation: Bool {
        purpose == "row_viewport_scroll_prepare" || action == "row_viewport_scroll_prepare"
    }
    var claimsRowPopupEdit: Bool {
        if purpose == "row_popup_edit_open" || purpose == "row_popup_edit_choice"
            || action == "row_popup_edit_open" || action == "row_popup_edit_choice"
            || context_witness.rowPopupEdit != nil { return true }
        if case .rowPopupEdit = original_proof.continuity.scope { return true }
        if case .rowPopupEdit = current_proof.continuity.scope { return true }
        return false
    }
    var claimsModal: Bool {
        if purpose.map({ ["modal_button", "modal_category_open", "modal_category_choice"].contains($0) }) == true
            || ["modal_category_open", "modal_category_choice"].contains(action)
            || context_witness.modalSheet != nil || original_proof.modal_scope != nil || current_proof.modal_scope != nil {
            return true
        }
        if case .modalV1 = original_proof.continuity.scope { return true }
        if case .modalV1 = current_proof.continuity.scope { return true }
        return false
    }
    var claimsModalParentActivation: Bool {
        if hasModalParentActivationProof || context_witness.modalParentActivation != nil { return true }
        if case .modalParentActivationV1 = original_proof.continuity.scope { return true }
        if case .modalParentActivationV1 = current_proof.continuity.scope { return true }
        return false
    }
    var claimsRowRevisitNavigation: Bool {
        if hasRowRevisitNavigationProof || context_witness.rowRevisitNavigation != nil { return true }
        if case .rowRevisitNavigationV1 = original_proof.continuity.scope { return true }
        if case .rowRevisitNavigationV1 = current_proof.continuity.scope { return true }
        return purpose == "row_revisit_navigation"
    }
    static let keys: Set<String> = ["request_id", "intent_id", "task_id", "task_revision", "root_epoch", "permit",
        "stop_seq", "guard_revision", "clock_domain", "surface", "evidence_id", "intent_evidence_id", "source_sequence",
        "observed_ms", "valid_until_ms", "command_end_ms", "started_ms", "duration_ms", "latest_start_ms",
        "original_proof", "current_proof", "row_popup_proof", "row_selection_proof", "row_revisit_proof", "modal_proof",
        "modal_parent_activation_proof", "context_witness",
        "binding_digest", "dependencies", "action", "x", "y"]
    var hit: HitRequest? {
        let fp = original_proof.fingerprint
        guard valid, !claimsBackgroundAX, !claimsRowViewportScroll, !claimsRowPopupEdit, !claimsModal,
              !claimsModalParentActivation, !claimsRowRevisitNavigation,
              let window = UInt32(fp.window_id.dropFirst(7)) else { return nil }
        return HitRequest(request_id: request_id, pid: Int32(fp.app_pid), bundle_id: fp.app,
            window_id: window, x: x, y: y, frame: original_proof.display_frame,
            binding: fp, binding_digest: binding_digest, contextWitness: context_witness)
    }
    var rowPopupHit: HitRequest? {
        let fp = original_proof.fingerprint
        guard valid, claimsRowPopupEdit,
              let window = UInt32(fp.window_id.dropFirst("window-".count)) else { return nil }
        return HitRequest(request_id: request_id, pid: Int32(fp.app_pid), bundle_id: fp.app,
            window_id: window, x: x, y: y, frame: original_proof.display_frame,
            binding: fp, binding_digest: binding_digest, contextWitness: context_witness)
    }
    var viewportScrollHit: HitRequest? {
        let fp = original_proof.fingerprint
        guard valid, claimsRowViewportScroll,
              let window = UInt32(fp.window_id.dropFirst("window-".count)) else { return nil }
        return HitRequest(request_id: request_id, pid: Int32(fp.app_pid), bundle_id: fp.app,
            window_id: window, x: x, y: y, frame: original_proof.display_frame,
            binding: fp, binding_digest: binding_digest, contextWitness: context_witness)
    }
    var valid: Bool {
        let fp = original_proof.fingerprint
        let rowSelection = action == "ax_set_selected_true"
        let rowViewportScroll = claimsRowViewportScroll
        let rowPopupEdit = claimsRowPopupEdit
        let rowRevisitNavigation = claimsRowRevisitNavigation
        let modal = claimsModal
        let modalParentActivation = claimsModalParentActivation
        let backgroundAX = claimsBackgroundAX
        let executionModeValid = nativeRequestExecutionModeIsValid(
            executionDomain: execution_domain, purpose: purpose, action: action,
            coordinateSpace: coordinate_space, contextWitness: context_witness,
            originalScope: original_proof.continuity.scope,
            currentScope: current_proof.continuity.scope,
            modalScope: current_proof.modal_scope)
        let sourceScopeValid: Bool
        if backgroundAX {
            sourceScopeValid = original_proof.continuity.scope.supportsBackgroundAXPress(witness: context_witness)
                && current_proof.continuity.scope.supportsBackgroundAXPress(witness: context_witness)
        } else if rowRevisitNavigation {
            sourceScopeValid = original_proof.continuity.scope.supportsRowRevisitNavigation(witness: context_witness)
                && current_proof.continuity.scope.supportsRowRevisitNavigation(witness: context_witness)
        } else if modalParentActivation {
            sourceScopeValid = original_proof.continuity.scope.supportsModalParentActivation(witness: context_witness)
                && current_proof.continuity.scope.supportsModalParentActivation(witness: context_witness)
        } else if action == "activate_window" {
            sourceScopeValid = original_proof.continuity.scope.supportsWindowActivation(witness: context_witness)
                && current_proof.continuity.scope.supportsWindowActivation(witness: context_witness)
        } else if rowSelection {
            sourceScopeValid = original_proof.continuity.scope.supportsRowSelection(witness: context_witness)
                && current_proof.continuity.scope.supportsRowSelection(witness: context_witness)
        } else if rowViewportScroll {
            sourceScopeValid = original_proof.continuity.scope.supportsRowViewportScroll(witness: context_witness)
                && current_proof.continuity.scope.supportsRowViewportScroll(witness: context_witness)
        } else if rowPopupEdit {
            sourceScopeValid = original_proof.continuity.scope.supportsRowPopupEdit(witness: context_witness)
                && current_proof.continuity.scope.supportsRowPopupEdit(witness: context_witness)
        } else if modal {
            sourceScopeValid = original_proof.continuity.scope.supportsModal(witness: context_witness)
                && current_proof.continuity.scope.supportsModal(witness: context_witness)
        } else {
            sourceScopeValid = original_proof.continuity.scope.supportedForAtomicInput
                && current_proof.continuity.scope.supportedForAtomicInput
        }
        let windowRootSourceValid = context_witness.windowRootV1.map {
            $0.matchesSourceProvenance(sequence: source_sequence, observedMS: observed_ms)
        } ?? true
        let backgroundSourceValid = context_witness.backgroundAXV1.map {
            $0.source.matchesSourceProvenance(sequence: source_sequence, observedMS: observed_ms)
                && $0.source.window.session_epoch > 0
                && $0.source.window.process.pid == fp.app_pid
                && $0.source.valid(bundleID: fp.app, pid: fp.app_pid,
                    windowID: fp.window_id, frame: $0.window.frame)
                && $0.target_context_hash == $0.source.target_context_hash
        } ?? true
        let backgroundRequestValid: Bool
        if backgroundAX {
            let maxExpiry = observed_ms.addingReportingOverflow(2_000)
            backgroundRequestValid = execution_domain == "background_ax"
                && purpose == "background_ax_action"
                && action == "ax_press"
                && context_witness.backgroundAXV1 != nil
                && original_proof.continuity.scope == current_proof.continuity.scope
                && original_proof.menu_scope == nil && current_proof.menu_scope == nil
                && original_proof.focus_scope == nil && current_proof.focus_scope == nil
                && maxExpiry.overflow == false && valid_until_ms <= maxExpiry.partialValue
                && Set(dependencies.keys) == ["authorization", "background_scope", "binding", "geometry", "window"]
                && x == 0 && y == 0
        } else {
            backgroundRequestValid = execution_domain != "background_ax"
                && purpose != "background_ax_action"
                && context_witness.backgroundAXV1 == nil
        }
        let rowViewportScrollValid = !rowViewportScroll || (claimsRowViewportScrollPreparation
            ? validRowViewportScrollPreparationRequest : validRowViewportScrollRequest)
        let rowRevisitNavigationValid = !rowRevisitNavigation || validRowRevisitNavigationRequest
        return nativeID(request_id) && request_id.utf8.count <= 128 && (attempt_id == nil || nativeID(attempt_id!)) &&
            [intent_id, task_id, evidence_id, intent_evidence_id, permit.id, surface.id].allSatisfy(nativeID) &&
            task_revision > 0 && root_epoch > 0 && permit.generation > 0 && surface.epoch > 0 &&
            original_proof.valid && current_proof.valid && original_proof.sameInstance(current_proof) &&
            context_witness.valid && context_witness.supportsNativeInput(action: action)
                && context_witness.supportsAction(action) &&
            context_witness.matchesBinding(current_proof.fingerprint, displayFrame: current_proof.display_frame) &&
            context_witness.matchesScopes(menuScope: current_proof.menu_scope, focusScope: current_proof.focus_scope,
                rowPopupScope: current_proof.row_popup_scope, modalScope: current_proof.modal_scope,
                modalAllowedScope: current_proof.continuity.scope.modalAllowedScope) &&
            current_proof.environment_revision >= original_proof.environment_revision &&
            sourceScopeValid && windowRootSourceValid && backgroundSourceValid && backgroundRequestValid
                && executionModeValid && (!rowSelection || original_proof == current_proof)
                && rowViewportScrollValid && (!rowViewportScroll || !backgroundAX)
                && rowRevisitNavigationValid
                && (!rowPopupEdit || validRowPopupContextRequest) &&
            (!modal || validModalContextRequest) &&
            (!modalParentActivation || validModalParentActivationRequest) &&
            current_proof.continuity.source_sequence == source_sequence &&
            ((original_proof.continuity.kind == .notificationCovered &&
              current_proof.continuity.kind == .notificationCovered &&
              current_proof.continuity.source_sequence >= original_proof.continuity.source_sequence) ||
                (original_proof.continuity.kind == .readScoped && current_proof.continuity.kind == .readScoped &&
                 original_proof.continuity.source_sequence == source_sequence &&
                 current_proof.continuity == original_proof.continuity &&
                 current_proof.snapshot_id == original_proof.snapshot_id &&
                 current_proof.environment_revision == original_proof.environment_revision &&
                 current_proof == original_proof)) &&
            binding_digest == fp.digest && fp.app_pid <= UInt32(Int32.max) &&
            fp.window_id.hasPrefix("window-") && UInt32(fp.window_id.dropFirst(7)).map { $0 > 0 } == true &&
            dependencies.count > 0 && dependencies.count <= 16 &&
            dependencies.allSatisfy { nativeID($0.key) && $0.key.utf8.count <= 64 && $0.value > 0 } &&
            (backgroundAX || (action == "activate_window" ? Set(dependencies.keys) == ["authorization", "window"] : ["focus", "layer", "binding", "authorization", "geometry"].allSatisfy { dependencies[$0] != nil })) &&
            validMenuProvenance && validFocusProvenance && validAction && x.isFinite && y.isFinite &&
            ((backgroundAX || rowRevisitNavigation) ? x == 0 && y == 0
                : original_proof.display_frame.contains(x: x, y: y)) &&
            valid_until_ms <= command_end_ms && observed_ms < valid_until_ms && duration_ms > 0 && duration_ms <= 1500 &&
            started_ms <= latest_start_ms && started_ms <= UInt64.max - duration_ms && command_end_ms == started_ms + duration_ms
    }
    var validRowRevisitNavigationRequest: Bool {
        guard claimsRowRevisitNavigation, hasRowRevisitNavigationProof,
              purpose == "row_revisit_navigation", action == "ax_press",
              execution_domain == nil, coordinate_space == nil,
              attempt_id.map(nativeID) == true,
              original_proof == current_proof,
              original_proof.continuity.kind == .readScoped,
              original_proof.continuity.source_sequence == source_sequence,
              current_proof.continuity.source_sequence == source_sequence,
              original_proof.menu_scope == nil, current_proof.menu_scope == nil,
              original_proof.focus_scope == nil, current_proof.focus_scope == nil,
              original_proof.row_popup_scope == nil, current_proof.row_popup_scope == nil,
              original_proof.modal_scope == nil, current_proof.modal_scope == nil,
              case .rowRevisitNavigationV1(let scope) = original_proof.continuity.scope,
              case .rowRevisitNavigationV1(let currentScope) = current_proof.continuity.scope,
              scope == currentScope,
              let destinationSemantic = nativeRowRevisitDestinationSemantic(scope),
              original_proof.binding == destinationSemantic,
              original_proof.continuity.scope.supportsRowRevisitNavigation(witness: context_witness),
              current_proof.continuity.scope.supportsRowRevisitNavigation(witness: context_witness),
              let context = context_witness.rowRevisitNavigation,
              context.valid(for: scope),
              context.source.matchesSourceProvenance(sequence: source_sequence, observedMS: observed_ms),
              context.app.bundle_id == original_proof.fingerprint.app,
              context.app.pid == original_proof.fingerprint.app_pid,
              context.window.window_id == original_proof.fingerprint.window_id,
              let target = context.target,
              target.object.frame == original_proof.display_frame,
              original_proof.fingerprint.role == kAXRadioButtonRole,
              original_proof.fingerprint.subrole == nil,
              original_proof.fingerprint.label == target.object.label,
              original_proof.fingerprint.ancestor_roles == [kAXWindowRole],
              original_proof.fingerprint.group == nil,
              original_proof.fingerprint.sibling_index == UInt32(context.target_child_index),
              original_proof.fingerprint.scroll_container == nil,
              original_proof.fingerprint.frame == original_proof.display_frame.rounded,
              x == 0, y == 0,
              mouse == nil, value == nil, scroll == nil, key == nil else { return false }

        let maxExpiry = observed_ms.addingReportingOverflow(2_000)
        guard !maxExpiry.overflow,
              valid_until_ms <= maxExpiry.partialValue,
              command_end_ms <= maxExpiry.partialValue else { return false }
        return true
    }
    var validRowViewportScrollRequest: Bool {
        guard purpose == "row_viewport_scroll", action == "scroll",
              validRowViewportScrollContextRequest,
              let context = context_witness.tableViewportScroll,
              let scroll = scroll, scroll.dx == 0, (-120 ... -1).contains(scroll.dy) else { return false }
        return nativeRowViewportScrollGeometryIsValid(dx: scroll.dx, dy: scroll.dy,
            x: x, y: y, viewport: context.viewport_frame,
            scrollArea: context.target.object.frame)
    }
    var validRowViewportScrollPreparationRequest: Bool {
        guard purpose == "row_viewport_scroll_prepare",
              action == "row_viewport_scroll_prepare",
              validRowViewportScrollContextRequest,
              let context = context_witness.tableViewportScroll,
              mouse == nil, key == nil, value == nil, scroll == nil else { return false }
        return nativeRowViewportCenterPointIsValid(x: x, y: y,
            viewport: context.viewport_frame, scrollArea: context.target.object.frame)
    }
    var validRowPopupContextRequest: Bool {
        guard claimsRowPopupEdit, execution_domain == nil, coordinate_space == nil,
              attempt_id.map(nativeID) == true,
              original_proof == current_proof,
              original_proof.continuity.kind == .readScoped,
              original_proof.continuity.source_sequence == source_sequence,
              original_proof.row_popup_scope != nil, current_proof.row_popup_scope != nil,
              original_proof.menu_scope == nil, current_proof.menu_scope == nil,
              original_proof.focus_scope == nil, current_proof.focus_scope == nil,
              let popupScope = current_proof.row_popup_scope,
              let context = context_witness.rowPopupEdit,
              case .rowPopupEdit(let editScope) = current_proof.continuity.scope,
              context.valid(for: editScope), popupScope.matchesStage(context),
              command_end_ms <= popupScope.attemptDeadline,
              valid_until_ms <= popupScope.attemptDeadline,
              mouse == nil, value == nil, scroll == nil, key == nil else { return false }
        let currentAnchorFence: Bool
        switch popupScope {
        case .opener(let anchor, _):
            currentAnchorFence = anchor.verified_source_sequence == source_sequence
                && anchor.verified_observed_ms == observed_ms
        case .item(let context, _):
            // The menu context deliberately preserves the immutable opener
            // anchor. Freshness belongs to this new Source read and is checked
            // against both that anchor here and the durable opening audit in
            // NativeAuthorityLedger.rowPopupValidity.
            currentAnchorFence = source_sequence > context.opener.verified_source_sequence
                && observed_ms > context.opener.verified_observed_ms
        }
        guard currentAnchorFence else { return false }
        switch (purpose, action, popupScope, context.stage) {
        case ("row_popup_edit_open", "ax_show_menu", .opener(_, _), .opener):
            return x == original_proof.display_frame.x + original_proof.display_frame.width / 2
                && y == original_proof.display_frame.y + original_proof.display_frame.height / 2
                && original_proof.fingerprint.role == kAXPopUpButtonRole
        case let ("row_popup_edit_choice", "ax_menu_press", .item(_, opening), .choice(_, _, _, _)):
            return opening.attempt_id == attempt_id
                && original_proof.fingerprint.role == kAXMenuItemRole
                && original_proof.fingerprint.label == bindingLabel(editScope.desired_choice)
                && x == original_proof.display_frame.x + original_proof.display_frame.width / 2
                && y == original_proof.display_frame.y + original_proof.display_frame.height / 2
        default:
            return false
        }
    }
    var validModalContextRequest: Bool {
        guard claimsModal, execution_domain == nil, coordinate_space == nil,
              attempt_id.map(nativeID) == true,
              original_proof == current_proof,
              original_proof.continuity.source_sequence == source_sequence,
              current_proof.continuity.source_sequence == source_sequence,
              original_proof.menu_scope == nil, current_proof.menu_scope == nil,
              original_proof.focus_scope == nil, current_proof.focus_scope == nil,
              original_proof.row_popup_scope == nil, current_proof.row_popup_scope == nil,
              case .modalV1(let allowed) = current_proof.continuity.scope,
              let modalScope = current_proof.modal_scope,
              let context = context_witness.modalSheet,
              allowed.valid, modalScope.valid,
              context.valid(for: allowed), modalScope.matchesStage(context, allowed: allowed),
              context.verified_source_sequence == source_sequence,
              context.verified_observed_ms == observed_ms,
              mouse == nil, value == nil, scroll == nil, key == nil else { return false }

        let deadline: UInt64?
        switch modalScope {
        case .button:
            deadline = nil
        case .categoryOpener(let anchor, let attemptDeadline):
            guard allowed.isCategory, anchor.allowed_scope == allowed,
                  anchor.verified_source_sequence == source_sequence,
                  anchor.verified_observed_ms == observed_ms,
                  anchor.process.pid == context.app.pid,
                  anchor.parent_window_id == context.parent.window_id,
                  anchor.parent_window_frame == context.parent.frame,
                  anchor.sheet_window_id == context.sheet.window.window_id,
                  anchor.sheet_frame == context.sheet.window.frame,
                  attemptDeadline > observed_ms else { return false }
            deadline = attemptDeadline
        case .categoryChoice(let menuContext, let openedBy):
            guard allowed.isCategory, menuContext.opener.allowed_scope == allowed,
                  menuContext.opener.process.pid == context.app.pid,
                  menuContext.opener.parent_window_id == context.parent.window_id,
                  menuContext.opener.parent_window_frame == context.parent.frame,
                  menuContext.opener.sheet_window_id == context.sheet.window.window_id,
                  menuContext.opener.sheet_frame == context.sheet.window.frame,
                  menuContext.verified_source_sequence == source_sequence,
                  menuContext.verified_observed_ms == observed_ms,
                  source_sequence > menuContext.opener.verified_source_sequence,
                  observed_ms > menuContext.opener.verified_observed_ms,
                  openedBy.attempt_id == attempt_id,
                  openedBy.attempt_deadline_ms > observed_ms else { return false }
            deadline = openedBy.attempt_deadline_ms
        }
        if let deadline {
            guard valid_until_ms <= deadline, command_end_ms <= deadline else { return false }
        }
        let expectedAction: String
        let targetFrame: HitRect
        switch (allowed.isCategory, modalScope, context.stage) {
        case (false, .button, .button):
            expectedAction = "ax_press"
            targetFrame = context.controls[0].frame
        case (true, .categoryOpener, .categoryOpener):
            expectedAction = "ax_show_menu"
            targetFrame = context.controls[0].frame
        case (true, .categoryChoice(_, _), .categoryChoice(_, _, _, _, let items)):
            expectedAction = "ax_menu_press"
            guard let desired = allowed.desiredChoice,
                  let item = items.first(where: { $0.label == bindingLabel(desired) }) else { return false }
            targetFrame = item.frame
        default:
            return false
        }
        guard purpose == (expectedAction == "ax_press" ? "modal_button"
                : expectedAction == "ax_show_menu" ? "modal_category_open" : "modal_category_choice"),
              action == expectedAction,
              x == targetFrame.x + targetFrame.width / 2,
              y == targetFrame.y + targetFrame.height / 2 else { return false }
        return true
    }

    var validModalParentActivationRequest: Bool {
        guard claimsModalParentActivation, hasModalParentActivationProof,
              purpose == "window_activation", action == "activate_window",
              execution_domain == nil, coordinate_space == nil,
              original_proof == current_proof,
              original_proof.binding == "native-window",
              original_proof.continuity.kind == .readScoped,
              original_proof.continuity.source_sequence == source_sequence,
              current_proof.continuity.source_sequence == source_sequence,
              original_proof.menu_scope == nil, current_proof.menu_scope == nil,
              original_proof.focus_scope == nil, current_proof.focus_scope == nil,
              original_proof.row_popup_scope == nil, current_proof.row_popup_scope == nil,
              original_proof.modal_scope == nil, current_proof.modal_scope == nil,
              case .modalParentActivationV1(let scope) = original_proof.continuity.scope,
              case .modalParentActivationV1(let currentScope) = current_proof.continuity.scope,
              scope == currentScope,
              original_proof.continuity.scope.supportsModalParentActivation(witness: context_witness),
              current_proof.continuity.scope.supportsModalParentActivation(witness: context_witness),
              let context = context_witness.modalParentActivation,
              context.valid(for: scope),
              context.verified_source_sequence == source_sequence,
              context.verified_observed_ms == observed_ms,
              context.app.bundle_id == original_proof.fingerprint.app,
              context.app.pid == original_proof.fingerprint.app_pid,
              context.parent.window_id == original_proof.fingerprint.window_id,
              context.parent.frame == original_proof.display_frame,
              original_proof.fingerprint.role == kAXWindowRole,
              original_proof.fingerprint.subrole == kAXStandardWindowSubrole,
              original_proof.fingerprint.ancestor_roles.isEmpty,
              original_proof.fingerprint.group == nil,
              original_proof.fingerprint.label.isEmpty,
              original_proof.fingerprint.sibling_index == 0,
              original_proof.fingerprint.scroll_container == nil,
              original_proof.fingerprint.frame == original_proof.display_frame.rounded,
              attempt_id.map(nativeID) == true,
              mouse == nil, value == nil, scroll == nil, key == nil else { return false }

        let maxExpiry = observed_ms.addingReportingOverflow(2_000)
        guard !maxExpiry.overflow,
              valid_until_ms <= maxExpiry.partialValue,
              command_end_ms <= maxExpiry.partialValue,
              x == original_proof.display_frame.x + original_proof.display_frame.width / 2,
              y == original_proof.display_frame.y + original_proof.display_frame.height / 2 else { return false }
        return true
    }
    var validRowViewportScrollContextRequest: Bool {
        guard (purpose == "row_viewport_scroll" || purpose == "row_viewport_scroll_prepare"),
              execution_domain == nil, coordinate_space == nil,
              attempt_id.map(nativeID) == true, task_revision > 0, root_epoch > 0,
              original_proof == current_proof,
              original_proof.continuity.kind == .readScoped,
              original_proof.continuity.source_sequence == source_sequence,
              current_proof.continuity.source_sequence == source_sequence,
              original_proof.menu_scope == nil, current_proof.menu_scope == nil,
              original_proof.focus_scope == nil, current_proof.focus_scope == nil,
              original_proof.continuity.scope.supportsRowViewportScroll(witness: context_witness),
              current_proof.continuity.scope.supportsRowViewportScroll(witness: context_witness),
              let context = context_witness.tableViewportScroll,
              case .tableViewportScroll(_, let scrollContainer, _, _, _, _) = original_proof.continuity.scope,
              original_proof.instance == scrollContainer,
              original_proof.fingerprint.role == kAXScrollAreaRole,
              original_proof.display_frame == context.target.object.frame else { return false }
        return true
    }
    var validAction: Bool {
        if claimsRowRevisitNavigation {
            return validRowRevisitNavigationRequest && context_witness.supportsAction(action)
        }
        if claimsModalParentActivation {
            return validModalParentActivationRequest && context_witness.supportsAction(action)
        }
        if claimsModal {
            return validModalContextRequest && context_witness.supportsAction(action)
                && original_proof.fingerprint.window_id == context_witness.modalSheet?.sheet.window.window_id
        }
        if claimsRowPopupEdit {
            return validRowPopupContextRequest
                && context_witness.supportsAction(action)
                && original_proof.row_popup_scope?.anchor.origin_window_id == original_proof.fingerprint.window_id
        }
        if claimsRowViewportScroll {
            return (claimsRowViewportScrollPreparation
                ? validRowViewportScrollPreparationRequest : validRowViewportScrollRequest)
                && original_proof.menu_scope == nil
                && current_proof.menu_scope == nil && original_proof.focus_scope == nil
                && current_proof.focus_scope == nil
        }
        if claimsBackgroundAX {
            return execution_domain == "background_ax" && purpose == "background_ax_action"
                && action == "ax_press" && value == nil && mouse == nil && scroll == nil && key == nil
                && original_proof.menu_scope == nil && current_proof.menu_scope == nil
                && original_proof.focus_scope == nil && current_proof.focus_scope == nil
                && x == 0 && y == 0
        }
        if action == "ax_set_selected_true" {
            return context_witness.supportsAction(action)
                && original_proof.menu_scope == nil && current_proof.menu_scope == nil
                && original_proof.focus_scope == nil && current_proof.focus_scope == nil
                && value == nil && mouse == nil && scroll == nil && key == nil
                && original_proof == current_proof
        }
        if let scope = original_proof.focus_scope {
            return action == "key_press" && key?.valid == true && key?.name == scope.key &&
                value == nil && mouse == nil && scroll == nil && original_proof.menu_scope == nil
        }
        guard key == nil else { return false }
        if let scope = original_proof.menu_scope {
            guard let attempt_id, mouse == nil, value == nil, scroll == nil else { return false }
            switch scope {
            case .opener: return action == "ax_show_menu"
            case .item(_, let opening): return action == "ax_menu_press" && opening.attempt_id == attempt_id
            }
        }
        if action == "scroll" {
            return value == nil && mouse == nil && scroll?.valid == true && original_proof.fingerprint.role == kAXScrollAreaRole
        }
        guard scroll == nil else { return false }
        if action == "click" { return value == nil && mouse?.valid == true }
        guard mouse == nil else { return false }
        if action == "pointer_move" {
            return value == nil && HitRequest.roles(action: "pointer_move").contains(original_proof.fingerprint.role)
        }
        if action == "ax_show_menu" {
            return value == nil && [kAXMenuButtonRole, kAXPopUpButtonRole].contains(original_proof.fingerprint.role)
        }
        if action == "activate_window" {
            let fp = original_proof.fingerprint
            return value == nil && fp.role == kAXWindowRole && fp.subrole == kAXStandardWindowSubrole &&
                fp.ancestor_roles.isEmpty && fp.group == nil && fp.sibling_index == 0 && fp.scroll_container == nil
        }
        guard action == "ax_set_value" else { return action == "ax_press" && value == nil }
        guard let value, value.utf8.count <= 2048, !value.unicodeScalars.contains(where: { $0.properties.generalCategory == .control && ![9,10,13].contains($0.value) }) else { return false }
        let fp = original_proof.fingerprint
        if ["AXCheckBox", "AXRadioButton"].contains(fp.role) { return ["on", "off"].contains(value) }
        return ["com.lingxi.computer-user.guard-fixture", "com.lingxi.computer-user.mvp-fixture", "com.apple.TextEdit"].contains(fp.app) &&
            ["AXTextField", "AXTextArea"].contains(fp.role) && (fp.subrole == nil || fp.subrole == "")
    }
    var validMenuProvenance: Bool {
        guard let current = current_proof.menu_scope else { return original_proof.menu_scope == nil }
        guard let original = original_proof.menu_scope else { return false }
        return current.anchor.verified_source_sequence == source_sequence && current.anchor.verified_observed_ms == observed_ms &&
            valid_until_ms <= current.attemptDeadline && command_end_ms <= current.attemptDeadline &&
            current.anchor.verified_source_sequence >= original.anchor.verified_source_sequence &&
            current.anchor.verified_observed_ms >= original.anchor.verified_observed_ms
    }
    var validFocusProvenance: Bool {
        guard let current = current_proof.focus_scope else { return original_proof.focus_scope == nil && action != "key_press" }
        guard let original = original_proof.focus_scope else { return false }
        return current.context.verified_source_sequence == source_sequence && current.context.verified_observed_ms == observed_ms &&
            current.context.verified_source_sequence >= original.context.verified_source_sequence &&
            current.context.verified_observed_ms >= original.context.verified_observed_ms
    }
}

struct NativeProbeResponse: Encodable, Sendable {
    let protocol_version = 1, kind = "authority_probe"
    let session_epoch: UInt64, request_id: String
    var outcome: String, reason: String
    var binding_digest: String? = nil
    let input_authorized = false
}

func unixMS() -> UInt64 { UInt64(max(0, Date().timeIntervalSince1970 * 1000)) }

/// One conservative wall/uptime anchor. Arrival of a queued request does not
/// create a new relative TTL. Clock divergence closes this authority session.
struct NativeAuthorityClock: Sendable {
    let origin: UInt64, wall: UInt64, uptime: UInt64, surface: NativeSurface, domain: String
    init?(origin: UInt64, surface: NativeSurface, domain: String, epoch: UInt64,
          wall: UInt64, uptime: UInt64) {
        guard origin <= wall, nativeID(surface.id), surface.epoch > 0, domain == "macos/\(epoch)/wall" else { return nil }
        self.origin = origin; self.surface = surface; self.domain = domain; self.wall = wall; self.uptime = uptime
    }
    func healthy(wall: UInt64, uptime: UInt64) -> Bool {
        guard wall >= self.wall, uptime >= self.uptime else { return false }
        let a = wall - self.wall, b = uptime - self.uptime
        return a >= b ? a - b <= 100 : b - a <= 100
    }
    func deadline(_ shared: UInt64) -> UInt64? {
        let baseline = wall - origin
        guard shared > baseline, uptime <= UInt64.max - (shared - baseline) else { return nil }
        return uptime + (shared - baseline) - 1
    }
    func sourceNow(uptime current: UInt64) -> UInt64? {
        guard current >= uptime else { return nil }
        let baseline = wall - origin
        let elapsed = current - uptime
        guard baseline <= UInt64.max - elapsed else { return nil }
        return baseline + elapsed
    }
}

struct NativeProbeTicket: Sendable, Equatable {
    let request: NativeProbe
    let deadline: UInt64
}

struct NativeMenuOpeningAudit: Sendable {
    let opening: NativeProbe
    let returned_ms: UInt64
    var selected = false
}

struct NativeModalOpeningAudit: Sendable {
    let opening: NativeProbe
    let returned_ms: UInt64
    var selected = false
}

/// Consumes one MODAL Source read independently of attempt-level replay
/// protection. A new attempt must carry a newly observed snapshot/sequence.
private struct NativeModalSourceRead: Hashable, Sendable {
    let clockDomain: String
    let surfaceID: String
    let surfaceEpoch: UInt64
    let sourceSessionID: String?
    let snapshotID: String
    let sourceSequence: UInt64
    let proofStage: String
}

private func nativeModalSourceRead(_ request: NativeProbe) -> NativeModalSourceRead? {
    guard let scope = request.current_proof.modal_scope else { return nil }
    let stage: String
    let sourceSessionID: String?
    switch scope {
    case .button:
        stage = "button"
        sourceSessionID = nil
    case .categoryOpener(let anchor, _):
        stage = "category_open"
        sourceSessionID = anchor.source_session_id
    case .categoryChoice(let context, _):
        stage = "category_choice"
        sourceSessionID = context.source_session_id
    }
    return NativeModalSourceRead(clockDomain: request.clock_domain,
        surfaceID: request.surface.id, surfaceEpoch: request.surface.epoch,
        sourceSessionID: sourceSessionID, snapshotID: request.current_proof.snapshot_id,
        sourceSequence: request.source_sequence, proofStage: stage)
}

/// Per-attempt LIST-01 device fence. The only completed state is created after
/// one committed AXPress returned success with a trusted native return time.
private struct NativeRowRevisitAttempt: Hashable, Sendable {
    let surfaceID: String
    let surfaceEpoch: UInt64
    let taskID: String
    let taskRevision: UInt64
    let rootEpoch: UInt64
    let attemptID: String
}

private struct NativeRowRevisitSourceRead: Hashable, Sendable {
    let surfaceID: String
    let surfaceEpoch: UInt64
    let sourceSessionID: String
    let sourceSessionEpoch: UInt64
    let processPID: UInt32
    let processStartSeconds: UInt64
    let processStartMicros: UInt64
    let windowID: String
    let snapshotID: String
    let sequence: UInt64
    let observedMS: UInt64
}

private enum NativeRowRevisitPhase: Sendable {
    case awayPending
    case awaySubmitted
    case awayCompleted
    case returnPending
    case returnSubmitted
    case completed
    case failed
}

private struct NativeRowRevisitFence: Sendable {
    let awayRequest: NativeProbe
    var phase: NativeRowRevisitPhase
    var pendingRequest: NativeProbe?
    var inputEndMS: UInt64?
}

private extension NativeBindingProofScope {
    var rowRevisitNavigationScope: NativeRowRevisitNavigationScope? {
        guard case .rowRevisitNavigationV1(let scope) = self else { return nil }
        return scope
    }
}

private func nativeRowRevisitAttempt(_ request: NativeProbe) -> NativeRowRevisitAttempt? {
    guard request.claimsRowRevisitNavigation, let attemptID = request.attempt_id else { return nil }
    return NativeRowRevisitAttempt(surfaceID: request.surface.id,
        surfaceEpoch: request.surface.epoch, taskID: request.task_id,
        taskRevision: request.task_revision, rootEpoch: request.root_epoch,
        attemptID: attemptID)
}

private func nativeRowRevisitSourceRead(_ request: NativeProbe) -> NativeRowRevisitSourceRead? {
    guard let context = request.context_witness.rowRevisitNavigation else { return nil }
    return NativeRowRevisitSourceRead(surfaceID: request.surface.id,
        surfaceEpoch: request.surface.epoch,
        sourceSessionID: context.source.source_session_id,
        sourceSessionEpoch: context.source.session_epoch,
        processPID: context.source.process.pid,
        processStartSeconds: context.source.process.start_seconds,
        processStartMicros: context.source.process.start_micros,
        windowID: context.window.window_id,
        snapshotID: request.current_proof.snapshot_id,
        sequence: request.source_sequence,
        observedMS: request.observed_ms)
}

private func nativeRowRevisitBaseMatches(_ away: NativeProbe, _ back: NativeProbe) -> Bool {
    guard let awayAttempt = nativeRowRevisitAttempt(away),
          let backAttempt = nativeRowRevisitAttempt(back),
          let awayScope = away.current_proof.continuity.scope.rowRevisitNavigationScope,
          let backScope = back.current_proof.continuity.scope.rowRevisitNavigationScope,
          let awayContext = away.context_witness.rowRevisitNavigation,
          let backContext = back.context_witness.rowRevisitNavigation else { return false }
    return awayAttempt == backAttempt
        && away.stop_seq == back.stop_seq
        && away.guard_revision == back.guard_revision
        && away.dependencies == back.dependencies
        && awayScope.profile_id == backScope.profile_id
        && awayScope.target == backScope.target
        && awayContext.app == backContext.app
        && awayContext.window.window_id == backContext.window.window_id
        && awayContext.source.source_session_id == backContext.source.source_session_id
        && awayContext.source.session_epoch == backContext.source.session_epoch
        && awayContext.source.process == backContext.source.process
}

private struct NativeRowViewportPreparationAttempt: Hashable, Sendable {
    let surface_id: String
    let session_epoch: UInt64
    let task_id: String
    let task_revision: UInt64
    let root_epoch: UInt64
    let attempt_id: String
}

private enum NativeRowViewportPreparationStatus: Sendable {
    case pendingPreparation
    case ready
    case pendingWheel
    case failed
}

/// A native-only acknowledgment created after the preparation event was seen
/// at the session tap and the actual cursor matched the authorized point.
/// It binds that observation to one exact request before GuardState can store
/// a reusable viewport-preparation fence.
struct NativeRowViewportPreparationConfirmation: Sendable {
    let request_id: String
    let surface: NativeSurface
    let task_id: String
    let task_revision: UInt64
    let root_epoch: UInt64
    let attempt_id: String
    let source_sequence: UInt64
    let guard_revision: UInt64
    let stamp: UInt64
    let cursor_x: Double
    let cursor_y: Double

    init?(request: NativeProbe, stamp: UInt64, tapObserved: Bool,
          cursorX: Double, cursorY: Double) {
        guard request.validRowViewportScrollPreparationRequest, tapObserved,
              stamp > 0, let attemptID = request.attempt_id,
              cursorX.isFinite, cursorY.isFinite,
              cursorX == request.x, cursorY == request.y,
              request.original_proof.display_frame.contains(x: cursorX, y: cursorY) else { return nil }
        self.request_id = request.request_id
        self.surface = request.surface
        self.task_id = request.task_id
        self.task_revision = request.task_revision
        self.root_epoch = request.root_epoch
        self.attempt_id = attemptID
        self.source_sequence = request.source_sequence
        self.guard_revision = request.guard_revision
        self.stamp = stamp
        self.cursor_x = cursorX
        self.cursor_y = cursorY
    }

    func matches(_ request: NativeProbe) -> Bool {
        request.claimsRowViewportScrollPreparation
            && request_id == request.request_id
            && surface == request.surface
            && task_id == request.task_id
            && task_revision == request.task_revision
            && root_epoch == request.root_epoch
            && request.attempt_id.map { $0 == attempt_id } == true
            && source_sequence == request.source_sequence
            && guard_revision == request.guard_revision
            && cursor_x == request.x && cursor_y == request.y
    }
}

private struct NativeRowViewportPreparationFence: Sendable {
    let preparation: NativeProbe
    let guardRevision: UInt64
    var status: NativeRowViewportPreparationStatus
    var latestSourceSequence: UInt64
    var latestObservedMS: UInt64
    var lastInputEndMS: UInt64?
    var wheelsAdmitted: UInt8
    var pendingActionID: String?

    init(preparation: NativeProbe) {
        self.preparation = preparation
        self.guardRevision = preparation.guard_revision
        self.status = .pendingPreparation
        self.latestSourceSequence = preparation.source_sequence
        self.latestObservedMS = preparation.observed_ms
        self.lastInputEndMS = nil
        self.wheelsAdmitted = 0
        self.pendingActionID = preparation.request_id
    }
}

private func nativeRowViewportPreparationAttempt(for request: NativeProbe)
    -> NativeRowViewportPreparationAttempt? {
    guard request.claimsRowViewportScroll, let attemptID = request.attempt_id else { return nil }
    return NativeRowViewportPreparationAttempt(surface_id: request.surface.id,
        session_epoch: request.surface.epoch, task_id: request.task_id,
        task_revision: request.task_revision, root_epoch: request.root_epoch,
        attempt_id: attemptID)
}

/// The Source closure digest includes a fresh snapshot, source sequence, and
/// visible-row census. Compare the stable target/viewport identity separately
/// so a fresh read after a real wheel remains eligible while geometry changes
/// or a new table scope fail closed.
private func nativeRowViewportStableGeometryMatches(
    _ first: NativeDeviceContextTableViewportScrollV1,
    _ next: NativeDeviceContextTableViewportScrollV1
) -> Bool {
    first.app == next.app
        && first.window.window_id == next.window.window_id
        && first.window.owner_bundle_id == next.window.owner_bundle_id
        && first.window.frame == next.window.frame
        && first.window.kind == next.window.kind
        && first.window.modal == next.window.modal
        && first.table == next.table
        && first.target.object == next.target.object
        && first.target.group == next.target.group
        && first.scroll_path == next.scroll_path
        && first.viewport_frame == next.viewport_frame
        && first.table_scope == next.table_scope
        && first.ordered_columns == next.ordered_columns
        && first.selector_columns == next.selector_columns
}

private func nativeRowViewportPreparationIdentityMatches(
    _ preparation: NativeProbe,
    _ next: NativeProbe
) -> Bool {
    guard let preparationContext = preparation.context_witness.tableViewportScroll,
          let nextContext = next.context_witness.tableViewportScroll,
          let preparationAttempt = nativeRowViewportPreparationAttempt(for: preparation),
          let nextAttempt = nativeRowViewportPreparationAttempt(for: next),
          preparationAttempt == nextAttempt,
          preparation.surface == next.surface,
          preparation.task_id == next.task_id,
          preparation.task_revision == next.task_revision,
          preparation.root_epoch == next.root_epoch,
          preparation.attempt_id == next.attempt_id,
          preparation.stop_seq == next.stop_seq,
          preparation.guard_revision == next.guard_revision,
          preparation.original_proof.instance == next.original_proof.instance,
          preparation.original_proof.fingerprint == next.original_proof.fingerprint,
          preparation.original_proof.display_frame == next.original_proof.display_frame,
          preparation.original_proof.continuity.kind == .readScoped,
          next.original_proof.continuity.kind == .readScoped,
          preparation.original_proof.continuity.scope == next.original_proof.continuity.scope else {
        return false
    }
    return nativeRowViewportStableGeometryMatches(preparationContext, nextContext)
}

/// Value-only first-save authority pinned by GuardState. AX proofs and file
/// handles remain in the worker ticket and never enter this ledger.
struct NativeOwnedFirstSaveAuthorityRequest: Sendable, Equatable {
    let requestID: String
    let grantID: String
    let intentID: String
    let attemptID: String
    let rootTaskID: String
    let taskRevision: UInt64
    let rootEpoch: UInt64
    let sessionEpoch: UInt64
    let taskID: String
    let registrationID: String
    let scopeDigest: String
    let permit: NativePermit
    let stopSequence: UInt64
    let guardRevision: UInt64
    let clockDomain: String
    let surface: NativeSurface
    let evidenceID: String
    let sourceSequence: UInt64
    let observedMS: UInt64
    let issuedMS: UInt64
    let validUntilMS: UInt64
    let latestStartMS: UInt64
    let durationMS: UInt64
    let dependencies: [String: UInt64]
    let stage: String
    let action: String

    var validIdentity: Bool {
        nativeID(requestID) && nativeID(grantID) && nativeID(intentID) && nativeID(attemptID)
            && nativeID(rootTaskID) && nativeID(taskID) && nativeID(registrationID)
            && scopeDigest.count == 64
            && scopeDigest.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
            && taskRevision > 0 && rootEpoch > 0 && sessionEpoch > 0
            && nativeID(permit.id) && permit.generation > 0
            && stopSequence > 0 && guardRevision > 0
            && nativeID(clockDomain) && nativeID(surface.id) && surface.epoch == sessionEpoch
            && nativeID(evidenceID) && sourceSequence > 0
            && validUntilMS > issuedMS && latestStartMS >= issuedMS
            && durationMS > 0 && latestStartMS <= UInt64.max - durationMS
            && latestStartMS + durationMS <= validUntilMS
            && dependencies.count == ownedFirstSaveDependencyNames.count
            && Set(dependencies.keys) == ownedFirstSaveDependencyNames
            && dependencies.values.allSatisfy { $0 > 0 }
            && ["edit_receiver", "open_save_panel", "set_directory", "set_filename", "commit_save"].contains(stage)
            && ["ax_set_value", "ax_press"].contains(action)
    }
}

let ownedFirstSaveDependencyNames: Set<String> = [
    "authorization", "binding", "focus", "geometry", "layer",
]

/// Value-only state inside GuardState's single lock. No AX handles or timers.
struct NativeAuthorityLedger: Sendable {
    var clock: NativeAuthorityClock?
    var failedClock = false
    var stopFloor: UInt64 = 0
    var revoked: Set<String> = []
    var intents: [String: NativeProbeTicket] = [:]
    var permits: [String: NativeProbe] = [:]
    var rowSelectionReads: Set<UInt64> = []
    var rowViewportScrollReads: Set<UInt64> = []
    private var rowViewportPreparations: [NativeRowViewportPreparationAttempt: NativeRowViewportPreparationFence] = [:]
    var committed: Set<String> = []
    var menuOpenings: [String: NativeMenuOpeningAudit] = [:]
    var menuAttempts: Set<String> = []
    var rowPopupOpenings: [String: NativeRowPopupOpeningAudit] = [:]
    private var rowPopupAttempts: Set<String> = []
    var modalOpenings: [String: NativeModalOpeningAudit] = [:]
    private var modalAttempts: Set<String> = []
    private var modalSourceReads: Set<NativeModalSourceRead> = []
    private var rowRevisitSourceReads: Set<NativeRowRevisitSourceRead> = []
    private var rowRevisitFences: [NativeRowRevisitAttempt: NativeRowRevisitFence] = [:]
    var ownedValueIntents: [String: NativeOwnedValueTicket] = [:]
    var ownedValuePermits: [String: NativeOwnedValueRequest] = [:]
    var committedOwnedValues: Set<String> = []
    var ownedFirstSaveIntents: [String: NativeOwnedFirstSaveAuthorityRequest] = [:]
    var ownedFirstSaveGrants: Set<String> = []
    var ownedFirstSaveAttempts: [String: String] = [:]
    var ownedFirstSavePermits: [String: NativeOwnedFirstSaveAuthorityRequest] = [:]
    var ownedFirstSaveNextStages: [String: String] = [:]
    var failedOwnedFirstSaveAttempts: Set<String> = []
    var committedOwnedFirstSaves: Set<String> = []
    static let limit = 128
    static let rowViewportWheelLimit: UInt8 = 16

    mutating func configure(_ candidate: NativeAuthorityClock) -> Bool {
        guard !failedClock else { return false }
        if let clock { return clock.origin == candidate.origin && clock.surface == candidate.surface && clock.domain == candidate.domain }
        clock = candidate; return true
    }
    mutating func checkClock(wall: UInt64, uptime: UInt64) -> Bool {
        guard let clock, !failedClock else { return false }
        guard clock.healthy(wall: wall, uptime: uptime) else { failedClock = true; return false }
        return true
    }
    mutating func revoke(_ permit: NativePermit) -> Bool {
        guard nativeID(permit.id), permit.generation > 0, revoked.count < Self.limit || revoked.contains(permit.id) else { return false }
        revoked.insert(permit.id); return true
    }
    mutating func consumeRowSelectionRead(_ sourceSequence: UInt64) -> Bool {
        guard sourceSequence > 0, rowSelectionReads.count < Self.limit,
              !rowSelectionReads.contains(sourceSequence) else { return false }
        rowSelectionReads.insert(sourceSequence)
        return true
    }
    mutating func consumeRowViewportScrollRead(_ sourceSequence: UInt64) -> Bool {
        guard sourceSequence > 0, rowViewportScrollReads.count < Self.limit,
              !rowViewportScrollReads.contains(sourceSequence) else { return false }
        rowViewportScrollReads.insert(sourceSequence)
        return true
    }
    mutating func clearRowRevisitAuthority() {
        for key in Array(rowRevisitFences.keys) {
            guard var fence = rowRevisitFences[key] else { continue }
            fence.phase = .failed
            fence.pendingRequest = nil
            fence.inputEndMS = nil
            rowRevisitFences[key] = fence
        }
    }
    private func rowRevisitValidity(_ request: NativeProbe) -> String? {
        guard request.validRowRevisitNavigationRequest,
              let attempt = nativeRowRevisitAttempt(request),
              let sourceRead = nativeRowRevisitSourceRead(request),
              rowRevisitSourceReads.count < Self.limit,
              !rowRevisitSourceReads.contains(sourceRead) else { return "rejected" }
        guard let scope = request.current_proof.continuity.scope.rowRevisitNavigationScope,
              let context = request.context_witness.rowRevisitNavigation else { return "context_unresolved" }
        switch scope.transition {
        case .homeToAway:
            guard rowRevisitFences[attempt] == nil,
                  rowRevisitFences.count < Self.limit else { return "rejected" }
        case .awayToHome:
            guard let fence = rowRevisitFences[attempt],
                  case .awayCompleted = fence.phase,
                  let inputEndMS = fence.inputEndMS,
                  nativeRowRevisitBaseMatches(fence.awayRequest, request),
                  let awayContext = fence.awayRequest.context_witness.rowRevisitNavigation,
                  context.source.verified_source_sequence > awayContext.source.verified_source_sequence,
                  request.source_sequence > fence.awayRequest.source_sequence,
                  request.observed_ms > inputEndMS,
                  request.current_proof.snapshot_id != fence.awayRequest.current_proof.snapshot_id else {
                return "context_unresolved"
            }
        }
        return nil
    }
    private func rowRevisitActionIsPending(_ request: NativeProbe) -> Bool {
        guard let attempt = nativeRowRevisitAttempt(request),
              let fence = rowRevisitFences[attempt], fence.pendingRequest == request else { return false }
        switch (request.current_proof.continuity.scope.rowRevisitNavigationScope?.transition, fence.phase) {
        case (.homeToAway, .awayPending), (.awayToHome, .returnPending): return true
        default: return false
        }
    }
    mutating func finishRowRevisitAction(_ request: NativeProbe, submitted: Bool,
                                         succeeded: Bool, inputEndMS: UInt64?,
                                         currentStopRevision: UInt64) {
        guard let attempt = nativeRowRevisitAttempt(request),
              var fence = rowRevisitFences[attempt], fence.pendingRequest == request else { return }
        if !submitted {
            switch fence.phase {
            case .awayPending:
                rowRevisitFences.removeValue(forKey: attempt)
            case .returnPending:
                fence.phase = .awayCompleted
                fence.pendingRequest = nil
                rowRevisitFences[attempt] = fence
            default: break
            }
            return
        }
        guard committed.contains(request.intent_id), succeeded,
              request.guard_revision == currentStopRevision,
              let inputEndMS, inputEndMS >= request.observed_ms else {
            fence.phase = .failed
            fence.pendingRequest = nil
            fence.inputEndMS = nil
            rowRevisitFences[attempt] = fence
            return
        }
        switch fence.phase {
        case .awaySubmitted:
            fence.phase = .awayCompleted
            fence.pendingRequest = nil
            fence.inputEndMS = inputEndMS
            rowRevisitFences[attempt] = fence
        case .returnSubmitted:
            fence.phase = .completed
            fence.pendingRequest = nil
            fence.inputEndMS = nil
            rowRevisitFences[attempt] = fence
        default:
            fence.phase = .failed
            fence.pendingRequest = nil
            fence.inputEndMS = nil
            rowRevisitFences[attempt] = fence
        }
    }
    mutating func finishRowViewportAction(_ request: NativeProbe, succeeded: Bool,
                                          inputEndMS: UInt64?) {
        guard let key = nativeRowViewportPreparationAttempt(for: request),
              var fence = rowViewportPreparations[key],
              fence.pendingActionID == request.request_id else { return }
        let successfulReturn = succeeded && inputEndMS.map { $0 >= request.observed_ms } == true
        if request.claimsRowViewportScrollPreparation {
            guard case .pendingPreparation = fence.status else { return }
            fence.status = successfulReturn ? .ready : .failed
            fence.pendingActionID = nil
            if successfulReturn, let inputEndMS {
                fence.lastInputEndMS = inputEndMS
                fence.latestSourceSequence = request.source_sequence
                fence.latestObservedMS = request.observed_ms
            }
        } else {
            guard request.purpose == "row_viewport_scroll", request.action == "scroll",
                  case .pendingWheel = fence.status else { return }
            if successfulReturn, let inputEndMS {
                fence.status = .ready
                fence.pendingActionID = nil
                fence.lastInputEndMS = inputEndMS
                fence.latestSourceSequence = request.source_sequence
                fence.latestObservedMS = request.observed_ms
            } else {
                fence.status = .failed
                fence.pendingActionID = nil
            }
        }
        rowViewportPreparations[key] = fence
    }
    private func rowViewportActionIsPending(_ request: NativeProbe) -> Bool {
        guard let key = nativeRowViewportPreparationAttempt(for: request),
              let fence = rowViewportPreparations[key],
              fence.pendingActionID == request.request_id else { return false }
        if request.claimsRowViewportScrollPreparation {
            if case .pendingPreparation = fence.status { return true }
            return false
        }
        if case .pendingWheel = fence.status { return true }
        return false
    }
    mutating func admit(_ request: NativeProbe, now: UInt64, wall: UInt64) -> (NativeProbeTicket?, String) {
        guard request.valid, checkClock(wall: wall, uptime: now), let clock,
              request.surface == clock.surface, request.clock_domain == clock.domain else { return (nil, "context_unresolved") }
        guard request.stop_seq >= stopFloor else { return (nil, "stop_latched") }
        if request.stop_seq > stopFloor { clearRowRevisitAuthority() }
        guard !revoked.contains(request.permit.id) else { return (nil, "revoked") }
        if let invalid = menuValidity(request) { return (nil, invalid) }
        if let invalid = rowPopupValidity(request) { return (nil, invalid) }
        if let invalid = modalValidity(request) { return (nil, invalid) }
        if request.claimsRowRevisitNavigation,
           let invalid = rowRevisitValidity(request) { return (nil, invalid) }
        guard let deadline = clock.deadline(request.valid_until_ms), deadline > now, deadline - now <= 1500,
              (clock.deadline(request.observed_ms).map({ $0 <= now + 2 }) ?? (request.observed_ms <= clock.wall - clock.origin)),
              (clock.deadline(request.started_ms).map({ $0 <= now + 2 }) ?? (request.started_ms <= clock.wall - clock.origin)) else { return (nil, "expired") }
        guard intents[request.intent_id] == nil, intents.count < Self.limit,
              permits[request.permit.id] != nil || permits.count < Self.limit else { return (nil, "rejected") }
        let modalReadKey: NativeModalSourceRead?
        if request.claimsModal {
            guard let key = nativeModalSourceRead(request), modalSourceReads.count < 32,
                  !modalSourceReads.contains(key) else { return (nil, "rejected") }
            modalReadKey = key
        } else {
            modalReadKey = nil
        }
        let rowReadKey = request.action == "ax_set_selected_true"
            ? request.source_sequence : nil
        let rowScrollReadKey = request.claimsRowViewportScroll ? request.source_sequence : nil
        let rowViewportPreparationKey = nativeRowViewportPreparationAttempt(for: request)
        let rowPreparationKey = request.claimsRowViewportScrollPreparation
            ? rowViewportPreparationKey : nil
        if let rowViewportPreparationKey,
           var fence = rowViewportPreparations[rowViewportPreparationKey],
           (request.stop_seq != fence.preparation.stop_seq
               || request.guard_revision != fence.guardRevision) {
            // A Stop revision or higher stop sequence cannot be followed by a
            // retry that revives this attempt's earlier pointer preparation.
            fence.status = .failed
            fence.pendingActionID = nil
            rowViewportPreparations[rowViewportPreparationKey] = fence
            return (nil, "stop_latched")
        }
        if request.claimsRowViewportScrollPreparation {
            guard let rowPreparationKey,
                  rowViewportPreparations[rowPreparationKey] == nil,
                  rowViewportPreparations.count < Self.limit else { return (nil, "rejected") }
        }
        var pendingWheelFence: NativeRowViewportPreparationFence?
        if request.claimsRowViewportScroll && !request.claimsRowViewportScrollPreparation {
            guard let rowViewportPreparationKey,
                  let fence = rowViewportPreparations[rowViewportPreparationKey],
                  case .ready = fence.status,
                  fence.pendingActionID == nil,
                  fence.wheelsAdmitted < Self.rowViewportWheelLimit,
                  request.source_sequence > fence.latestSourceSequence,
                  request.observed_ms > fence.latestObservedMS,
                  fence.lastInputEndMS.map({ request.observed_ms > $0 }) == true,
                  nativeRowViewportPreparationIdentityMatches(fence.preparation, request) else {
                return (nil, "rejected")
            }
            pendingWheelFence = fence
        }
        if let old = permits[request.permit.id] {
            // Read-scoped authority is one action from one source read. A permit
            // cannot be refreshed into or out of that mode, even on the same id.
            guard old.action != "ax_set_selected_true", request.action != "ax_set_selected_true" else {
                return (nil, "rejected")
            }
            guard old.original_proof.continuity.kind == .notificationCovered,
                  request.original_proof.continuity.kind == .notificationCovered else { return (nil, "rejected") }
            guard old.task_id == request.task_id, old.task_revision == request.task_revision, old.root_epoch == request.root_epoch, old.attempt_id == request.attempt_id,
                  old.permit == request.permit, old.original_proof.sameInstance(request.original_proof),
                  old.dependencies == request.dependencies,
                  request.source_sequence >= old.source_sequence,
                request.current_proof.environment_revision >= old.current_proof.environment_revision else { return (nil, "rejected") }
        }
        if let rowReadKey, !consumeRowSelectionRead(rowReadKey) { return (nil, "rejected") }
        if let rowScrollReadKey, !consumeRowViewportScrollRead(rowScrollReadKey) { return (nil, "rejected") }
        if let rowPreparationKey {
            rowViewportPreparations[rowPreparationKey] = NativeRowViewportPreparationFence(preparation: request)
        }
        if var fence = pendingWheelFence, let rowViewportPreparationKey {
            fence.status = .pendingWheel
            fence.wheelsAdmitted += 1
            fence.pendingActionID = request.request_id
            rowViewportPreparations[rowViewportPreparationKey] = fence
        }
        if request.claimsRowRevisitNavigation {
            guard let attempt = nativeRowRevisitAttempt(request),
                  let sourceRead = nativeRowRevisitSourceRead(request),
                  let scope = request.current_proof.continuity.scope.rowRevisitNavigationScope else {
                return (nil, "context_unresolved")
            }
            rowRevisitSourceReads.insert(sourceRead)
            switch scope.transition {
            case .homeToAway:
                rowRevisitFences[attempt] = NativeRowRevisitFence(awayRequest: request,
                    phase: .awayPending, pendingRequest: request, inputEndMS: nil)
            case .awayToHome:
                guard var fence = rowRevisitFences[attempt],
                      case .awayCompleted = fence.phase else { return (nil, "context_unresolved") }
                fence.phase = .returnPending
                fence.pendingRequest = request
                rowRevisitFences[attempt] = fence
            }
        }
        if let modalReadKey { modalSourceReads.insert(modalReadKey) }
        stopFloor = request.stop_seq
        let ticket = NativeProbeTicket(request: request, deadline: deadline)
        intents[request.intent_id] = ticket; permits[request.permit.id] = request
        return (ticket, "eligible")
    }
    mutating func validity(_ ticket: NativeProbeTicket, now: UInt64, wall: UInt64) -> String? {
        guard checkClock(wall: wall, uptime: now) else { return "context_unresolved" }
        guard !revoked.contains(ticket.request.permit.id) else { return "revoked" }
        guard now < ticket.deadline else { return "expired" }
        guard intents[ticket.request.intent_id]?.request == ticket.request else { return "rejected" }
        if ticket.request.claimsRowViewportScroll, !rowViewportActionIsPending(ticket.request) {
            return "rejected"
        }
        if let invalid = menuValidity(ticket.request) { return invalid }
        if let invalid = rowPopupValidity(ticket.request) { return invalid }
        if let invalid = modalValidity(ticket.request) { return invalid }
        if ticket.request.claimsRowRevisitNavigation,
           !rowRevisitActionIsPending(ticket.request) { return "rejected" }
        return nil
    }
    mutating func stagedKeySubmission(_ request: NativeProbe, now: UInt64, wall: UInt64) -> (NativeProbeTicket?, String) {
        guard request.valid, request.action == "key_press", let ticket = intents[request.intent_id],
              ticket.request == request, !committed.contains(request.intent_id) else { return (nil, "rejected") }
        if let invalid = validity(ticket, now: now, wall: wall) { return (nil, invalid) }
        return (ticket, "eligible")
    }
    mutating func commit(_ ticket: NativeProbeTicket, now: UInt64, wall: UInt64) -> String? {
        if let invalid = validity(ticket, now: now, wall: wall) { return invalid }
        guard !committed.contains(ticket.request.intent_id) else { return "rejected" }
        if let scope = ticket.request.original_proof.menu_scope {
            switch scope {
            case .opener:
                guard menuAttempts.count < 32, menuOpenings.count < 8 else { return "rejected" }
                menuAttempts.insert(menuAttemptKey(ticket.request))
            case .item(_, let opening):
                guard var audit = menuOpenings[opening.intent_id], !audit.selected else { return "rejected" }
                audit.selected = true; menuOpenings[opening.intent_id] = audit
            }
        }
        if let scope = ticket.request.original_proof.row_popup_scope {
            switch scope {
            case .opener:
                let key = rowPopupAttemptKey(ticket.request)
                guard rowPopupAttempts.count < 32, rowPopupOpenings.count < 8,
                      !rowPopupAttempts.contains(key) else { return "rejected" }
                rowPopupAttempts.insert(key)
            case .item(_, let opening):
                guard var audit = rowPopupOpenings[opening.intent_id], !audit.selected else {
                    return "rejected"
                }
                audit.selected = true
                rowPopupOpenings[opening.intent_id] = audit
            }
        }
        if let scope = ticket.request.current_proof.modal_scope {
            switch scope {
            case .button:
                let key = modalAttemptKey(ticket.request, stage: "button")
                guard modalAttempts.count < 32, !modalAttempts.contains(key) else { return "rejected" }
                modalAttempts.insert(key)
            case .categoryOpener:
                let key = modalAttemptKey(ticket.request, stage: "category_open")
                guard modalAttempts.count < 32, modalOpenings.count < 8,
                      !modalAttempts.contains(key) else { return "rejected" }
                modalAttempts.insert(key)
            case .categoryChoice(_, let openedBy):
                guard var audit = modalOpenings[openedBy.intent_id], !audit.selected else { return "rejected" }
                audit.selected = true
                modalOpenings[openedBy.intent_id] = audit
            }
        }
        if ticket.request.claimsRowRevisitNavigation {
            guard let attempt = nativeRowRevisitAttempt(ticket.request),
                  var fence = rowRevisitFences[attempt],
                  fence.pendingRequest == ticket.request else { return "rejected" }
            switch fence.phase {
            case .awayPending:
                fence.phase = .awaySubmitted
            case .returnPending:
                fence.phase = .returnSubmitted
            default:
                return "rejected"
            }
            rowRevisitFences[attempt] = fence
        }
        committed.insert(ticket.request.intent_id)
        return nil
    }
    mutating func admitOwnedValue(
        _ request: NativeOwnedValueRequest,
        now: UInt64,
        wall: UInt64
    ) -> (NativeOwnedValueTicket?, String) {
        guard request.validIdentity,
              checkClock(wall: wall, uptime: now), let clock,
              request.surface == clock.surface,
              request.clock_domain == clock.domain else { return (nil, "context_unresolved") }
        guard request.stop_seq >= stopFloor else { return (nil, "stop_latched") }
        guard !revoked.contains(request.permit.id) else { return (nil, "revoked") }
        guard let deadline = clock.deadline(request.valid_until_ms), deadline > now,
              deadline - now <= 1_500,
              wall >= clock.origin,
              request.observed_ms <= wall - clock.origin,
              request.started_ms <= wall - clock.origin,
              request.valid_until_ms <= request.command_end_ms else { return (nil, "expired") }
        guard ownedValueIntents[request.intent_id] == nil,
              ownedValueIntents.count < Self.limit,
              ownedValuePermits[request.permit.id] != nil || ownedValuePermits.count < Self.limit else {
            return (nil, "rejected")
        }
        if let old = ownedValuePermits[request.permit.id] {
            guard old.task_id == request.task_id,
                  old.task_revision == request.task_revision,
                  old.root_epoch == request.root_epoch,
                  old.attempt_id == request.attempt_id,
                  old.permit == request.permit,
                  old.dependencies == request.dependencies,
                  old.scopeDigest == request.scopeDigest,
                  request.source_sequence >= old.source_sequence,
                  request.current_proof.environment_revision >= old.current_proof.environment_revision else {
                return (nil, "rejected")
            }
        }
        stopFloor = request.stop_seq
        let ticket = NativeOwnedValueTicket(request: request, deadline: deadline)
        ownedValueIntents[request.intent_id] = ticket
        ownedValuePermits[request.permit.id] = request
        return (ticket, "eligible")
    }
    mutating func ownedValueValidity(
        _ ticket: NativeOwnedValueTicket,
        now: UInt64,
        wall: UInt64
    ) -> String? {
        guard checkClock(wall: wall, uptime: now), let clock else { return "context_unresolved" }
        guard !revoked.contains(ticket.request.permit.id) else { return "revoked" }
        guard now < ticket.deadline,
              wall >= clock.origin,
              wall - clock.origin < ticket.request.valid_until_ms else { return "expired" }
        guard ownedValueIntents[ticket.request.intent_id] == ticket,
              !committedOwnedValues.contains(ticket.request.intent_id) else { return "rejected" }
        return nil
    }
    mutating func commitOwnedValue(
        _ ticket: NativeOwnedValueTicket,
        now: UInt64,
        wall: UInt64
    ) -> String? {
        if let invalid = ownedValueValidity(ticket, now: now, wall: wall) { return invalid }
        committedOwnedValues.insert(ticket.request.intent_id)
        return nil
    }

    mutating func admitOwnedFirstSave(
        _ request: NativeOwnedFirstSaveAuthorityRequest,
        now: UInt64,
        wall: UInt64
    ) -> (UInt64?, String) {
        guard request.validIdentity,
              checkClock(wall: wall, uptime: now), let clock,
              request.surface == clock.surface,
              request.clockDomain == clock.domain else { return (nil, "context_unresolved") }
        guard request.stopSequence >= stopFloor else { return (nil, "stop_latched") }
        guard !revoked.contains(request.permit.id) else { return (nil, "revoked") }
        guard let deadline = clock.deadline(request.validUntilMS), deadline > now,
              deadline - now <= 1_500, wall >= clock.origin,
              request.observedMS <= wall - clock.origin,
              request.issuedMS <= wall - clock.origin,
              wall - clock.origin <= request.latestStartMS,
              request.latestStartMS >= request.issuedMS,
              request.latestStartMS + request.durationMS <= request.validUntilMS else {
            return (nil, "expired")
        }
        guard ownedFirstSaveIntents.count < Self.limit,
              ownedFirstSaveGrants.count < Self.limit,
              ownedFirstSaveAttempts.count < Self.limit || ownedFirstSaveAttempts[request.attemptID] != nil,
              ownedFirstSaveIntents[request.intentID] == nil,
              !ownedFirstSaveGrants.contains(request.grantID) else { return (nil, "rejected") }
        guard !failedOwnedFirstSaveAttempts.contains(request.attemptID) else { return (nil, "rejected") }
        if let oldScope = ownedFirstSaveAttempts[request.attemptID], oldScope != request.scopeDigest {
            return (nil, "rejected")
        }
        let expectedStage = ownedFirstSaveNextStages[request.attemptID] ?? "edit_receiver"
        guard request.stage == expectedStage else { return (nil, "rejected") }
        if let old = ownedFirstSavePermits[request.permit.id] {
            guard old.taskID == request.taskID,
                  old.rootTaskID == request.rootTaskID,
                  old.taskRevision == request.taskRevision,
                  old.rootEpoch == request.rootEpoch,
                  old.attemptID == request.attemptID,
                  old.sessionEpoch == request.sessionEpoch,
                  old.registrationID == request.registrationID,
                  old.scopeDigest == request.scopeDigest,
                  old.permit == request.permit,
                  old.dependencies == request.dependencies else { return (nil, "rejected") }
        } else if ownedFirstSavePermits.count >= Self.limit {
            return (nil, "rejected")
        }
        stopFloor = request.stopSequence
        ownedFirstSaveIntents[request.intentID] = request
        ownedFirstSaveGrants.insert(request.grantID)
        ownedFirstSaveAttempts[request.attemptID] = request.scopeDigest
        ownedFirstSaveNextStages[request.attemptID] = expectedStage
        ownedFirstSavePermits[request.permit.id] = request
        return (deadline, "eligible")
    }

    mutating func ownedFirstSaveValidity(
        _ request: NativeOwnedFirstSaveAuthorityRequest,
        deadline: UInt64,
        now: UInt64,
        wall: UInt64
    ) -> String? {
        guard checkClock(wall: wall, uptime: now), let clock else { return "context_unresolved" }
        guard !revoked.contains(request.permit.id) else { return "revoked" }
        guard now < deadline, wall >= clock.origin,
              wall - clock.origin < request.validUntilMS else { return "expired" }
        guard ownedFirstSaveIntents[request.intentID] == request,
              ownedFirstSaveGrants.contains(request.grantID),
              !committedOwnedFirstSaves.contains(request.intentID) else { return "rejected" }
        return nil
    }

    mutating func commitOwnedFirstSave(
        _ request: NativeOwnedFirstSaveAuthorityRequest,
        deadline: UInt64,
        now: UInt64,
        wall: UInt64
    ) -> String? {
        if let invalid = ownedFirstSaveValidity(request, deadline: deadline, now: now, wall: wall) {
            return invalid
        }
        committedOwnedFirstSaves.insert(request.intentID)
        return nil
    }

    mutating func finishOwnedFirstSave(_ request: NativeOwnedFirstSaveAuthorityRequest, applied: Bool) {
        guard committedOwnedFirstSaves.contains(request.intentID),
              ownedFirstSaveIntents[request.intentID] == request else { return }
        guard applied else {
            failedOwnedFirstSaveAttempts.insert(request.attemptID)
            return
        }
        let next: String
        switch request.stage {
        case "edit_receiver": next = "open_save_panel"
        case "open_save_panel": next = "set_directory"
        case "set_directory": next = "set_filename"
        case "set_filename": next = "commit_save"
        case "commit_save": next = "complete"
        default:
            failedOwnedFirstSaveAttempts.insert(request.attemptID)
            return
        }
        ownedFirstSaveNextStages[request.attemptID] = next
    }

    func menuAttemptKey(_ request: NativeProbe) -> String {
        "\(request.task_id)\u{1f}\(request.task_revision)\u{1f}\(request.root_epoch)\u{1f}\(request.attempt_id ?? "")"
    }
    private func rowPopupAttemptKey(_ request: NativeProbe) -> String {
        "\(request.task_id)\u{1f}\(request.task_revision)\u{1f}\(request.root_epoch)\u{1f}\(request.guard_revision)\u{1f}\(request.attempt_id ?? "")"
    }
    private func modalAttemptKey(_ request: NativeProbe, stage: String) -> String {
        "\(request.task_id)\u{1f}\(request.task_revision)\u{1f}\(request.root_epoch)\u{1f}\(request.guard_revision)\u{1f}\(request.attempt_id ?? "")\u{1f}\(stage)"
    }
    func menuValidity(_ request: NativeProbe) -> String? {
        guard let scope = request.current_proof.menu_scope else {
            return menuAttempts.contains(menuAttemptKey(request)) ? "rejected" : nil
        }
        switch scope {
        case .opener:
            return menuAttempts.contains(menuAttemptKey(request)) ? "rejected" : nil
        case .item(let context, let reference):
            guard let audit = menuOpenings[reference.intent_id], !audit.selected,
                  audit.opening.attempt_id == reference.attempt_id, request.attempt_id == reference.attempt_id,
                  request.task_id == audit.opening.task_id, request.task_revision == audit.opening.task_revision,
                  request.root_epoch == audit.opening.root_epoch, request.guard_revision == audit.opening.guard_revision,
                  case .opener(let anchor, let ceiling) = audit.opening.current_proof.menu_scope,
                  anchor.sameIdentity(context.opener), request.source_sequence > audit.opening.source_sequence,
                  request.observed_ms > audit.returned_ms,
                  reference.attempt_deadline_ms == ceiling,
                  request.valid_until_ms <= ceiling, request.command_end_ms <= ceiling else { return "context_unresolved" }
            return nil
        }
    }
    mutating func recordMenuOpening(_ ticket: NativeProbeTicket, response: NativeSubmitResponse) -> Bool {
        guard case .opener = ticket.request.current_proof.menu_scope else { return true }
        guard response.submitted, response.outcome == "applied", let returned = response.returned_ms,
              committed.contains(ticket.request.intent_id), menuOpenings[ticket.request.intent_id] == nil,
              menuOpenings.count < 8, returned < ticket.request.current_proof.menu_scope!.attemptDeadline else { return false }
        menuOpenings[ticket.request.intent_id] = NativeMenuOpeningAudit(opening: ticket.request, returned_ms: returned)
        return true
    }
    private func rowPopupValidity(_ request: NativeProbe) -> String? {
        guard request.claimsRowPopupEdit else { return nil }
        guard let scope = request.current_proof.row_popup_scope else { return "context_unresolved" }
        switch scope {
        case .opener(_, let deadline):
            return rowPopupAttempts.contains(rowPopupAttemptKey(request)) ? "rejected"
                : request.attempt_id == nil || deadline <= request.observed_ms ? "context_unresolved" : nil
        case .item(let context, let opening):
            guard let audit = rowPopupOpenings[opening.intent_id], !audit.selected,
                  opening.attempt_id == request.attempt_id,
                  audit.opening.attempt_id == opening.attempt_id,
                  audit.opening.task_id == request.task_id,
                  audit.opening.task_revision == request.task_revision,
                  audit.opening.root_epoch == request.root_epoch,
                  audit.opening.guard_revision == request.guard_revision,
                  case .opener(let anchor, let ceiling) = audit.opening.current_proof.row_popup_scope,
                  anchor.sameIdentity(context.opener),
                  request.source_sequence > audit.opening.source_sequence,
                  request.observed_ms > audit.returned_ms,
                  opening.attempt_deadline_ms == ceiling,
                  request.valid_until_ms <= ceiling,
                  request.command_end_ms <= ceiling else { return "context_unresolved" }
            return nil
        }
    }
    private func modalValidity(_ request: NativeProbe) -> String? {
        guard request.claimsModal else { return nil }
        guard let scope = request.current_proof.modal_scope else { return "context_unresolved" }
        switch scope {
        case .button:
            return modalAttempts.contains(modalAttemptKey(request, stage: "button")) ? "rejected" : nil
        case .categoryOpener(_, let deadline):
            return modalAttempts.contains(modalAttemptKey(request, stage: "category_open"))
                ? "rejected" : request.attempt_id == nil || deadline <= request.observed_ms
                    ? "context_unresolved" : nil
        case .categoryChoice(let context, let opening):
            guard let audit = modalOpenings[opening.intent_id], !audit.selected,
                  opening.attempt_id == request.attempt_id,
                  audit.opening.attempt_id == opening.attempt_id,
                  audit.opening.task_id == request.task_id,
                  audit.opening.task_revision == request.task_revision,
                  audit.opening.root_epoch == request.root_epoch,
                  audit.opening.guard_revision == request.guard_revision,
                  case .categoryOpener(let anchor, let ceiling) = audit.opening.current_proof.modal_scope,
                  anchor.sameIdentity(context.opener),
                  request.source_sequence > audit.opening.source_sequence,
                  request.observed_ms > audit.returned_ms,
                  opening.attempt_deadline_ms == ceiling,
                  request.valid_until_ms <= ceiling,
                  request.command_end_ms <= ceiling else { return "context_unresolved" }
            return nil
        }
    }
    mutating func recordModalOpening(_ ticket: NativeProbeTicket,
                                     response: NativeSubmitResponse) -> Bool {
        guard case .categoryOpener(_, let deadline)? = ticket.request.current_proof.modal_scope else { return true }
        guard response.submitted, response.outcome == "applied", let returned = response.returned_ms,
              committed.contains(ticket.request.intent_id),
              modalOpenings[ticket.request.intent_id] == nil, modalOpenings.count < 8,
              modalAttempts.contains(modalAttemptKey(ticket.request, stage: "category_open")),
              returned < deadline else { return false }
        modalOpenings[ticket.request.intent_id] = NativeModalOpeningAudit(
            opening: ticket.request, returned_ms: returned)
        return true
    }
    mutating func recordRowPopupOpening(_ ticket: NativeProbeTicket,
                                        response: NativeSubmitResponse) -> Bool {
        guard case .opener = ticket.request.current_proof.row_popup_scope else { return true }
        guard response.submitted, response.outcome == "applied", let returned = response.returned_ms,
              committed.contains(ticket.request.intent_id),
              rowPopupOpenings[ticket.request.intent_id] == nil,
              rowPopupOpenings.count < 8,
              rowPopupAttempts.contains(rowPopupAttemptKey(ticket.request)),
              returned < ticket.request.current_proof.row_popup_scope!.attemptDeadline else { return false }
        rowPopupOpenings[ticket.request.intent_id] = NativeRowPopupOpeningAudit(
            opening: ticket.request, returned_ms: returned)
        return true
    }
}

private let nativeProbeOptionalKeys: Set<String> = [
    "value", "mouse", "scroll", "attempt_id", "key", "execution_domain", "purpose", "coordinate_space"
]

private func strictModalJSONBool(_ raw: Any?) -> Bool {
    guard let value = raw as? NSNumber else { return false }
    return CFGetTypeID(value) == CFBooleanGetTypeID()
}

private func strictModalFrame(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any], Set(value.keys) == ["x", "y", "width", "height"] else { return false }
    for key in ["x", "y", "width", "height"] {
        guard let number = value[key] as? NSNumber, CFGetTypeID(number) == CFNumberGetTypeID(),
              number.doubleValue.isFinite, abs(number.doubleValue) <= 100_000 else { return false }
    }
    return ((value["width"] as? NSNumber)?.doubleValue ?? 0) > 0
        && ((value["height"] as? NSNumber)?.doubleValue ?? 0) > 0
}

private func strictModalAllowedScopeFields(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any], let kind = value["kind"] as? String,
          let app = value["application"] as? String, !app.isEmpty,
          let modal = value["modal"] as? String, !modal.isEmpty,
          let control = value["control"] as? String, !control.isEmpty,
          strictModalJSONBool(value["no_unrelated_controls"]),
          (value["no_unrelated_controls"] as? Bool) == true else { return false }
    switch kind {
    case "dismiss_notice", "keep_preferences":
        return Set(value.keys) == ["kind", "application", "modal", "control", "background", "no_unrelated_controls"]
            && ["unchanged", "read_only"].contains(value["background"] as? String ?? "")
    case "set_reminder_category":
        return Set(value.keys) == ["kind", "application", "modal", "control", "desired", "no_unrelated_controls"]
            && value["desired"] is String
    default: return false
    }
}

private func strictModalFingerprint(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any], Set(value.keys) == NativeBindingFingerprint.keys,
          value["app"] is String, value["app_pid"] is NSNumber, value["window_id"] is String,
          value["ancestor_roles"] is [String], value["group"] is NSNull || value["group"] is String,
          value["role"] is String, value["subrole"] is NSNull || value["subrole"] is String,
          value["label"] is String, value["sibling_index"] is NSNumber,
          value["frame"] is [NSNumber],
          value["scroll_container"] is NSNull || value["scroll_container"] is String else { return false }
    return true
}

private func strictModalMenuAnchor(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any],
          Set(value.keys) == ["anchor_id", "anchor_revision", "allowed_scope", "source_session_id", "session_epoch",
              "process", "parent_window_id", "parent_window_frame", "sheet_window_id", "sheet_frame",
              "popup_fingerprint", "popup_frame", "verified_source_sequence", "verified_observed_ms", "continuity"],
          strictModalAllowedScopeFields(value["allowed_scope"]),
          let process = value["process"] as? [String: Any],
          Set(process.keys) == ["pid", "start_seconds", "start_micros"],
          strictModalFrame(value["parent_window_frame"]), strictModalFrame(value["sheet_frame"]),
          strictModalFingerprint(value["popup_fingerprint"]), strictModalFrame(value["popup_frame"]),
          value["anchor_id"] is String, value["anchor_revision"] is NSNumber,
          value["source_session_id"] is String, value["session_epoch"] is NSNumber,
          value["parent_window_id"] is String, value["sheet_window_id"] is String,
          value["verified_source_sequence"] is NSNumber, value["verified_observed_ms"] is NSNumber,
          value["continuity"] as? String == "observed_lifetime" else { return false }
    return true
}

private func strictModalMenuContext(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any],
          Set(value.keys) == ["context_id", "opener", "source_session_id", "menu_instance_ref", "menu_fingerprint",
              "menu_frame", "drawing_window", "items", "verified_source_sequence", "verified_observed_ms"],
          strictModalMenuAnchor(value["opener"]), strictModalFingerprint(value["menu_fingerprint"]),
          strictModalFrame(value["menu_frame"]),
          let drawing = value["drawing_window"] as? [String: Any],
          Set(drawing.keys) == ["window_id", "owner_pid", "layer", "frame"],
          strictModalFrame(drawing["frame"]),
          let items = value["items"] as? [[String: Any]], (1...8).contains(items.count),
          value["context_id"] is String, value["source_session_id"] is String,
          value["menu_instance_ref"] is String,
          value["verified_source_sequence"] is NSNumber,
          value["verified_observed_ms"] is NSNumber else { return false }
    return items.allSatisfy { item in
        Set(item.keys) == ["instance_ref", "fingerprint", "label", "frame", "direct_child", "enabled", "in_view"]
            && item["instance_ref"] is String && strictModalFingerprint(item["fingerprint"])
            && item["label"] is String && strictModalFrame(item["frame"])
            && strictModalJSONBool(item["direct_child"]) && strictModalJSONBool(item["enabled"])
            && strictModalJSONBool(item["in_view"])
    }
}

private func strictNativeModalBindingScopeFields(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any], let kind = value["kind"] as? String else { return false }
    switch kind {
    case "button": return Set(value.keys) == ["kind"]
    case "category_opener":
        return Set(value.keys) == ["kind", "anchor", "attempt_deadline_ms"]
            && strictModalMenuAnchor(value["anchor"]) && value["attempt_deadline_ms"] is NSNumber
    case "category_choice":
        guard Set(value.keys) == ["kind", "context", "opened_by"],
              strictModalMenuContext(value["context"]),
              let opening = value["opened_by"] as? [String: Any],
              Set(opening.keys) == ["attempt_id", "intent_id", "attempt_deadline_ms"] else { return false }
        return opening["attempt_id"] is String && opening["intent_id"] is String
            && opening["attempt_deadline_ms"] is NSNumber
    default: return false
    }
}

private func strictNativeModalParentActivationBindingScopeFields(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any],
          Set(value.keys) == ["kind", "allowed_scope", "parent_window_id"],
          value["kind"] as? String == "modal_parent_activation_v1",
          strictModalAllowedScopeFields(value["allowed_scope"]),
          let parentWindowID = value["parent_window_id"] as? String,
          parentWindowID.hasPrefix("window-"),
          let number = UInt32(parentWindowID.dropFirst("window-".count)), number > 0,
          parentWindowID == "window-\(number)" else { return false }
    return true
}

private func strictNativeRowRevisitNavigationBindingScopeFields(_ raw: Any?) -> Bool {
    guard let value = raw as? [String: Any],
          Set(value.keys) == ["kind", "scope"],
          value["kind"] as? String == "row_revisit_navigation_v1",
          let scope = value["scope"] as? [String: Any],
          Set(scope.keys) == ["profile_id", "target", "transition"],
          let profile = scope["profile_id"] as? String,
          ["list01-saved-views-en-v1", "list01-saved-views-zh-v1"].contains(profile),
          let transition = scope["transition"] as? String,
          ["home_to_away", "away_to_home"].contains(transition),
          strictNativeRowTargetSpecFields(scope["target"]) else { return false }
    return true
}

private func strictNativeSourceProofFields(_ raw: Any?) -> Bool {
    guard let proof = raw as? [String: Any],
          Set(proof.keys).isSuperset(of: NativeSourceProof.keys),
          Set(proof.keys).isSubset(of: NativeSourceProof.keys.union(["menu_scope", "focus_scope", "row_popup_scope", "modal_scope"])),
          let fp = proof["fingerprint"] as? [String: Any], Set(fp.keys) == NativeBindingFingerprint.keys,
          let continuity = proof["continuity"] as? [String: Any], strictBindingContinuityFields(continuity),
          let frame = proof["display_frame"] as? [String: Any],
          Set(frame.keys) == ["x", "y", "width", "height"],
          let bindingScope = continuity["scope"] as? [String: Any],
          let bindingScopeKind = bindingScope["kind"] as? String else { return false }
    if let scope = proof["menu_scope"], !strictMenuScopeFields(scope) { return false }
    if let scope = proof["focus_scope"], !strictFocusScopeFields(scope) { return false }
    if let scope = proof["modal_scope"], !(scope is NSNull) && !strictNativeModalBindingScopeFields(scope) { return false }
    if bindingScopeKind == "row_popup_edit" {
        guard proof["menu_scope"] == nil, proof["focus_scope"] == nil,
              let rowPopup = proof["row_popup_scope"], !(rowPopup is NSNull),
              strictRowPopupScopeFields(rowPopup) else { return false }
    } else if let rowPopup = proof["row_popup_scope"], !(rowPopup is NSNull) {
        return false
    }
    if bindingScopeKind == "modal_v1" {
        guard Set(bindingScope.keys) == ["kind", "allowed_scope"],
              strictModalAllowedScopeFields(bindingScope["allowed_scope"]),
              proof["menu_scope"] == nil || proof["menu_scope"] is NSNull,
              proof["focus_scope"] == nil || proof["focus_scope"] is NSNull,
              proof["row_popup_scope"] == nil || proof["row_popup_scope"] is NSNull,
              let modalScope = proof["modal_scope"], !(modalScope is NSNull),
              strictNativeModalBindingScopeFields(modalScope) else { return false }
    } else if bindingScopeKind == "modal_parent_activation_v1" {
        guard strictNativeModalParentActivationBindingScopeFields(bindingScope),
              proof["menu_scope"] == nil || proof["menu_scope"] is NSNull,
              proof["focus_scope"] == nil || proof["focus_scope"] is NSNull,
              proof["row_popup_scope"] == nil || proof["row_popup_scope"] is NSNull,
              proof["modal_scope"] == nil || proof["modal_scope"] is NSNull else { return false }
    } else if bindingScopeKind == "row_revisit_navigation_v1" {
        guard strictNativeRowRevisitNavigationBindingScopeFields(bindingScope),
              proof["menu_scope"] == nil || proof["menu_scope"] is NSNull,
              proof["focus_scope"] == nil || proof["focus_scope"] is NSNull,
              proof["row_popup_scope"] == nil || proof["row_popup_scope"] is NSNull,
              proof["modal_scope"] == nil || proof["modal_scope"] is NSNull else { return false }
    } else if let modalScope = proof["modal_scope"], !(modalScope is NSNull) {
        return false
    }
    return true
}

func strictProbeFields(_ raw: [String: Any]) -> Bool {
    let fields = Set(raw.keys)
    let proofEnvelopeKeys: Set<String> = ["original_proof", "current_proof", "row_popup_proof", "row_selection_proof", "row_revisit_proof",
        "modal_proof", "modal_parent_activation_proof"]
    let baseKeys = NativeProbe.keys.subtracting(proofEnvelopeKeys)
    let compactPopupProof = raw["row_popup_proof"]
    let compactRowSelectionProof = raw["row_selection_proof"]
    let compactRowRevisitProof = raw["row_revisit_proof"]
    let compactModalProof = raw["modal_proof"]
    let compactModalParentActivationProof = raw["modal_parent_activation_proof"]
    let purpose = raw["purpose"] as? String
    let action = raw["action"] as? String
    let modalPurpose = ["modal_button", "modal_category_open", "modal_category_choice"].contains(purpose ?? "")
    let modalActionMatchesPurpose = (purpose == "modal_button" && action == "ax_press")
        || (purpose == "modal_category_open" && action == "ax_show_menu")
        || (purpose == "modal_category_choice" && action == "ax_menu_press")
    let rowPopupPurpose = purpose == "row_popup_edit_open" || purpose == "row_popup_edit_choice"
    let rowPopupActionMatchesPurpose = (purpose == "row_popup_edit_open" && action == "ax_show_menu")
        || (purpose == "row_popup_edit_choice" && action == "ax_menu_press")
    let rowSelectionClaim = purpose == "row_selection" || action == "ax_set_selected_true"
    let allowedFields: Set<String>
    if compactRowRevisitProof != nil {
        guard purpose == "row_revisit_navigation", action == "ax_press",
              let attemptID = raw["attempt_id"] as? String, nativeID(attemptID),
              compactPopupProof == nil, compactRowSelectionProof == nil, compactModalProof == nil,
              compactModalParentActivationProof == nil,
              raw["original_proof"] == nil, raw["current_proof"] == nil,
              raw["execution_domain"] == nil, raw["coordinate_space"] == nil,
              raw["value"] == nil, raw["mouse"] == nil, raw["scroll"] == nil, raw["key"] == nil,
              let x = raw["x"] as? NSNumber, CFGetTypeID(x) == CFNumberGetTypeID(), x.doubleValue == 0,
              let y = raw["y"] as? NSNumber, CFGetTypeID(y) == CFNumberGetTypeID(), y.doubleValue == 0 else {
            return false
        }
        allowedFields = baseKeys.union(["row_revisit_proof"]).union(nativeProbeOptionalKeys)
        guard fields.isSuperset(of: baseKeys.union(["row_revisit_proof"])),
              strictNativeSourceProofFields(compactRowRevisitProof),
              let proof = compactRowRevisitProof as? [String: Any],
              let continuity = proof["continuity"] as? [String: Any],
              let proofScope = continuity["scope"] as? [String: Any],
              proofScope["kind"] as? String == "row_revisit_navigation_v1",
              let witness = raw["context_witness"] as? [String: Any],
              witness["scope"] as? String == "row_revisit_navigation_v1" else { return false }
    } else if compactModalParentActivationProof != nil {
        guard purpose == "window_activation", action == "activate_window",
              let attemptID = raw["attempt_id"] as? String, nativeID(attemptID),
              compactPopupProof == nil, compactRowSelectionProof == nil, compactModalProof == nil,
              raw["original_proof"] == nil, raw["current_proof"] == nil,
              raw["execution_domain"] == nil, raw["coordinate_space"] == nil,
              raw["value"] == nil, raw["mouse"] == nil, raw["scroll"] == nil, raw["key"] == nil else {
            return false
        }
        allowedFields = baseKeys.union(["modal_parent_activation_proof"]).union(nativeProbeOptionalKeys)
        guard fields.isSuperset(of: baseKeys.union(["modal_parent_activation_proof"])),
              strictNativeSourceProofFields(compactModalParentActivationProof),
              let proof = compactModalParentActivationProof as? [String: Any],
              let continuity = proof["continuity"] as? [String: Any],
              let proofScope = continuity["scope"] as? [String: Any],
              proofScope["kind"] as? String == "modal_parent_activation_v1",
              let witness = raw["context_witness"] as? [String: Any],
              witness["scope"] as? String == "modal_parent_activation_v1" else { return false }
    } else if modalPurpose || compactModalProof != nil {
        guard modalPurpose, compactModalProof != nil, modalActionMatchesPurpose,
              compactPopupProof == nil, compactRowSelectionProof == nil,
              raw["original_proof"] == nil, raw["current_proof"] == nil,
              raw["execution_domain"] == nil, raw["coordinate_space"] == nil,
              raw["value"] == nil, raw["mouse"] == nil, raw["scroll"] == nil, raw["key"] == nil else {
            return false
        }
        allowedFields = baseKeys.union(["modal_proof"]).union(nativeProbeOptionalKeys)
        guard fields.isSuperset(of: baseKeys.union(["modal_proof"])),
              strictNativeSourceProofFields(compactModalProof),
              let proof = compactModalProof as? [String: Any],
              let continuity = proof["continuity"] as? [String: Any],
              let proofScope = continuity["scope"] as? [String: Any],
              proofScope["kind"] as? String == "modal_v1",
              let witness = raw["context_witness"] as? [String: Any],
              witness["scope"] as? String == "modal_sheet_v1" else { return false }
    } else if rowPopupPurpose || compactPopupProof != nil {
        guard rowPopupPurpose, compactPopupProof != nil, !rowSelectionClaim,
              compactRowSelectionProof == nil, compactModalProof == nil,
              raw["original_proof"] == nil, raw["current_proof"] == nil,
              rowPopupActionMatchesPurpose else {
            return false
        }
        allowedFields = baseKeys.union(["row_popup_proof"]).union(nativeProbeOptionalKeys)
        guard fields.isSuperset(of: baseKeys.union(["row_popup_proof"])),
              strictNativeSourceProofFields(compactPopupProof),
              let proof = compactPopupProof as? [String: Any],
              let continuity = proof["continuity"] as? [String: Any],
              let proofScope = continuity["scope"] as? [String: Any],
              proofScope["kind"] as? String == "row_popup_edit" else { return false }
    } else if rowSelectionClaim || compactRowSelectionProof != nil {
        guard purpose == "row_selection", action == "ax_set_selected_true",
              compactRowSelectionProof != nil, compactPopupProof == nil, compactModalProof == nil,
              raw["original_proof"] == nil, raw["current_proof"] == nil,
              raw["execution_domain"] == nil, raw["coordinate_space"] == nil,
              raw["value"] == nil, raw["mouse"] == nil, raw["scroll"] == nil, raw["key"] == nil else {
            return false
        }
        allowedFields = baseKeys.union(["row_selection_proof"]).union(nativeProbeOptionalKeys)
        guard fields.isSuperset(of: baseKeys.union(["row_selection_proof"])),
              strictNativeSourceProofFields(compactRowSelectionProof),
              let proof = compactRowSelectionProof as? [String: Any],
              let continuity = proof["continuity"] as? [String: Any],
              let proofScope = continuity["scope"] as? [String: Any],
              proofScope["kind"] as? String == "table_viewport",
              (proofScope["visible_rows_complete"] as? Bool) == true,
              (proofScope["columns_complete"] as? Bool) == true,
              proof["menu_scope"] == nil || proof["menu_scope"] is NSNull,
              proof["focus_scope"] == nil || proof["focus_scope"] is NSNull,
              proof["row_popup_scope"] == nil || proof["row_popup_scope"] is NSNull,
              let witness = raw["context_witness"] as? [String: Any],
              witness["scope"] as? String == "table_viewport_v1" else { return false }
    } else {
        guard compactPopupProof == nil, compactRowSelectionProof == nil, compactRowRevisitProof == nil, compactModalProof == nil,
              compactModalParentActivationProof == nil else { return false }
        let genericRequiredKeys = NativeProbe.keys.subtracting([
            "row_popup_proof", "row_selection_proof", "row_revisit_proof", "modal_proof", "modal_parent_activation_proof",
        ])
        allowedFields = genericRequiredKeys.union(nativeProbeOptionalKeys)
        guard fields.isSuperset(of: genericRequiredKeys),
              strictNativeSourceProofFields(raw["original_proof"]),
              strictNativeSourceProofFields(raw["current_proof"]) else { return false }
    }
    guard let encoded = try? JSONSerialization.data(withJSONObject: raw), encoded.count <= 8192,
        fields.isSubset(of: allowedFields),
        let permit = raw["permit"] as? [String: Any], Set(permit.keys) == ["id", "generation"],
        let surface = raw["surface"] as? [String: Any], Set(surface.keys) == ["id", "epoch"],
        strictNativeDeviceContextWitnessFields(raw["context_witness"]) else { return false }
    if let domain = raw["execution_domain"], !(domain is String) { return false }
    if let purpose = raw["purpose"], !(purpose is String) { return false }
    if let space = raw["coordinate_space"], !(space is String) { return false }
    if !modalPurpose && compactModalProof == nil && compactModalParentActivationProof == nil
        && compactRowRevisitProof == nil
        && !rowPopupPurpose && compactPopupProof == nil && !rowSelectionClaim && compactRowSelectionProof == nil {
        for key in ["original_proof", "current_proof"] {
            guard let proof = raw[key] as? [String: Any], Set(proof.keys).isSuperset(of: NativeSourceProof.keys), Set(proof.keys).isSubset(of: NativeSourceProof.keys.union(["menu_scope", "focus_scope", "row_popup_scope", "modal_scope"])),
                  let fp = proof["fingerprint"] as? [String: Any], Set(fp.keys) == NativeBindingFingerprint.keys,
                  let continuity = proof["continuity"] as? [String: Any], strictBindingContinuityFields(continuity),
                  let frame = proof["display_frame"] as? [String: Any], Set(frame.keys) == ["x", "y", "width", "height"] else { return false }
            if let scope = proof["menu_scope"], !strictMenuScopeFields(scope) { return false }
            if let scope = proof["focus_scope"], !strictFocusScopeFields(scope) { return false }
            if let scope = proof["row_popup_scope"], !(scope is NSNull) && !strictRowPopupScopeFields(scope) { return false }
            if let scope = proof["modal_scope"], !(scope is NSNull) && !strictNativeModalBindingScopeFields(scope) { return false }
        }
    }
    if let scroll = raw["scroll"] {
        guard let scroll = scroll as? [String: Any], Set(scroll.keys) == ["dx", "dy"] else { return false }
    }
    if let mouse = raw["mouse"] {
        guard let mouse = mouse as? [String: Any], Set(mouse.keys) == ["button", "modifiers"],
              let modifiers = mouse["modifiers"] as? [String: Any], Set(modifiers.keys) == ["shift", "control", "option", "command"] else { return false }
    }
    if let key = raw["key"] {
        guard let key = key as? [String: Any], Set(key.keys) == ["name", "modifiers"],
              let modifiers = key["modifiers"] as? [String: Any], Set(modifiers.keys) == ["shift", "control", "option", "command"] else { return false }
    }
    return true
}

func strictBindingContinuityFields(_ raw: [String: Any]) -> Bool {
    guard Set(raw.keys) == NativeBindingContinuityProof.keys,
          let kind = raw["kind"] as? String,
          let sequence = raw["source_sequence"] as? UInt64, sequence > 0,
          let digest = raw["context_digest"] as? String, nativeBindingContextDigest(digest),
          let scope = raw["scope"] as? [String: Any], let scopeKind = scope["kind"] as? String else { return false }
    switch scopeKind {
    case "whole_structure":
        return Set(scope.keys) == ["kind"] && ["notification_covered", "read_scoped"].contains(kind)
    case "table_viewport":
        guard Set(scope.keys) == ["kind", "table_instance_ref", "scroll_container_instance_ref", "viewport_frame", "visible_rows_complete", "columns_complete"],
              let table = scope["table_instance_ref"] as? String, nativeID(table),
              let container = scope["scroll_container_instance_ref"] as? String, nativeID(container),
              let frame = scope["viewport_frame"] as? [String: Any],
              Set(frame.keys) == ["x", "y", "width", "height"],
              let x = frame["x"] as? Double, let y = frame["y"] as? Double,
              let width = frame["width"] as? Double, let height = frame["height"] as? Double,
              [x, y, width, height].allSatisfy({ $0.isFinite && abs($0) <= 100_000 }),
              width > 0, height > 0,
              scope["visible_rows_complete"] is Bool, scope["columns_complete"] is Bool else { return false }
        return ["notification_covered", "read_scoped"].contains(kind)
    case "table_viewport_scroll":
        guard Set(scope.keys) == ["kind", "table_instance_ref", "scroll_container_instance_ref",
                "viewport_frame", "visible_rows_complete", "columns_complete", "target"],
              let table = scope["table_instance_ref"] as? String, nativeID(table),
              let container = scope["scroll_container_instance_ref"] as? String, nativeID(container),
              table != container,
              let frame = scope["viewport_frame"] as? [String: Any],
              Set(frame.keys) == ["x", "y", "width", "height"],
              let x = frame["x"] as? Double, let y = frame["y"] as? Double,
              let width = frame["width"] as? Double, let height = frame["height"] as? Double,
              [x, y, width, height].allSatisfy({ $0.isFinite && abs($0) <= 100_000 }),
              width > 0, height > 0,
              (scope["visible_rows_complete"] as? Bool) == true,
              (scope["columns_complete"] as? Bool) == true,
              strictNativeRowTargetSpecFields(scope["target"]) else { return false }
        return ["notification_covered", "read_scoped"].contains(kind)
    case "window_root":
        guard Set(scope.keys) == ["kind", "table_scope"],
              strictNativeRowTableScopeFields(scope["table_scope"]) else { return false }
        return ["notification_covered", "read_scoped"].contains(kind)
    case "background_ax":
        guard Set(scope.keys) == ["kind", "target_context_hash"],
              let targetContextHash = scope["target_context_hash"] as? String,
              nativeTargetContextHash(targetContextHash) else { return false }
        return ["notification_covered", "read_scoped"].contains(kind)
    case "row_popup_edit":
        guard kind == "read_scoped", strictNativeRowPopupEditScopeFields(scope) else { return false }
        return true
    case "modal_v1":
        guard Set(scope.keys) == ["kind", "allowed_scope"],
              strictModalAllowedScopeFields(scope["allowed_scope"]) else { return false }
        return ["notification_covered", "read_scoped"].contains(kind)
    case "modal_parent_activation_v1":
        guard kind == "read_scoped",
              strictNativeModalParentActivationBindingScopeFields(scope) else { return false }
        return true
    case "row_revisit_navigation_v1":
        guard kind == "read_scoped",
              strictNativeRowRevisitNavigationBindingScopeFields(scope) else { return false }
        return true
    default:
        return false
    }
}
