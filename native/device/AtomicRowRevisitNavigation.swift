import AppKit
import ApplicationServices

/// Performs the single LIST-01 page-radio AXPress after a fresh bounded
/// direct-child census. Away→Home is admitted only through the completed-Away
/// fence in NativeAuthorityLedger.
func atomicRowRevisitNavigation(_ ticket: NativeProbeTicket,
                                state: GuardState) -> NativeSubmitResponse {
    let request = ticket.request
    func refusal(_ reason: String, outcome: String = "context_unresolved") -> NativeSubmitResponse {
        let response = NativeSubmitResponse(session_epoch: state.epoch,
            request_id: request.request_id, outcome: outcome, reason: reason)
        return state.finalizeInputReceipt(ticket, response: response)
    }

    guard request.valid, request.validRowRevisitNavigationRequest,
          request.purpose == "row_revisit_navigation", request.action == "ax_press",
          request.x == 0, request.y == 0, AXIsProcessTrusted() else {
        return refusal("LIST-01 navigation proof or accessibility permission unavailable",
            outcome: request.valid ? "context_unresolved" : "rejected")
    }
    if let invalid = state.probeValidity(ticket) {
        return refusal("LIST-01 navigation intent is \(invalid)", outcome: invalid)
    }

    let started = monotonicMS()
    let (localDeadline, overflow) = started.addingReportingOverflow(1_400)
    guard !overflow else { return refusal("LIST-01 navigation deadline overflowed", outcome: "expired") }
    let deadline = min(ticket.deadline, localDeadline)
    guard let pin = state.trustedRowRevisitNavigationExecutionPin(for: request),
          let expected = request.context_witness.rowRevisitNavigation,
          let reader = NativeRowRevisitNavigationReader(request: request, pin: pin,
              deadlineMS: deadline),
          let first = reader.read(),
          monotonicMS() < deadline,
          let second = reader.read(),
          first.sameWorkerGraph(as: second),
          monotonicMS() < deadline else {
        return refusal("exact active LIST-01 window and direct page-radio census could not be rebound")
    }

    var finalSnapshot: NativeRowRevisitNavigationSnapshot?
    let response = state.commitPress(ticket, deadlineMS: deadline,
        preCommitRevalidate: {
            guard let latest = reader.revalidate(second),
                  latest.sameWorkerGraph(as: second),
                  latest.context.transition == expected.transition,
                  let targetFact = latest.context.target,
                  targetFact == expected.target,
                  reader.pressActionIsAvailable(on: latest.target),
                  monotonicMS() < deadline else {
                return "LIST-01 window, page pair or destination AXPress changed before commit"
            }
            let now = monotonicMS()
            guard now < deadline,
                  AXUIElementSetMessagingTimeout(latest.target,
                    Float(min(25, deadline - now)) / 1000) == .success,
                  monotonicMS() < deadline else {
                return "LIST-01 destination AX timeout could not be set before commit"
            }
            finalSnapshot = latest
            return nil
        }) {
            guard let latest = finalSnapshot, monotonicMS() < deadline else { return false }
            let now = monotonicMS()
            guard now < deadline,
                  AXUIElementSetMessagingTimeout(latest.target,
                    Float(min(25, deadline - now)) / 1000) == .success,
                  monotonicMS() < deadline else { return false }
            return AXUIElementPerformAction(latest.target, kAXPressAction as CFString) == .success
        }
    return state.finalizeInputReceipt(ticket, response: response)
}
