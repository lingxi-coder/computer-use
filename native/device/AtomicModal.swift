import AppKit
import ApplicationServices

/// MODAL input uses a dedicated value-only witness and an independent fresh
/// AX read. It never falls through the generic window/sheet or menu path.
func atomicModalAction(_ ticket: NativeProbeTicket, state: GuardState) -> NativeSubmitResponse {
    let request = ticket.request
    func refusal(_ reason: String, outcome: String = "context_unresolved") -> NativeSubmitResponse {
        NativeSubmitResponse(session_epoch: state.epoch, request_id: request.request_id,
            outcome: outcome, reason: reason)
    }

    guard request.valid, request.validModalContextRequest,
          ["modal_button", "modal_category_open", "modal_category_choice"].contains(request.purpose ?? ""),
          AXIsProcessTrusted() else {
        return refusal("MODAL proof or accessibility permission unavailable",
            outcome: request.valid ? "context_unresolved" : "rejected")
    }
    if let invalid = state.probeValidity(ticket) {
        return refusal("MODAL intent is \(invalid)", outcome: invalid)
    }
    guard let pin = state.trustedModalExecutionPin(for: request),
          let reader = NativeModalContextReader(request: request, deadline: ticket.deadline, pin: pin),
          let first = reader.read(),
          let stable = reader.revalidate(first),
          stable.processStamp == pin.processStamp,
          stable.context == request.context_witness.modalSheet,
          let allowed = request.current_proof.continuity.scope.modalAllowedScope,
          request.context_witness.modalSheet?.targetFingerprint(for: request.action, allowed: allowed) != nil,
          let action = nativeModalAXAction(purpose: request.purpose, action: request.action,
              stage: stable.context.stage) else {
        return refusal("exact focused modal sheet, control or menu item could not be independently rebound")
    }

    var commitTarget: AXUIElement?
    let response = state.commitPress(ticket, deadlineMS: ticket.deadline,
        preCommitRevalidate: {
            guard let latest = reader.revalidate(stable),
                  latest.processStamp == pin.processStamp,
                  latest.context == stable.context,
                  CFEqual(latest.inputTarget, stable.inputTarget) else {
                return "focused modal, popup or direct menu choice changed immediately before input"
            }
            let now = monotonicMS()
            guard now < ticket.deadline,
                  AXUIElementSetMessagingTimeout(latest.inputTarget,
                    Float(min(25, ticket.deadline - now)) / 1000) == .success,
                  monotonicMS() < ticket.deadline else {
                return "modal AX action timeout could not be set before commit"
            }
            commitTarget = latest.inputTarget
            return nil
        }) {
            guard let commitTarget, monotonicMS() < ticket.deadline else { return false }
            return AXUIElementPerformAction(commitTarget, action) == .success
        }

    var finalized = state.finalizeInputReceipt(ticket, response: response)
    if request.purpose == "modal_category_open", finalized.outcome == "applied",
       !state.recordModalOpening(ticket, response: finalized) {
        finalized.outcome = "unknown"
        finalized.reason = "modal opening audit unavailable after input; do not replay"
    }
    return finalized
}

func nativeModalAXAction(purpose: String?, action: String,
                         stage: NativeDeviceContextModalStage) -> CFString? {
    switch (purpose, action, stage) {
    case ("modal_button", "ax_press", .button): kAXPressAction as CFString
    case ("modal_category_open", "ax_show_menu", .categoryOpener): kAXShowMenuAction as CFString
    case ("modal_category_choice", "ax_menu_press", .categoryChoice): kAXPressAction as CFString
    default: nil
    }
}
