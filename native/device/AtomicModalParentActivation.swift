import AppKit
import ApplicationServices

/// Activates exactly one configured normal parent window while the fixture is
/// inactive and its registered sheet remains attached. The sheet and its
/// controls are never submitted as input targets.
func atomicModalParentActivation(_ ticket: NativeProbeTicket, state: GuardState) -> NativeSubmitResponse {
    let request = ticket.request
    func refusal(_ reason: String, outcome: String = "context_unresolved") -> NativeSubmitResponse {
        NativeSubmitResponse(session_epoch: state.epoch, request_id: request.request_id,
            outcome: outcome, reason: reason)
    }

    guard request.valid, request.validModalParentActivationRequest,
          request.action == "activate_window", request.purpose == "window_activation",
          request.original_proof.modal_scope == nil, request.current_proof.modal_scope == nil,
          AXIsProcessTrusted() else {
        return refusal("modal parent activation proof or accessibility permission unavailable",
            outcome: request.valid ? "context_unresolved" : "rejected")
    }
    if let invalid = state.probeValidity(ticket) {
        return refusal("modal parent activation intent is \(invalid)", outcome: invalid)
    }
    let started = monotonicMS()
    let (localDeadline, overflow) = started.addingReportingOverflow(150)
    guard !overflow else { return refusal("modal parent activation deadline overflowed", outcome: "expired") }
    let activationDeadline = min(ticket.deadline, localDeadline)
    guard let pin = state.trustedModalParentActivationExecutionPin(for: request),
          let expected = request.context_witness.modalParentActivation,
          let reader = NativeModalParentActivationReader(expected: expected, pin: pin,
              deadlineMS: activationDeadline),
          let first = reader.read(),
          let stable = reader.revalidate(first),
          stable.context == expected,
          stable.processStamp == pin.processStamp else {
        return refusal("inactive parent, attached sheet or foreign-focus census could not be independently rebound")
    }

    var commitTarget: AXUIElement?
    return state.commitPress(ticket, deadlineMS: activationDeadline,
        preCommitRevalidate: {
            guard let latest = reader.revalidate(stable),
                  latest.context == stable.context,
                  latest.processStamp == pin.processStamp,
                  CFEqual(latest.parent, stable.parent) else {
                return "configured modal parent or attached sheet changed immediately before activation"
            }
            var names: CFArray?
            let now = monotonicMS()
            guard now < activationDeadline,
                  AXUIElementSetMessagingTimeout(latest.parent,
                    Float(min(25, activationDeadline - now)) / 1000) == .success,
                  AXUIElementCopyActionNames(latest.parent, &names) == .success,
                  let actions = names as? [String], actions.count <= 16,
                  actions.contains(kAXRaiseAction as String),
                  monotonicMS() < activationDeadline else {
                return "exact configured parent AXRaise action is unavailable before commit"
            }
            commitTarget = latest.parent
            return nil
        }) {
            let now = monotonicMS()
            guard let commitTarget, now < activationDeadline,
                  AXUIElementSetMessagingTimeout(commitTarget,
                    Float(min(25, activationDeadline - now)) / 1000) == .success,
                  monotonicMS() < activationDeadline else { return false }
            return AXUIElementPerformAction(commitTarget, kAXRaiseAction as CFString) == .success
        }
}
