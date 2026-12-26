import ApplicationServices
import Darwin
import Foundation

/// Dedicated LIST table-search input. It never enters the WholeStructure or
/// TableViewport row-selection comparator and emits only one vertical wheel.
func atomicTableViewportScroll(_ ticket: NativeProbeTicket,
                               state: GuardState) -> NativeSubmitResponse {
    let request = ticket.request
    var response = NativeSubmitResponse(session_epoch: state.epoch,
        request_id: request.request_id, outcome: "context_unresolved",
        reason: "row viewport scroll prerequisites unavailable")
    guard request.valid, request.validRowViewportScrollRequest,
          request.purpose == "row_viewport_scroll", request.action == "scroll",
          CGPreflightPostEventAccess(), mouseButtonsClear(),
          let scroll = AtomicScrollEvent(request: request, marker: state.eventMarker),
          let hit = request.viewportScrollHit,
          hit.validFor(action: "scroll"),
          scrollCursorMatches(request, event: scroll.event) else {
        return state.finalizeInputReceipt(ticket, response: response)
    }
    let readerDeadline = ticket.deadline
    guard let reader = NativeViewportScrollReader(request: request, deadline: readerDeadline),
          let first = reader.read(), monotonicMS() < readerDeadline,
          let second = reader.read(), first.sameWorkerGraph(as: second),
          monotonicMS() < readerDeadline,
          scrollCursorMatches(request, event: scroll.event) else {
        response.reason = "exact active table viewport could not be independently read"
        return state.finalizeInputReceipt(ticket, response: response)
    }
    // AX reading can take most of the ticket window. Reserve the delivery
    // tracker only after that read so a long, pre-input check cannot displace
    // an unrelated in-flight pointer receipt.
    guard let stamp = state.beginPointerDelivery(
        proposedStamp: DispatchTime.now().uptimeNanoseconds,
        upType: CGEventType.scrollWheel.rawValue) else {
        return state.finalizeInputReceipt(ticket, response: response)
    }
    scroll.event.timestamp = stamp

    var finalSnapshot: NativeViewportScrollSnapshot?
    var postingStarted = false
    response = state.commitPress(ticket, deadlineMS: readerDeadline,
        preCommitRevalidate: {
            guard monotonicMS() < readerDeadline,
                  let latest = reader.revalidate(second),
                  latest.processStamp == first.processStamp,
                  scrollCursorMatches(request, event: scroll.event),
                  CGPreflightPostEventAccess(), mouseButtonsClear() else {
                return "table viewport, process identity, cursor or posting prerequisite changed before commit"
            }
            finalSnapshot = latest
            return nil
        }) {
            guard finalSnapshot != nil,
                  monotonicMS() < readerDeadline,
                  CGPreflightPostEventAccess(), mouseButtonsClear(),
                  scrollCursorMatches(request, event: scroll.event) else { return false }
            postingStarted = true
            state.pointerPostsStarted(stamp: stamp)
            scroll.post()
            return true
        }

    var confirmedPointerDeliveryStamp: UInt64?
    if !response.submitted && response.reason == "atomic commit gate closed" {
        response.reason = "row viewport scroll Stop or authority gate closed"
    } else if response.submitted && !postingStarted {
        response.outcome = "unknown"
        response.reason = "row viewport scroll commit consumed without posting; do not replay"
    } else if response.outcome == "applied" {
        let end = min(ticket.deadline, monotonicMS() + AtomicScrollProfile.deliveryAckMS)
        while !state.pointerUpObserved(stamp: stamp), monotonicMS() < end { usleep(1000) }
        if state.pointerUpObserved(stamp: stamp) {
            confirmedPointerDeliveryStamp = stamp
            response.reason = "row viewport wheel observed at session tap; viewport effect unverified"
        } else {
            response.outcome = "unknown"
            response.reason = "posted row viewport wheel was not observed; do not replay"
        }
    }
    return state.finalizeInputReceipt(ticket, response: response,
        confirmedPointerDeliveryStamp: confirmedPointerDeliveryStamp)
}
