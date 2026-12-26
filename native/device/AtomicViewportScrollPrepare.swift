import ApplicationServices
import Darwin
import Dispatch
import Foundation

/// One purpose-bound, absolute pointer-position event for LIST-03. The
/// authorized point is derived from the exact viewport witness; this action
/// performs no AX action and cannot scroll or select a row.
func rowViewportPreparationEventMatches(_ request: NativeProbe, event: CGEvent) -> Bool {
    request.validRowViewportScrollPreparationRequest
        && event.type == .mouseMoved
        && event.location.x == request.x
        && event.location.y == request.y
}

/// Move to the proof-derived viewport center only after independently reading
/// the exact current table context twice. Stop, permission, and the original
/// ticket deadline gate the one posting call. A missing tap/cursor confirmation
/// is terminal Unknown; this function never retries or corrects the pointer.
func atomicTableViewportScrollPrepare(_ ticket: NativeProbeTicket,
                                     state: GuardState) -> NativeSubmitResponse {
    let request = ticket.request
    var response = NativeSubmitResponse(session_epoch: state.epoch,
        request_id: request.request_id, outcome: "context_unresolved",
        reason: "row viewport pointer preparation prerequisites unavailable")
    guard request.valid, request.validRowViewportScrollPreparationRequest,
          request.purpose == "row_viewport_scroll_prepare",
          request.action == "row_viewport_scroll_prepare",
          CGPreflightPostEventAccess(), mouseButtonsClear(),
          let move = AtomicMoveEvent(x: request.x, y: request.y, marker: state.eventMarker),
          rowViewportPreparationEventMatches(request, event: move.event) else {
        return state.finalizeInputReceipt(ticket, response: response)
    }

    let readerDeadline = ticket.deadline
    guard let reader = NativeViewportScrollReader(request: request, deadline: readerDeadline),
          let first = reader.read(), monotonicMS() < readerDeadline,
          let second = reader.read(), first.sameWorkerGraph(as: second),
          monotonicMS() < readerDeadline else {
        response.reason = "exact active table viewport could not be independently read for pointer preparation"
        return state.finalizeInputReceipt(ticket, response: response)
    }

    guard let stamp = state.beginPointerDelivery(
        proposedStamp: DispatchTime.now().uptimeNanoseconds,
        upType: CGEventType.mouseMoved.rawValue) else {
        return state.finalizeInputReceipt(ticket, response: response)
    }
    move.event.timestamp = stamp

    var finalSnapshot: NativeViewportScrollSnapshot?
    var postingStarted = false
    var postedMS: UInt64 = 0
    var preparationConfirmation: NativeRowViewportPreparationConfirmation?
    response = state.commitPress(ticket, deadlineMS: readerDeadline,
        preCommitRevalidate: {
            guard monotonicMS() < readerDeadline,
                  let latest = reader.revalidate(second),
                  latest.processStamp == first.processStamp,
                  rowViewportPreparationEventMatches(request, event: move.event),
                  CGPreflightPostEventAccess(), mouseButtonsClear() else {
                return "table viewport, process identity or pointer-preparation prerequisite changed before commit"
            }
            finalSnapshot = latest
            return nil
        }) {
            guard finalSnapshot != nil,
                  monotonicMS() < readerDeadline,
                  rowViewportPreparationEventMatches(request, event: move.event),
                  CGPreflightPostEventAccess(), mouseButtonsClear() else { return false }
            postingStarted = true
            postedMS = monotonicMS()
            state.pointerPostsStarted(stamp: stamp)
            move.post()
            return true
        }

    if !response.submitted && response.reason == "atomic commit gate closed" {
        response.reason = "row viewport pointer preparation Stop or authority gate closed"
    } else if response.submitted && !postingStarted {
        response.outcome = "unknown"
        response.reason = "row viewport pointer-preparation commit consumed without posting; do not replay"
    } else if response.outcome == "applied" {
        let end = AtomicMoveProfile.confirmationDeadline(
            originalDeadline: ticket.deadline, postedMS: postedMS)
        while monotonicMS() < end {
            let readStarted = monotonicMS()
            let observed = state.pointerUpObserved(stamp: stamp)
            let cursor = observed ? CGEvent(source: nil)?.location : nil
            let cursorMatched = cursor.map {
                $0.x == request.x && $0.y == request.y
                    && request.original_proof.display_frame.contains(x: $0.x, y: $0.y)
            } ?? false
            let readFinished = monotonicMS()
            if atomicMoveConfirmed(observed: observed, cursorMatched: cursorMatched,
                                   readStartedMS: readStarted, readFinishedMS: readFinished,
                                   deadlineMS: end) {
                if let cursor {
                    preparationConfirmation = NativeRowViewportPreparationConfirmation(
                        request: request, stamp: stamp, tapObserved: observed,
                        cursorX: cursor.x, cursorY: cursor.y)
                    if preparationConfirmation != nil { break }
                }
            }
            if readFinished >= end { break }
            usleep(1000)
        }
        if preparationConfirmation == nil {
            response.outcome = "unknown"
            response.reason = "row viewport pointer move and actual cursor were not confirmed within the original deadline; do not replay"
        } else {
            response.reason = "row viewport pointer move observed at session tap and actual cursor matched; UI effect unverified"
        }
    }
    let confirmation = response.outcome == "applied" ? preparationConfirmation : nil
    return state.finalizeInputReceipt(ticket, response: response,
        confirmedPointerDeliveryStamp: confirmation?.stamp,
        rowViewportPreparationConfirmation: confirmation)
}
