import AppKit
import ApplicationServices

/// LIST-04's row Status editor is a private native route. It deliberately does
/// not enter the generic menu opener/selection path: the complete selected-row
/// census and the row-bound popup/menu identities are re-read on this worker.
func atomicRowPopupEdit(_ ticket: NativeProbeTicket, state: GuardState) -> NativeSubmitResponse {
    let request = ticket.request
    func refusal(_ reason: String, outcome: String = "context_unresolved") -> NativeSubmitResponse {
        NativeSubmitResponse(session_epoch: state.epoch, request_id: request.request_id,
            outcome: outcome, reason: reason)
    }

    guard request.valid, request.validRowPopupContextRequest,
          request.purpose == "row_popup_edit_open" || request.purpose == "row_popup_edit_choice",
          AXIsProcessTrusted() else {
        return refusal("LIST-04 row popup request or accessibility permission unavailable",
            outcome: request.valid ? "context_unresolved" : "rejected")
    }
    if let invalid = state.probeValidity(ticket) { return refusal("row popup intent is \(invalid)", outcome: invalid) }
    guard let reader = NativeRowPopupReader(request: request, deadline: ticket.deadline),
          let initial = reader.read(), let stable = reader.revalidate(initial) else {
        return refusal("row popup or selected Record row changed during independent native reads")
    }

    switch (request.purpose, request.action, stable.context.stage) {
    case ("row_popup_edit_open", "ax_show_menu", .opener):
        return atomicRowPopupOpen(ticket, state: state, reader: reader, stable: stable)
    case ("row_popup_edit_choice", "ax_menu_press", .choice):
        return atomicRowPopupChoice(ticket, state: state, reader: reader, stable: stable)
    default:
        return refusal("row popup purpose, action, and witness stage do not match", outcome: "rejected")
    }
}

private func atomicRowPopupOpen(_ ticket: NativeProbeTicket, state: GuardState,
                               reader: NativeRowPopupReader,
                               stable: NativeRowPopupSnapshot) -> NativeSubmitResponse {
    let response = state.commitPress(ticket, deadlineMS: ticket.deadline,
        preCommitRevalidate: {
            guard let latest = reader.revalidate(stable), latest.menu == nil, latest.menuItem == nil else {
                return "selected row or Status popup changed immediately before opening"
            }
            let now = monotonicMS()
            guard now < ticket.deadline,
                  AXUIElementSetMessagingTimeout(latest.popup,
                    Float(min(25, ticket.deadline - now)) / 1000) == .success,
                  monotonicMS() < ticket.deadline else {
                return "Status popup timeout could not be set before commit"
            }
            return CFEqual(latest.popup, stable.popup)
                ? nil : "Status popup native identity changed before commit"
        }) {
            AXUIElementPerformAction(stable.popup, kAXShowMenuAction as CFString) == .success
        }
    var finalized = state.finalizeInputReceipt(ticket, response: response)
    if finalized.outcome == "applied", !state.recordRowPopupOpening(ticket, response: finalized) {
        finalized.outcome = "unknown"
        finalized.reason = "row popup opening audit unavailable after input; do not replay"
    }
    return finalized
}

private func atomicRowPopupChoice(_ ticket: NativeProbeTicket, state: GuardState,
                                 reader: NativeRowPopupReader,
                                 stable: NativeRowPopupSnapshot) -> NativeSubmitResponse {
    guard stable.menu != nil, let expectedItem = stable.menuItem else {
        return NativeSubmitResponse(session_epoch: state.epoch, request_id: ticket.request.request_id,
            outcome: "context_unresolved", reason: "exact allowed Status choice is not currently bound")
    }
    let response = state.commitPress(ticket, deadlineMS: ticket.deadline,
        preCommitRevalidate: {
            guard let latest = reader.revalidate(stable),
                  let latestItem = latest.menuItem, CFEqual(latestItem, expectedItem) else {
                return "selected row, Status popup, or anchored choice changed immediately before commit"
            }
            let now = monotonicMS()
            guard now < ticket.deadline,
                  AXUIElementSetMessagingTimeout(latestItem,
                    Float(min(25, ticket.deadline - now)) / 1000) == .success,
                  monotonicMS() < ticket.deadline else {
                return "Status choice timeout could not be set before commit"
            }
            return CFEqual(latestItem, expectedItem)
                ? nil : "Status choice native identity changed before commit"
        }) {
            AXUIElementPerformAction(expectedItem, kAXPressAction as CFString) == .success
        }
    return state.finalizeInputReceipt(ticket, response: response)
}
