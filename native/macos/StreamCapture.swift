import AppKit
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import Darwin
import os

struct StreamSampleMetadata: Sendable {
    let status: String
    let displayTicks: UInt64?
    let displayNs: UInt64?
    let receivedNs: UInt64
    let receivedUnixMs: UInt64
    let width: Int
    let height: Int
    let scaleFactor: Double
    let contentScale: Double
    let contentRect: Rect
    let dirtyRects: [Rect]
}

private struct StreamGeometry: Equatable {
    let width: Int
    let height: Int
    let scale: Double
    let contentScale: Double
    let content: Rect
    init(_ metadata: StreamSampleMetadata) {
        width = metadata.width; height = metadata.height
        scale = metadata.scaleFactor; contentScale = metadata.contentScale; content = metadata.contentRect
    }
}

struct OwnedStreamSample: Sendable {
    let metadata: StreamSampleMetadata
    let pixels: Data
    let bytesPerRow: Int

    func image() -> CGImage? {
        guard pixels.count <= 16 * 1024 * 1024,
              let provider = CGDataProvider(data: pixels as CFData) else { return nil }
        return CGImage(width: metadata.width, height: metadata.height, bitsPerComponent: 8,
                       bitsPerPixel: 32, bytesPerRow: bytesPerRow,
                       space: CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue)
                           .union(.byteOrder32Little),
                       provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    }
}

/// A single owned pixel copy plus one latest control status. The capture queue
/// never waits for AX, OCR, filesystem or stdout. Its short lock protects only
/// typed Sendable values; pixel buffers and CMSampleBuffers never leave callback.
final class StreamMailbox: Sendable {
    private struct RefreshFilter: Sendable {
        let boundary: UInt64
        let width: Int
        let height: Int
    }
    private struct State {
        var pixels: OwnedStreamSample?
        var status: StreamSampleMetadata?
        var lastMetadata: StreamSampleMetadata?
        var lastCallbackNs: UInt64 = 0
        var dropped: UInt64 = 0
        var failure: String?
        var cancelled = false
        var retired = false
        var refresh: RefreshFilter?
    }
    private let state = OSAllocatedUnfairLock(initialState: State())

    func fallback() -> StreamSampleMetadata? { state.withLock { $0.retired ? nil : $0.lastMetadata } }
    func offer(_ metadata: StreamSampleMetadata, pixels: OwnedStreamSample?) {
        state.withLock {
            guard !$0.retired else { return }
            let previousCallback = $0.lastCallbackNs
            $0.lastCallbackNs = metadata.receivedNs
            $0.lastMetadata = metadata
            // A known negative remains latched through endRefresh until the
            // reader drains it; a later idle/full callback cannot erase it.
            if ["blank", "suspended", "stopped"].contains($0.status?.status ?? "") { return }
            if let refresh = $0.refresh {
                if metadata.receivedNs < previousCallback || pixels != nil &&
                    (metadata.displayTicks == nil || metadata.displayTicks == 0 || metadata.displayNs == nil || metadata.displayNs == 0
                     || metadata.displayNs.map { $0 > metadata.receivedNs } == true) {
                    $0.failure = "SCStream invalid complete clock or callback chronology during refresh"
                    $0.pixels = nil
                    return
                }
                if pixels != nil && streamRefreshTransitionDiscardable(metadata, boundary: refresh.boundary,
                    width: refresh.width, height: refresh.height) { return }
                if pixels != nil && (metadata.width != refresh.width || metadata.height != refresh.height) {
                    $0.failure = "SCStream unexpected fresh pixel geometry during refresh"
                    $0.pixels = nil
                    return
                }
                if pixels == nil && ["idle", "started"].contains(metadata.status) { return }
            }
            if let pixels {
                if $0.pixels != nil { $0.dropped += 1 }
                $0.pixels = pixels
            } else {
                $0.status = metadata
                if ["blank", "suspended", "stopped"].contains(metadata.status) { $0.pixels = nil }
            }
        }
    }
    func beginRefresh(boundary: UInt64, width: Int, height: Int) {
        state.withLock {
            guard !$0.retired else { return }
            $0.pixels = nil; $0.dropped = 0
            if !["blank", "suspended", "stopped"].contains($0.status?.status ?? "") { $0.status = nil }
            $0.refresh = RefreshFilter(boundary: boundary, width: width, height: height)
        }
    }
    func endRefresh() { state.withLock { $0.refresh = nil } }
    func fail(_ reason: String) {
        state.withLock {
            guard !$0.retired else { return }
            $0.failure = boundedText(reason); $0.pixels = nil
        }
    }
    func cancel() { state.withLock { $0.cancelled = true } }
    /// Permanently discard this stream's pixel/control state after a privacy
    /// retirement. A retired mailbox is not a cancellation signal: the same
    /// AXSession may continue its read-only watch while callbacks are ignored.
    func retire() {
        state.withLock {
            $0.retired = true
            $0.pixels = nil; $0.status = nil; $0.lastMetadata = nil
            $0.lastCallbackNs = 0; $0.dropped = 0; $0.failure = nil; $0.refresh = nil
        }
    }
    var retired: Bool { state.withLock { $0.retired } }
    var cancelled: Bool { state.withLock { $0.cancelled } }
    func captureAllowed(nowNS: UInt64, timeoutNS: UInt64) -> Bool {
        state.withLock {
            !$0.retired && !$0.cancelled && $0.failure == nil && !["blank", "suspended", "stopped"].contains($0.status?.status ?? "")
                && $0.lastCallbackNs > 0 && nowNS >= $0.lastCallbackNs && nowNS - $0.lastCallbackNs < timeoutNS
        }
    }
    func drain() -> (OwnedStreamSample?, StreamSampleMetadata?, UInt64, UInt64, String?) {
        state.withLock {
            let result = ($0.pixels, $0.status, $0.dropped, $0.lastCallbackNs, $0.failure)
            $0.pixels = nil; $0.status = nil; $0.dropped = 0
            return result
        }
    }
}

func machTicksToNs(_ ticks: UInt64) -> UInt64? {
    var info = mach_timebase_info_data_t()
    guard mach_timebase_info(&info) == KERN_SUCCESS, info.denom != 0 else { return nil }
    let divisor = UInt64(info.denom); let multiplier = UInt64(info.numer)
    let whole = (ticks / divisor).multipliedReportingOverflow(by: multiplier)
    let fraction = (ticks % divisor).multipliedReportingOverflow(by: multiplier)
    guard !whole.overflow, !fraction.overflow else { return nil }
    let result = whole.partialValue.addingReportingOverflow(fraction.partialValue / divisor)
    return result.overflow ? nil : result.partialValue
}

func streamSourceUnixMs(_ metadata: StreamSampleMetadata) -> UInt64? {
    guard let display = metadata.displayNs, display <= metadata.receivedNs else { return nil }
    let difference = metadata.receivedNs - display
    let age = difference / 1_000_000 + (difference % 1_000_000 == 0 ? 0 : 1)
    guard metadata.receivedUnixMs >= age else { return nil }
    return metadata.receivedUnixMs - age
}

private func attachedRect(_ value: Any?) -> Rect? {
    let rect: CGRect?
    if let value = value as? CGRect { rect = value }
    else if let value = value as? NSValue { rect = value.rectValue }
    else if let dictionary = value as? [String: Any] { rect = CGRect(dictionaryRepresentation: dictionary as CFDictionary) }
    else { rect = nil }
    guard let rect else { return nil }
    let result = Rect(rect)
    return result.valid ? result : nil
}

private func frameStatus(_ value: Int) -> String? {
    switch SCFrameStatus(rawValue: value) {
    case .complete: return "complete"
    case .idle: return "idle"
    case .blank: return "blank"
    case .suspended: return "suspended"
    case .started: return "started"
    case .stopped: return "stopped"
    default: return nil
    }
}

/// SCStreamFrameInfo.contentRect is in surface points, while the CVPixelBuffer
/// dimensions are pixels. Convert with the display's scaleFactor first. The
/// full-window OCR transform is valid only when content fills the buffer.
func streamContentCoversPixels(_ metadata: StreamSampleMetadata) -> Bool {
    guard metadata.contentRect.valid, metadata.scaleFactor.isFinite,
          (1...4).contains(metadata.scaleFactor), metadata.width > 0, metadata.height > 0 else { return false }
    let content = metadata.contentRect
    let pixels = Rect(CGRect(x: content.x * metadata.scaleFactor, y: content.y * metadata.scaleFactor,
                             width: content.width * metadata.scaleFactor, height: content.height * metadata.scaleFactor))
    return pixels.approximatelyEquals(Rect(CGRect(x: 0, y: 0, width: metadata.width, height: metadata.height)))
}

final class StreamSink: NSObject, SCStreamOutput, SCStreamDelegate, Sendable {
    let mailbox: StreamMailbox
    init(mailbox: StreamMailbox) { self.mailbox = mailbox }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        let error = error as NSError
        mailbox.fail("SCStream stopped: \(error.domain)/\(error.code)")
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen, CMSampleBufferIsValid(sampleBuffer),
              !mailbox.cancelled, !mailbox.retired else { return }
        guard let receivedClock = boundedNativeClockPair() else {
            mailbox.fail("SCStream callback clock sample was unstable")
            return
        }
        let receivedNs = receivedClock.uptimeNs
        let receivedUnixMs = receivedClock.unixMs
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
            as? [[SCStreamFrameInfo: Any]], let info = attachments.first,
              let statusCode = info[.status] as? NSNumber,
              let status = frameStatus(statusCode.intValue) else {
            mailbox.fail("SCStream frame status unavailable"); return
        }
        let previous = mailbox.fallback()
        let buffer = CMSampleBufferGetImageBuffer(sampleBuffer)
        let width = buffer.map { CVPixelBufferGetWidth($0) } ?? previous?.width ?? 0
        let height = buffer.map { CVPixelBufferGetHeight($0) } ?? previous?.height ?? 0
        let ticks = (info[.displayTime] as? NSNumber)?.uint64Value
        let scale = (info[.scaleFactor] as? NSNumber)?.doubleValue ?? previous?.scaleFactor ?? 0
        let contentScale = (info[.contentScale] as? NSNumber)?.doubleValue ?? previous?.contentScale ?? 0
        let contentRect = attachedRect(info[.contentRect]) ?? previous?.contentRect
        let rawDirty = info[.dirtyRects] as? [Any] ?? []
        guard rawDirty.count <= 256, let contentRect,
              width > 0, height > 0, width <= 2048, height <= 1536,
              scale.isFinite, scale > 0, contentScale.isFinite, contentScale > 0,
              contentRect.width > 0, contentRect.height > 0 else {
            mailbox.fail("SCStream frame geometry exceeds bounds or is unavailable"); return
        }
        let dirty = rawDirty.compactMap { attachedRect($0) }
        guard dirty.count == rawDirty.count else { mailbox.fail("SCStream dirty rectangle invalid"); return }
        let metadata = StreamSampleMetadata(status: status, displayTicks: ticks,
            displayNs: ticks.flatMap(machTicksToNs), receivedNs: receivedNs, receivedUnixMs: receivedUnixMs,
            width: width, height: height, scaleFactor: scale, contentScale: contentScale,
            contentRect: contentRect, dirtyRects: dirty)
        guard status == "complete" else { mailbox.offer(metadata, pixels: nil); return }
        guard let buffer, ticks != nil, metadata.displayNs != nil,
              CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA,
              !CVPixelBufferIsPlanar(buffer),
              CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else {
            mailbox.fail("SCStream complete pixels or source timestamp unavailable"); return
        }
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let row = CVPixelBufferGetBytesPerRow(buffer)
        guard row >= width * 4, row <= width * 4 + 1024, row * height <= 16 * 1024 * 1024,
              let address = CVPixelBufferGetBaseAddress(buffer) else {
            mailbox.fail("SCStream pixel copy exceeds bounds"); return
        }
        let owned = OwnedStreamSample(metadata: metadata, pixels: Data(bytes: address, count: row * height), bytesPerRow: row)
        mailbox.offer(metadata, pixels: owned)
    }
}

@MainActor
private final class StreamWriter {
    let scope: NativeWatchScope
    let id: String
    init(scope: NativeWatchScope) {
        self.scope = scope
        self.id = scope.watchID
    }
    var sequence: UInt64 = 0
    var health: [String: String] = [:]
    func next() -> UInt64 { sequence += 1; return sequence }
    func health(source: String, state: String, reason: String?, ns: UInt64? = nil, wall: UInt64? = nil) throws {
        let signature = state + (reason ?? "")
        guard health[source] != signature else { return }
        health[source] = signature
        let clock: NativeClockPair
        if let ns, let wall {
            clock = NativeClockPair(uptimeNs: ns, unixMs: wall)
        } else if ns == nil && wall == nil, let sampled = boundedNativeClockPair() {
            clock = sampled
        } else {
            throw NativeFailure("native Source health clock pair was unavailable or incomplete")
        }
        try SourceMain.emit(StreamHealthResponse(stream_id: id, sequence: next(), received_uptime_ns: clock.uptimeNs,
            received_unix_ms: clock.unixMs, source: source, state: state, reason: reason))
    }
    func gap(_ reason: String, dropped: UInt64 = 0, ns: UInt64? = nil, wall: UInt64? = nil) throws {
        let clock: NativeClockPair
        if let ns, let wall {
            clock = NativeClockPair(uptimeNs: ns, unixMs: wall)
        } else if ns == nil && wall == nil, let sampled = boundedNativeClockPair() {
            clock = sampled
        } else {
            throw NativeFailure("native Source gap clock pair was unavailable or incomplete")
        }
        try SourceMain.emit(StreamGapResponse(stream_id: id, sequence: next(), received_uptime_ns: clock.uptimeNs,
            received_unix_ms: clock.unixMs, dropped_frames: dropped, reason: reason))
    }
    func terminalUnavailable(_ reason: String) throws {
        let sequence = next()
        guard let clock = boundedNativeClockPair() else {
            throw NativeFailure("native Source terminal clock pair was unstable")
        }
        guard let record = streamTerminalResponse(scope: scope, sequence: sequence,
                receivedUptimeNS: clock.uptimeNs, receivedUnixMS: clock.unixMs, reason: reason) else {
            throw NativeFailure("watch terminal health record failed validation")
        }
        try SourceMain.emit(record)
    }
}

func streamTerminalResponse(scope: NativeWatchScope, sequence: UInt64,
                            receivedUptimeNS: UInt64, receivedUnixMS: UInt64,
                            reason: String) -> StreamTerminalResponse? {
    let reason = boundedText(reason)
    guard safeNativeWatchScope(scope), sequence > 0, receivedUptimeNS > 0, receivedUnixMS > 0,
          !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return StreamTerminalResponse(stream_id: scope.watchID,
        sequence: sequence, received_uptime_ns: receivedUptimeNS, received_unix_ms: receivedUnixMS,
        source: "screenshot", state: "unavailable", reason: reason,
        session_epoch: scope.sessionEpoch, surface: scope.surface)
}

@MainActor
private func prepareStream(app: AppIdentity, window: WindowInfo, request: NativeRequest, sink: StreamSink) async throws -> (SCStream, SCStreamConfiguration, SCContentFilter, SCWindow) {
    guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(),
          let id = UInt32(window.window_id.replacingOccurrences(of: "window-", with: "")) else {
        throw NativeFailure("SCStream permission or target window unavailable")
    }
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    let matches = content.windows.filter { $0.windowID == id && $0.owningApplication?.processID == pid_t(app.pid) }
    guard matches.count == 1, let target = matches.first,
          target.owningApplication?.bundleIdentifier == app.bundle_id,
          Rect(target.frame).approximatelyEquals(window.frame) else { throw NativeFailure("SCStream target identity changed") }
    let config = SCStreamConfiguration()
    let sizeScale = min(1, min(2048 / window.frame.width, 1536 / window.frame.height))
    config.width = max(1, Int((window.frame.width * sizeScale).rounded()))
    config.height = max(1, Int((window.frame.height * sizeScale).rounded()))
    config.minimumFrameInterval = CMTime(value: 1, timescale: 2)
    config.queueDepth = 3
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = false
    config.scalesToFit = true
    config.ignoreShadowsSingleWindow = true
    config.capturesAudio = false
    if #available(macOS 14.2, *) { config.includeChildWindows = false }
    else { throw NativeFailure("watch requires macOS 14.2 to explicitly exclude child windows") }
    let filter = SCContentFilter(desktopIndependentWindow: target)
    if #available(macOS 15.2, *) {
        guard filter.includedWindows.count == 1, filter.includedWindows.first?.windowID == target.windowID else {
            throw NativeFailure("SCStream content filter does not isolate the target window")
        }
    }
    let stream = SCStream(filter: filter, configuration: config, delegate: sink)
    try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: DispatchQueue(label: "cu.source.scstream", qos: .userInitiated))
    return (stream, config, filter, target)
}

/// DispatchSource's legacy callback API does not spell out actor isolation.
/// Create handlers outside MainActor so Swift runtime checks do not infer that
/// a signal delivered on our independent queue must execute on the main queue.
private func stopSignals(mailbox: StreamMailbox) -> [any DispatchSourceSignal] {
    signal(SIGTERM, SIG_IGN); signal(SIGINT, SIG_IGN); signal(SIGPIPE, SIG_IGN)
    let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue(label: "cu.source.termination"))
    let interruption = DispatchSource.makeSignalSource(signal: SIGINT, queue: DispatchQueue(label: "cu.source.interruption"))
    let stop: @Sendable () -> Void = { mailbox.cancel() }
    termination.setEventHandler(handler: stop); termination.resume()
    interruption.setEventHandler(handler: stop); interruption.resume()
    return [termination, interruption]
}

private func streamFrame(metadata: StreamSampleMetadata, window: WindowInfo, app: AppIdentity,
                         revision: UInt64, id: String?, bytes: Int = 0, file: String? = nil,
                         pixelMetadata: StreamSampleMetadata? = nil) -> StreamFrame {
    let pixels = pixelMetadata ?? metadata
    return StreamFrame(status: metadata.status, display_time_ticks: pixels.displayTicks,
        display_time_uptime_ns: pixels.displayNs, source_unix_ms: streamSourceUnixMs(pixels),
        geometry_revision: revision, width_px: pixels.width, height_px: pixels.height,
        scale_factor: pixels.scaleFactor, content_scale: pixels.contentScale, content_rect: pixels.contentRect,
        dirty_rects: metadata.dirtyRects, frame_id: id, window_id: window.window_id, pid: app.pid,
        frame: window.frame, byte_length: bytes, png_file: file)
}

/// Fixed labels describe the retained read without exposing window identities
/// or target text. The status function is also the capture acceptance gate.
private func captureLayerStatus(_ read: StructureRead, window: WindowInfo) -> String {
    guard let layer = read.structure.active_layer else { return "absent" }
    return layer == window.window_id ? "captured" : "other"
}

private func captureRootContinuityStatus(_ continuous: Bool?) -> String {
    switch continuous {
    case .some(true): return "continuous"
    case .some(false): return "discontinuous"
    case .none: return "unknown"
    }
}

private func captureReadPrivacySummary(read: StructureRead, captureRootContinuous: Bool?,
                                      window: WindowInfo) -> String {
    return "privacy=\(captureReadPrivacyStatus(read, window: window).rawValue),"
        + "privacy_detail=\(captureReadPrivacyMetadataDetail(read, window: window)?.rawValue ?? "none"),"
        + "reader=\(read.privacyRejection?.rawValue ?? "none"),"
        + "layer=\(captureLayerStatus(read, window: window)),"
        + "capture_root=\(captureRootContinuityStatus(captureRootContinuous))"
}

func streamStartupBaselineReadEligible(_ reading: AXSessionRead, window: WindowInfo) -> Bool {
    reading.captureRootContinuous == true
        && captureReadPrivacyEligible(reading.read, window: window)
        && reading.read.structure.windows.contains(where: {
            $0.window_id == window.window_id && $0.frame == window.frame
        })
}

func streamStartupBaselineReadStable(before: AXSessionRead, fresh: AXSessionRead,
                                     window: WindowInfo) -> Bool {
    streamStartupBaselineReadEligible(fresh, window: window)
        && unchangedPrivacyContext(before: before.read, after: fresh.read)
}

/// Keep the startup baseline rejection fail-closed while exposing only fixed
/// privacy/root tags, so the failed admission check is distinguishable without
/// logging window identities or captured content.
func preparedStreamAXBaselineFailureReason(reading: AXSessionRead, window: WindowInfo) -> String {
    let selectedWindows = reading.read.structure.windows.filter { $0.window_id == window.window_id }
    let selectedWindowMatches = selectedWindows.count == 1
        && selectedWindows.first.map { $0.frame == window.frame } == true
    let selectedWindowStatus = selectedWindowMatches ? "matches" : "unavailable"
    let diagnostic = captureReadPrivacySummary(read: reading.read,
        captureRootContinuous: reading.captureRootContinuous, window: window)
        + ",selected_window=\(selectedWindowStatus)"
    return boundedText("prepared stream AX privacy baseline unavailable; \(diagnostic)")
}

private func captureRevalidationPrivacySummary(before: StructureRead, after: StructureRead,
                                               window: WindowInfo,
                                               beforeCaptureRootContinuous: Bool? = nil,
                                               afterCaptureRootContinuous: Bool? = nil) -> String {
    return "privacy_before=\(captureReadPrivacyStatus(before, window: window).rawValue),"
        + "privacy_after=\(captureReadPrivacyStatus(after, window: window).rawValue),"
        + "privacy_detail_before=\(captureReadPrivacyMetadataDetail(before, window: window)?.rawValue ?? "none"),"
        + "privacy_detail_after=\(captureReadPrivacyMetadataDetail(after, window: window)?.rawValue ?? "none"),"
        + "reader_before=\(before.privacyRejection?.rawValue ?? "none"),"
        + "reader_after=\(after.privacyRejection?.rawValue ?? "none"),"
        + "layer_before=\(captureLayerStatus(before, window: window)),"
        + "layer_after=\(captureLayerStatus(after, window: window)),"
        + "capture_root_before=\(captureRootContinuityStatus(beforeCaptureRootContinuous)),"
        + "capture_root_after=\(captureRootContinuityStatus(afterCaptureRootContinuous))"
}

/// Describe failed checks without logging field contents from a target app.
private func revalidationReason(before: StructureRead, after: StructureRead, metadata: StreamSampleMetadata,
                                window: WindowInfo, request: NativeRequest,
                                privacySummary: String) -> String {
    var reasons: [String] = []
    if !captureReadPrivacyEligible(before, window: window) || !captureReadPrivacyEligible(after, window: window) { reasons.append("incomplete window privacy coverage") }
    if !before.secureFrames.isEmpty || !after.secureFrames.isEmpty { reasons.append("sensitive field") }
    if before.structure.active_layer != after.structure.active_layer {
        reasons.append("active layer changed")
    }
    if before.finished > metadata.receivedNs { reasons.append("AX baseline finished after frame callback") }
    else if metadata.receivedNs - before.finished > UInt64(request.timeout) * 1_000_000 { reasons.append("AX baseline expired") }
    if before.structure.objects.count != after.structure.objects.count {
        reasons.append("node count \(before.structure.objects.count) -> \(after.structure.objects.count)")
    }
    for (index, pair) in zip(before.structure.objects, after.structure.objects).enumerated() {
        let (a, b) = pair
        var fields: [String] = []
        if a.role != b.role || a.subrole != b.subrole { fields.append("role") }
        if a.window_id != b.window_id || a.frame != b.frame { fields.append("geometry") }
        if a.title != b.title || a.description != b.description || a.value != b.value { fields.append("content") }
        if a.secure != b.secure { fields.append("sensitivity") }
        if !fields.isEmpty { reasons.append("node[\(index)] \(fields.joined(separator: "/"))") }
        if reasons.count >= 6 { break }
    }
    if reasons.isEmpty { reasons.append("window geometry or foreground app changed") }
    return boundedText("AX revalidation: "
        + privacySummary
        + "; " + reasons.joined(separator: "; "))
}

private func postStartBaselineFailureReason(_ failure: StreamStartupBaselineFailure) -> String {
    boundedText("post-start selected-window baseline unavailable: \(failure.diagnosticCode)")
}

/// SCStream filters one desktop-independent window and excludes child windows.
/// macOS adds a separate WindowSharingSessionButton window while recording;
/// changes to that uncaptured surface must not be compared as captured content.
/// Whole-tree or dedicated visible privacy coverage remains required; only
/// the content/geometry comparison is scoped to the captured ID.
private func capturedWindowRead(_ reading: StructureRead, windowID: String) -> StructureRead {
    var structure = reading.structure
    // A partial read's private coverage also audits its proved auxiliary root.
    // Preserve the original root inventory so eligibility can reject an extra
    // or mismatched window and compare the auxiliary content across readings.
    if structure.complete {
        structure.objects = structure.objects.filter { $0.window_id == windowID }
        structure.windows = structure.windows.filter { $0.window_id == windowID }
    }
    // Input activity is not a read permission. This private comparison omits
    // that execution fact; the published Structure keeps its actual layer/None.
    if structure.complete { structure.active_layer = nil }
    structure.window_context = nil
    return StructureRead(structure: structure, started: reading.started, finished: reading.finished,
                         secureFrames: reading.secureFrames, visiblePrivacy: reading.visiblePrivacy,
                         privacyRejection: reading.privacyRejection)
}

private func observationWindow(_ structure: Structure) -> WindowInfo? {
    if let active = structure.active_layer {
        return structure.windows.first { $0.window_id == active && !$0.modal }
    }
    let standard = structure.windows.filter { window in
        !window.modal && window.kind == "window" && structure.objects.contains {
            $0.window_id == window.window_id && $0.parent == nil && $0.role == "AXWindow" && $0.subrole == "AXStandardWindow"
        }
    }
    return standard.count == 1 ? standard.first : nil
}

private func streamReadPrivacyEligible(_ reading: StructureRead) -> Bool {
    guard let window = observationWindow(reading.structure) else { return false }
    return captureReadPrivacyEligible(reading, window: window)
}

func streamHasActiveModalCaptureMismatch(_ structure: Structure, capturedWindowID: String) -> Bool {
    guard let activeLayer = structure.active_layer, activeLayer != capturedWindowID else { return false }
    return structure.windows.contains { $0.window_id == activeLayer && $0.modal }
}

/// Bounded metadata for the already authorized target helps distinguish an
/// unreadable AX tree from a window that macOS removed from the current space.
/// This diagnostic never supplies capture authority or reads window titles.
@MainActor
private func targetWindowDiagnostics(pid: UInt32) -> String {
    let application = NSRunningApplication(processIdentifier: pid_t(pid))
    let hidden = application.map { String($0.isHidden) } ?? "unknown"
    let active = application.map { String($0.isActive) } ?? "unknown"
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return "target app hidden=\(hidden),active=\(active); CG metadata unavailable"
    }
    let windows = list.filter { ($0[kCGWindowOwnerPID as String] as? NSNumber)?.uint32Value == pid }
    let details = windows.prefix(3).map { entry in
        let id = (entry[kCGWindowNumber as String] as? NSNumber).map { String($0.uint32Value) } ?? "unknown"
        let screen = (entry[kCGWindowIsOnscreen as String] as? NSNumber).map { String($0.boolValue) } ?? "unknown"
        let layer = (entry[kCGWindowLayer as String] as? NSNumber).map { String($0.intValue) } ?? "unknown"
        var frame = "unknown"
        if let bounds = entry[kCGWindowBounds as String] as? [String: Any],
           let cgFrame = CGRect(dictionaryRepresentation: bounds as CFDictionary), Rect(cgFrame).valid {
            frame = exactFrameDescription(Rect(cgFrame))
        }
        return "id=\(id),on_screen=\(screen),layer=\(layer),bounds=\(frame)"
    }
    return boundedText("target app hidden=\(hidden),active=\(active); CG windows=\(windows.count) [" + details.joined(separator: ";") + "]")
}

@MainActor
private func initialWatchFailure(_ reading: StructureRead, permissions: PermissionState) -> String {
    if !permissions.accessibility { return "initial Accessibility permission unavailable" }
    if !permissions.screen_capture { return "initial Screen Recording permission unavailable" }
    if !reading.structure.complete {
        return boundedText("initial AX snapshot incomplete: " + (reading.structure.incomplete_reason ?? "unknown reason")
            + "; " + targetWindowDiagnostics(pid: reading.structure.app.pid))
    }
    if !reading.secureFrames.isEmpty { return "initial capture privacy unresolved: sensitive fields present" }
    return "initial target window unavailable or ambiguous (AX windows=\(reading.structure.windows.count))"
}

private func precedingAXRead(_ readings: [AXSessionRead], displayNs: UInt64) -> AXSessionRead? {
    readings.last { $0.read.finished <= displayNs }
}

func streamObservationIntervalElapsed(nowNs: UInt64, lastPublishedNs: UInt64,
                                     intervalMs: Int) -> Bool {
    guard intervalMs > 0, nowNs >= lastPublishedNs else { return false }
    let interval = UInt64(intervalMs).multipliedReportingOverflow(by: 1_000_000)
    guard !interval.overflow else { return false }
    return nowNs - lastPublishedNs >= interval.partialValue
}

func streamCurrentAXCGWindowMatches(_ reading: StructureRead, window: WindowInfo,
                                    nativeWindows: [NativeWindow]) -> Bool {
    let currentWindows = reading.structure.windows.filter { $0.window_id == window.window_id }
    guard currentWindows.count == 1, let currentWindow = currentWindows.first,
          reading.structure.active_layer == window.window_id,
          currentWindow.title == window.title,
          currentWindow.frame == window.frame,
          currentWindow.kind == window.kind,
          currentWindow.modal == window.modal,
          currentWindow.owner_bundle_id == window.owner_bundle_id else { return false }

    let currentNativeWindows = nativeWindows.filter { $0.ref == window.window_id }
    guard currentNativeWindows.count == 1, let currentNativeWindow = currentNativeWindows.first else {
        return false
    }
    return currentNativeWindow.pid == reading.structure.app.pid
        && currentNativeWindow.frame == currentWindow.frame
        && currentNativeWindow.zIndex == currentWindow.z_index
}

func streamRebaselineAllowed(_ current: StructureRead, window: WindowInfo,
                             nativeWindows: [NativeWindow], refreshAttempts: Int) -> Bool {
    guard refreshAttempts < 2,
          captureReadPrivacyEligible(current, window: window),
          streamCurrentAXCGWindowMatches(current, window: window, nativeWindows: nativeWindows) else {
        return false
    }
    let standardRoots = current.structure.objects.filter {
        $0.window_id == window.window_id && $0.parent == nil
            && $0.role == "AXWindow" && $0.subrole == "AXStandardWindow"
    }
    guard standardRoots.count == 1, let root = standardRoots.first else { return false }
    return root.frame == window.frame
}

/// Closed, content-free outcomes for the post-start baseline gate. These are
/// diagnostics only; callers still admit a baseline only on `.success`.
enum StreamStartupBaselineFailure: Error, Equatable {
    case invalidStreamStart
    case invalidPreviousWindowID
    case previousAXReadTimingInvalid
    case freshAXReadTimingInvalid
    case captureRootContinuityUnavailable
    case identityBoundaryMissing
    case identityBoundaryChanged
    case previousWindowContextMissing
    case freshWindowContextMissing
    case sourceSessionChanged
    case sessionEpochChanged
    case processContextChanged
    case previousOriginWindowIdentityChanged
    case freshOriginWindowIdentityChanged
    case previousOriginWindowGeometryChanged
    case freshOriginWindowGeometryChanged
    case currentProcessUnavailable
    case processStampChanged
    case applicationIdentityChanged
    case activeLayerChanged
    case previousAXWindowMissingOrAmbiguous
    case freshAXWindowMissingOrAmbiguous
    case axWindowMetadataChanged(side: StreamStartupBaselineSide, field: StreamStartupWindowMetadataField)
    case selectedAXWindowUnsupported
    case previousAXWindowOwnerChanged
    case freshAXWindowUnsupported
    case previousStandardAXRootInvalid
    case freshStandardAXRootInvalid
    case previousAXPrivacyRejected(CaptureReadPrivacyStatus)
    case freshAXPrivacyRejected(CaptureReadPrivacyStatus)
    case previousVisiblePrivacyProcessChanged
    case freshVisiblePrivacyProcessChanged
    case selectedAXWindowIDInvalid
    case nativeWindowMissingOrAmbiguous
    case nativeWindowProcessChanged
    case nativeWindowGeometryChanged
    case nativeWindowLayerChanged
    case selectedSCWindowIdentityChanged
    case selectedSCWindowProcessChanged
    case selectedSCWindowBundleChanged
    case selectedSCWindowGeometryChanged
    case runtimeBundleUnavailableOrChanged
    case accessibilityPermissionUnavailable
    case screenCapturePermissionUnavailable
    case mailboxCancelled
    case taskCancelled

    var diagnosticCode: String {
        switch self {
        case .invalidStreamStart: return "stream_start_invalid"
        case .invalidPreviousWindowID: return "previous_window_id_invalid"
        case .previousAXReadTimingInvalid: return "previous_ax_read_timing_invalid"
        case .freshAXReadTimingInvalid: return "fresh_ax_read_timing_invalid"
        case .captureRootContinuityUnavailable: return "capture_root_continuity_unavailable"
        case .identityBoundaryMissing: return "identity_boundary_missing"
        case .identityBoundaryChanged: return "identity_boundary_changed"
        case .previousWindowContextMissing: return "previous_window_context_missing"
        case .freshWindowContextMissing: return "fresh_window_context_missing"
        case .sourceSessionChanged: return "source_session_changed"
        case .sessionEpochChanged: return "session_epoch_changed"
        case .processContextChanged: return "process_context_changed"
        case .previousOriginWindowIdentityChanged: return "previous_origin_window_identity_changed"
        case .freshOriginWindowIdentityChanged: return "fresh_origin_window_identity_changed"
        case .previousOriginWindowGeometryChanged: return "previous_origin_window_geometry_changed"
        case .freshOriginWindowGeometryChanged: return "fresh_origin_window_geometry_changed"
        case .currentProcessUnavailable: return "current_process_unavailable"
        case .processStampChanged: return "process_stamp_changed"
        case .applicationIdentityChanged: return "application_identity_changed"
        case .activeLayerChanged: return "active_layer_changed"
        case .previousAXWindowMissingOrAmbiguous: return "previous_ax_window_missing_or_ambiguous"
        case .freshAXWindowMissingOrAmbiguous: return "fresh_ax_window_missing_or_ambiguous"
        case .axWindowMetadataChanged(let side, let field):
            return "\(side.rawValue)_ax_window_\(field.rawValue)_changed"
        case .selectedAXWindowUnsupported: return "selected_ax_window_unsupported"
        case .previousAXWindowOwnerChanged: return "previous_ax_window_owner_changed"
        case .freshAXWindowUnsupported: return "fresh_ax_window_unsupported"
        case .previousStandardAXRootInvalid: return "previous_standard_ax_root_invalid"
        case .freshStandardAXRootInvalid: return "fresh_standard_ax_root_invalid"
        case .previousAXPrivacyRejected(let status): return "previous_ax_privacy_\(status.rawValue)"
        case .freshAXPrivacyRejected(let status): return "fresh_ax_privacy_\(status.rawValue)"
        case .previousVisiblePrivacyProcessChanged: return "previous_visible_privacy_process_changed"
        case .freshVisiblePrivacyProcessChanged: return "fresh_visible_privacy_process_changed"
        case .selectedAXWindowIDInvalid: return "selected_ax_window_id_invalid"
        case .nativeWindowMissingOrAmbiguous: return "native_window_missing_or_ambiguous"
        case .nativeWindowProcessChanged: return "native_window_process_changed"
        case .nativeWindowGeometryChanged: return "native_window_geometry_changed"
        case .nativeWindowLayerChanged: return "native_window_layer_changed"
        case .selectedSCWindowIdentityChanged: return "selected_sc_window_identity_changed"
        case .selectedSCWindowProcessChanged: return "selected_sc_window_process_changed"
        case .selectedSCWindowBundleChanged: return "selected_sc_window_bundle_changed"
        case .selectedSCWindowGeometryChanged: return "selected_sc_window_geometry_changed"
        case .runtimeBundleUnavailableOrChanged: return "runtime_bundle_unavailable_or_changed"
        case .accessibilityPermissionUnavailable: return "accessibility_permission_unavailable"
        case .screenCapturePermissionUnavailable: return "screen_capture_permission_unavailable"
        case .mailboxCancelled: return "mailbox_cancelled"
        case .taskCancelled: return "task_cancelled"
        }
    }
}

enum StreamStartupBaselineSide: String, Equatable {
    case previous
    case fresh
}

enum StreamStartupWindowMetadataField: String, Equatable {
    case identity
    case title
    case geometry
    case layer
    case kind
    case modal
    case owner
}

/// Rebind the stream's private baseline once, after SCStream has started but
/// before any pixels have been published. The new read must still describe the
/// same registered AX session, kernel process and selected CG window. Its own
/// privacy audit may include a newly appeared, fully audited auxiliary root;
/// no earlier pixel exists whose privacy context needs to be compared.
func classifyStreamStartupBaseline(previous: AXSessionRead, previousWindow: WindowInfo,
                                   fresh: AXSessionRead, expectedSessionEpoch: UInt64,
                                   streamStartedNs: UInt64, currentProcess: ProcessStamp?,
                                   nativeWindows: [NativeWindow]) -> Result<WindowInfo, StreamStartupBaselineFailure> {
    guard streamStartedNs > 0 else { return .failure(.invalidStreamStart) }
    guard previousWindow.window_id.hasPrefix("window-") else { return .failure(.invalidPreviousWindowID) }
    guard previous.read.finished > 0, previous.read.finished <= streamStartedNs else {
        return .failure(.previousAXReadTimingInvalid)
    }
    guard fresh.read.started > streamStartedNs, fresh.read.finished > fresh.read.started else {
        return .failure(.freshAXReadTimingInvalid)
    }
    guard previous.captureRootContinuous == true, fresh.captureRootContinuous == true else {
        return .failure(.captureRootContinuityUnavailable)
    }
    guard let previousBoundary = previous.identity_boundary,
          let freshBoundary = fresh.identity_boundary else { return .failure(.identityBoundaryMissing) }
    guard !previousBoundary.namespace.isEmpty,
          previousBoundary.namespace == freshBoundary.namespace,
          previousBoundary.generation > 0,
          freshBoundary.generation >= previousBoundary.generation else {
        return .failure(.identityBoundaryChanged)
    }
    guard let previousContext = previous.read.structure.window_context else {
        return .failure(.previousWindowContextMissing)
    }
    guard let freshContext = fresh.read.structure.window_context else {
        return .failure(.freshWindowContextMissing)
    }
    guard !previousContext.source_session_id.isEmpty,
          previousContext.source_session_id == freshContext.source_session_id else {
        return .failure(.sourceSessionChanged)
    }
    guard previousContext.session_epoch == expectedSessionEpoch,
          freshContext.session_epoch == expectedSessionEpoch else {
        return .failure(.sessionEpochChanged)
    }
    guard previousContext.process == freshContext.process,
          previousContext.process.pid == previous.read.structure.app.pid,
          freshContext.process.pid == fresh.read.structure.app.pid else {
        return .failure(.processContextChanged)
    }
    guard previousContext.origin_window_id == previousWindow.window_id else {
        return .failure(.previousOriginWindowIdentityChanged)
    }
    guard freshContext.origin_window_id == previousWindow.window_id else {
        return .failure(.freshOriginWindowIdentityChanged)
    }
    guard previousContext.origin_window_frame == previousWindow.frame else {
        return .failure(.previousOriginWindowGeometryChanged)
    }
    guard freshContext.origin_window_frame == previousWindow.frame else {
        return .failure(.freshOriginWindowGeometryChanged)
    }
    guard let process = currentProcess, process.seconds > 0, process.micros < 1_000_000 else {
        return .failure(.currentProcessUnavailable)
    }
    guard previousContext.process.start_seconds == process.seconds,
          previousContext.process.start_micros == process.micros else {
        return .failure(.processStampChanged)
    }
    guard previous.read.structure.app.pid == fresh.read.structure.app.pid,
          previous.read.structure.app.bundle_id == fresh.read.structure.app.bundle_id else {
        return .failure(.applicationIdentityChanged)
    }
    guard previous.read.structure.active_layer == previousWindow.window_id,
          fresh.read.structure.active_layer == previousWindow.window_id else {
        return .failure(.activeLayerChanged)
    }

    let previousWindows = previous.read.structure.windows.filter { $0.window_id == previousWindow.window_id }
    let freshWindows = fresh.read.structure.windows.filter { $0.window_id == previousWindow.window_id }
    guard previousWindows.count == 1, let previousSourceWindow = previousWindows.first else {
        return .failure(.previousAXWindowMissingOrAmbiguous)
    }
    guard freshWindows.count == 1, let freshWindow = freshWindows.first else {
        return .failure(.freshAXWindowMissingOrAmbiguous)
    }
    // The original selected AX rank is only a selection-time hint. Consent
    // panels and other noncaptured windows may legitimately move the same
    // window to a different global z-slot before SCStream startup. The fresh
    // AX read below must still agree with the current CG inventory exactly.
    if let changed = streamWindowMetadataMismatch(previousSourceWindow, previousWindow,
                                                  allowZIndexChange: true) {
        return .failure(.axWindowMetadataChanged(side: .previous, field: changed))
    }
    if let changed = streamWindowMetadataMismatch(freshWindow, previousWindow, allowZIndexChange: true) {
        return .failure(.axWindowMetadataChanged(side: .fresh, field: changed))
    }
    guard previousWindow.kind == "window", !previousWindow.modal else {
        return .failure(.selectedAXWindowUnsupported)
    }
    guard previousWindow.owner_bundle_id == previous.read.structure.app.bundle_id else {
        return .failure(.previousAXWindowOwnerChanged)
    }
    guard freshWindow.kind == "window", !freshWindow.modal else {
        return .failure(.freshAXWindowUnsupported)
    }
    guard freshWindow.owner_bundle_id == fresh.read.structure.app.bundle_id else {
        return .failure(.axWindowMetadataChanged(side: .fresh, field: .owner))
    }
    guard streamHasSelectedStandardRoot(previous.read.structure, window: previousWindow) else {
        return .failure(.previousStandardAXRootInvalid)
    }
    guard streamHasSelectedStandardRoot(fresh.read.structure, window: freshWindow) else {
        return .failure(.freshStandardAXRootInvalid)
    }
    let previousPrivacy = captureReadPrivacyStatus(previous.read, window: previousWindow)
    guard previousPrivacy == .eligible else { return .failure(.previousAXPrivacyRejected(previousPrivacy)) }
    let freshPrivacy = captureReadPrivacyStatus(fresh.read, window: freshWindow)
    guard freshPrivacy == .eligible else { return .failure(.freshAXPrivacyRejected(freshPrivacy)) }
    guard previous.read.visiblePrivacy.map({ $0.processStamp == process }) ?? previous.read.structure.complete else {
        return .failure(.previousVisiblePrivacyProcessChanged)
    }
    guard fresh.read.visiblePrivacy.map({ $0.processStamp == process }) ?? fresh.read.structure.complete else {
        return .failure(.freshVisiblePrivacyProcessChanged)
    }
    guard let selectedID = UInt32(String(previousWindow.window_id.dropFirst("window-".count))) else {
        return .failure(.selectedAXWindowIDInvalid)
    }
    let nativeMatches = nativeWindows.filter { $0.id == selectedID }
    guard nativeMatches.count == 1, let nativeWindow = nativeMatches.first else {
        return .failure(.nativeWindowMissingOrAmbiguous)
    }
    guard nativeWindow.pid == fresh.read.structure.app.pid else {
        return .failure(.nativeWindowProcessChanged)
    }
    guard nativeWindow.frame == freshWindow.frame else { return .failure(.nativeWindowGeometryChanged) }
    guard nativeWindow.zIndex == freshWindow.z_index else { return .failure(.nativeWindowLayerChanged) }
    return .success(freshWindow)
}

struct StreamSelectedWindowIdentity {
    let windowID: UInt32
    let processID: Int32?
    let bundleID: String?
    let frame: Rect
}

/// The admission gate for the complete post-start baseline. It consumes the
/// same AX classifier used by diagnostics, then applies only the selected
/// ScreenCaptureKit window, current app, permissions and cancellation facts.
func classifyPostStartStreamBaseline(
    axBaseline: Result<WindowInfo, StreamStartupBaselineFailure>, previousWindow: WindowInfo,
    app: AppIdentity, selectedWindow: StreamSelectedWindowIdentity,
    currentBundleID: String?, permissions: PermissionState,
    mailboxCancelled: Bool, taskCancelled: Bool
) -> Result<WindowInfo, StreamStartupBaselineFailure> {
    let freshWindow: WindowInfo
    switch axBaseline {
    case .success(let window): freshWindow = window
    case .failure(let failure): return .failure(failure)
    }
    guard let selectedID = UInt32(String(previousWindow.window_id.dropFirst("window-".count))) else {
        return .failure(.selectedAXWindowIDInvalid)
    }
    guard selectedWindow.windowID == selectedID else {
        return .failure(.selectedSCWindowIdentityChanged)
    }
    guard selectedWindow.processID == pid_t(app.pid) else {
        return .failure(.selectedSCWindowProcessChanged)
    }
    guard selectedWindow.bundleID == app.bundle_id else {
        return .failure(.selectedSCWindowBundleChanged)
    }
    guard selectedWindow.frame.approximatelyEquals(freshWindow.frame) else {
        return .failure(.selectedSCWindowGeometryChanged)
    }
    guard currentBundleID == app.bundle_id else {
        return .failure(.runtimeBundleUnavailableOrChanged)
    }
    guard permissions.accessibility else { return .failure(.accessibilityPermissionUnavailable) }
    guard permissions.screen_capture else { return .failure(.screenCapturePermissionUnavailable) }
    guard !mailboxCancelled else { return .failure(.mailboxCancelled) }
    guard !taskCancelled else { return .failure(.taskCancelled) }
    return .success(freshWindow)
}

/// Compatibility helper for focused Source self-tests. Production uses the
/// typed result directly so the closed diagnostic and the guard share logic.
func streamStartupBaselineWindow(previous: AXSessionRead, previousWindow: WindowInfo,
                                 fresh: AXSessionRead, expectedSessionEpoch: UInt64,
                                 streamStartedNs: UInt64, currentProcess: ProcessStamp?,
                                 nativeWindows: [NativeWindow]) -> WindowInfo? {
    guard case .success(let window) = classifyStreamStartupBaseline(previous: previous,
              previousWindow: previousWindow, fresh: fresh, expectedSessionEpoch: expectedSessionEpoch,
              streamStartedNs: streamStartedNs, currentProcess: currentProcess,
              nativeWindows: nativeWindows) else { return nil }
    return window
}

private func streamWindowMetadataMismatch(_ actual: WindowInfo, _ expected: WindowInfo,
                                          allowZIndexChange: Bool = false) -> StreamStartupWindowMetadataField? {
    guard actual.window_id == expected.window_id else { return .identity }
    guard actual.title == expected.title else { return .title }
    guard actual.frame == expected.frame else { return .geometry }
    guard allowZIndexChange || actual.z_index == expected.z_index else { return .layer }
    guard actual.kind == expected.kind else { return .kind }
    guard actual.modal == expected.modal else { return .modal }
    guard actual.owner_bundle_id == expected.owner_bundle_id else { return .owner }
    return nil
}

private func streamHasSelectedStandardRoot(_ structure: Structure, window: WindowInfo) -> Bool {
    let roots = structure.objects.filter { $0.window_id == window.window_id && $0.parent == nil }
    guard roots.count == 1, let root = roots.first else { return false }
    return root.role == "AXWindow" && root.subrole == "AXStandardWindow"
        && root.frame == window.frame && root.title == window.title && !root.secure
}

/// The fixed AX identity used if an already-published pixel stream loses
/// foreground while its native watch remains alive. It binds only read scope;
/// it contains no pixel, input, or action authority.
struct StreamFocusContinuationAnchor: Sendable {
    let appBundleID: String
    let appPID: UInt32
    let window: WindowInfo
    let rootRef: String
    let sourceSessionID: String
    let sessionEpoch: UInt64
    let process: ProcessStamp
    let identityBoundary: SourceIdentityBoundary
    let tableScope: TableScopeSearchRequest?
    let readFinishedNS: UInt64
}

func streamFocusSelectedWindowMatches(_ selected: StreamSelectedWindowIdentity,
                                      anchor: StreamFocusContinuationAnchor) -> Bool {
    guard let selectedID = UInt32(String(anchor.window.window_id.dropFirst("window-".count))) else { return false }
    return selected.windowID == selectedID
        && selected.processID == pid_t(anchor.appPID)
        && selected.bundleID == anchor.appBundleID
        && selected.frame.approximatelyEquals(anchor.window.frame)
}

private func streamFocusWindow(_ reading: AXSessionRead, matching expected: WindowInfo) -> WindowInfo? {
    let matches = reading.read.structure.windows.filter { $0.window_id == expected.window_id }
    guard matches.count == 1, let window = matches.first,
          streamWindowMetadataMismatch(window, expected, allowZIndexChange: true) == nil else { return nil }
    return window
}

private func streamFocusRootRef(_ reading: AXSessionRead, window: WindowInfo) -> String? {
    let roots = reading.read.structure.objects.filter { $0.window_id == window.window_id && $0.parent == nil }
    guard roots.count == 1, let root = roots.first,
          root.role == "AXWindow", root.subrole == "AXStandardWindow",
          root.window_id == window.window_id, root.frame == window.frame,
          root.title == window.title, !root.secure, !root.instance_ref.isEmpty else { return nil }
    return root.instance_ref
}

private func streamFocusScopeMatches(_ structure: Structure, pid: UInt32,
                                     windowID: String, scope: TableScopeSearchRequest?,
                                     lost: Bool) -> Bool {
    guard let scope else { return structure.table_scope_search == nil }
    guard let search = structure.table_scope_search,
          search.requested_scope == scope,
          search.process_id == pid,
          search.window_id == windowID else { return false }
    if lost {
        guard case .incomplete(let reason) = search.state,
              reason == "target_not_frontmost", search.candidates.isEmpty else { return false }
    } else {
        guard case .complete = search.state, search.candidates.count == 1,
              let candidate = search.candidates.first,
              candidate.table_instance_ref != candidate.scroll_container_instance_ref,
              candidate.scroll_path.count == scope.scroll_path.count,
              candidate.scroll_path.map(\.label) == scope.labels,
              candidate.scroll_path.last?.instance_ref == candidate.scroll_container_instance_ref,
              TableScopeSearchValidation.headersMatch(candidate.column_headers,
                                                       requested: scope.column_headers) else { return false }
    }
    return true
}

private func streamFocusNativeWindowMatches(_ windows: [NativeWindow], window: WindowInfo,
                                            pid: UInt32, requireLayer: Bool) -> Bool {
    guard let id = UInt32(String(window.window_id.dropFirst("window-".count))) else { return false }
    let matches = windows.filter { $0.id == id }
    guard matches.count == 1, let native = matches.first,
          native.pid == pid, native.frame == window.frame else { return false }
    return !requireLayer || native.zIndex == window.z_index
}

private func streamFocusReadHasNoOtherPrivacyBoundary(_ reading: AXSessionRead) -> Bool {
    let structure = reading.read.structure
    return reading.read.secureFrames.isEmpty
        && !structure.objects.contains(where: { $0.secure || $0.role == "AXMenu" })
        && structure.menu_context == nil && structure.menu_anchors.isEmpty
        && !structure.windows.contains(where: \.modal)
        && (structure.complete ? structure.incomplete_reason == nil
            : structure.incomplete_reason == scopedTableRowsOmittedReason)
}

/// Admit the latest usable active read as the fixed root/window anchor. A
/// later focus-return read must match this retained Source identity exactly.
func streamFocusContinuationAnchor(reading: AXSessionRead, app: AppIdentity,
                                   fixedWindow: WindowInfo? = nil,
                                   expectedRootRef: String? = nil,
                                   expectedSessionID: String? = nil,
                                   expectedBoundary: SourceIdentityBoundary? = nil,
                                   expectedSessionEpoch: UInt64,
                                   tableScope: TableScopeSearchRequest?,
                                   currentProcess: ProcessStamp?, currentBundleID: String?,
                                   permissions: PermissionState,
                                   nativeWindows: [NativeWindow]) -> StreamFocusContinuationAnchor? {
    let windows: [WindowInfo]
    if let context = reading.read.structure.window_context {
        windows = reading.read.structure.windows.filter { $0.window_id == context.origin_window_id }
    } else {
        windows = []
    }
    guard permissions.accessibility, permissions.screen_capture,
          currentBundleID == app.bundle_id,
          let currentProcess, currentProcess.seconds > 0, currentProcess.micros < 1_000_000,
          !reading.read.structure.app.bundle_id.isEmpty,
          reading.read.structure.app.bundle_id == app.bundle_id,
          reading.read.structure.app.pid == app.pid,
          reading.read.finished > reading.read.started,
          reading.read.privacyRejection == nil,
          reading.captureRootContinuous == true,
          reading.observer_root_available,
          streamFocusReadHasNoOtherPrivacyBoundary(reading),
          let boundary = reading.identity_boundary, boundary.generation > 0,
          expectedBoundary == nil || boundary == expectedBoundary,
          let context = reading.read.structure.window_context,
          !context.source_session_id.isEmpty,
          context.source_session_id == boundary.namespace,
          expectedSessionID == nil || context.source_session_id == expectedSessionID,
          context.session_epoch == expectedSessionEpoch,
          context.process.pid == app.pid,
          context.process.start_seconds == currentProcess.seconds,
          context.process.start_micros == currentProcess.micros,
          context.origin_window_id.hasPrefix("window-"),
          context.origin_window_frame.valid,
          reading.read.structure.active_layer == context.origin_window_id,
          streamFocusScopeMatches(reading.read.structure, pid: app.pid,
                                  windowID: context.origin_window_id, scope: tableScope, lost: false),
          windows.count == 1, let window = windows.first,
          context.origin_window_frame == window.frame,
          window.kind == "window", !window.modal, window.owner_bundle_id == app.bundle_id,
          fixedWindow.map({ streamWindowMetadataMismatch(window, $0, allowZIndexChange: true) == nil }) ?? true,
          let rootRef = streamFocusRootRef(reading, window: window),
          expectedRootRef == nil || rootRef == expectedRootRef,
          captureReadPrivacyEligible(reading.read, window: window),
          streamFocusNativeWindowMatches(nativeWindows, window: window, pid: app.pid, requireLayer: true) else {
        return nil
    }
    return StreamFocusContinuationAnchor(appBundleID: app.bundle_id, appPID: app.pid,
        window: window, rootRef: rootRef, sourceSessionID: context.source_session_id,
        sessionEpoch: expectedSessionEpoch, process: currentProcess,
        identityBoundary: boundary, tableScope: tableScope, readFinishedNS: reading.read.finished)
}

/// The sole recoverable post-pixel failure is a foreground loss that retains
/// the same process, identity generation, selected standard-window root, and
/// exact scoped-table failure. This read is never published.
func streamFocusLossReadEligible(_ reading: AXSessionRead,
                                 anchor: StreamFocusContinuationAnchor,
                                 retirementNs: UInt64,
                                 currentProcess: ProcessStamp?, currentBundleID: String?,
                                 permissions: PermissionState,
                                 nativeWindows: [NativeWindow]) -> Bool {
    let structure = reading.read.structure
    guard retirementNs > 0, anchor.readFinishedNS > 0, anchor.readFinishedNS <= retirementNs,
          reading.read.started > anchor.readFinishedNS,
          reading.read.finished > reading.read.started, reading.read.finished <= retirementNs,
          permissions.accessibility, permissions.screen_capture,
          currentBundleID == anchor.appBundleID,
          currentProcess == anchor.process,
          structure.app.bundle_id == anchor.appBundleID, structure.app.pid == anchor.appPID,
          reading.read.privacyRejection == .notFrontmost,
          reading.identity_boundary == anchor.identityBoundary,
          reading.captureRootContinuous != false,
          reading.observer_root_available,
          structure.window_context == nil, structure.active_layer == nil,
          streamFocusReadHasNoOtherPrivacyBoundary(reading),
          streamFocusScopeMatches(structure, pid: anchor.appPID,
                                  windowID: anchor.window.window_id, scope: anchor.tableScope, lost: true),
          let window = streamFocusWindow(reading, matching: anchor.window),
          let rootRef = streamFocusRootRef(reading, window: window), rootRef == anchor.rootRef,
          streamFocusNativeWindowMatches(nativeWindows, window: window, pid: anchor.appPID, requireLayer: false) else {
        return false
    }
    return true
}

/// Reacquire only a fresh active AX read after the retirement boundary. The
/// reader's retained CF root token, identity generation, exact scope census,
/// and current CG window must all match; this never restarts pixel capture.
func streamFocusRecoveryWindow(anchor: StreamFocusContinuationAnchor,
                               lostRead: AXSessionRead, retirementNs: UInt64,
                               fresh: AXSessionRead,
                               currentProcess: ProcessStamp?, currentBundleID: String?,
                               permissions: PermissionState,
                               mailboxCancelled: Bool, taskCancelled: Bool,
                               nativeWindows: [NativeWindow]) -> WindowInfo? {
    guard let currentProcess else { return nil }
    let app = AppIdentity(bundle_id: anchor.appBundleID,
                          name: fresh.read.structure.app.name, pid: anchor.appPID)
    guard streamFocusLossReadEligible(lostRead, anchor: anchor, retirementNs: retirementNs,
              currentProcess: anchor.process, currentBundleID: anchor.appBundleID,
              permissions: permissions, nativeWindows: nativeWindows),
          fresh.read.started > retirementNs, fresh.read.finished > fresh.read.started,
          !mailboxCancelled, !taskCancelled,
          let recovered = streamFocusContinuationAnchor(reading: fresh, app: app,
              fixedWindow: anchor.window, expectedRootRef: anchor.rootRef,
              expectedSessionID: anchor.sourceSessionID, expectedBoundary: anchor.identityBoundary,
              expectedSessionEpoch: anchor.sessionEpoch, tableScope: anchor.tableScope,
              currentProcess: currentProcess, currentBundleID: currentBundleID,
              permissions: permissions, nativeWindows: nativeWindows),
          recovered.readFinishedNS > retirementNs else { return nil }
    return recovered.window
}

func streamRefreshSampleEligible(_ metadata: StreamSampleMetadata, boundary: UInt64, width: Int, height: Int) -> Bool {
    guard boundary > 0 else { return true }
    return metadata.status == "complete" && metadata.displayNs.map { $0 > boundary && $0 <= metadata.receivedNs } == true
        && metadata.width == width && metadata.height == height
}

func streamRefreshTransitionDiscardable(_ metadata: StreamSampleMetadata, boundary: UInt64, width: Int, height: Int) -> Bool {
    // Only known normal clocked transitions are discardable. Invalid clock
    // fields continue into the normal fatal timestamp validation path.
    guard boundary > 0, metadata.status == "complete", metadata.displayTicks.map({ $0 > 0 }) == true,
          let display = metadata.displayNs, display > 0,
          display <= metadata.receivedNs else { return false }
    return display <= boundary || (metadata.width == max(1, width / 2) && metadata.height == max(1, height / 2))
}

func streamRefreshBatchUnsafe(_ status: StreamSampleMetadata?, boundary: UInt64) -> Bool {
    boundary > 0 && ["blank", "suspended", "stopped"].contains(status?.status ?? "")
}

func streamInitialCompleteDeadlineExpired(nowNs: UInt64, baselineFinishedNs: UInt64,
                                          timeoutNs: UInt64) -> Bool {
    baselineFinishedNs > 0 && (nowNs < baselineFinishedNs || nowNs - baselineFinishedNs >= timeoutNs)
}

private let STREAM_STARTUP_GEOMETRY_FAILURE_REASON =
    "AX target window identity or geometry changed during traversal"
private let STREAM_STARTUP_RETRY_INTERVAL_MS = 250

func streamStartupDeadlineNs(startedNs: UInt64, timeoutMs: Int, intervalMs: Int) -> UInt64? {
    guard startedNs > 0, timeoutMs > 0, intervalMs > 0 else { return nil }
    let timeout = UInt64(timeoutMs)
    let interval = UInt64(intervalMs)
    let (requestMs, requestOverflow) = timeout.addingReportingOverflow(interval)
    let (budgetMs, graceOverflow) = requestMs.addingReportingOverflow(1_000)
    let (budgetNs, durationOverflow) = budgetMs.multipliedReportingOverflow(by: 1_000_000)
    let (deadline, deadlineOverflow) = startedNs.addingReportingOverflow(budgetNs)
    guard !requestOverflow, !graceOverflow, !durationOverflow, !deadlineOverflow else { return nil }
    return deadline
}

func streamStartupRetryDelayMs(nowNs: UInt64, deadlineNs: UInt64, intervalMs: Int) -> Int? {
    guard nowNs > 0, nowNs < deadlineNs, intervalMs > 0 else { return nil }
    let remainingMs = (deadlineNs - nowNs) / 1_000_000
    guard remainingMs > 0 else { return nil }
    return min(intervalMs, Int(min(remainingMs, UInt64(Int.max))))
}

func streamStartupGeometryRetryAllowed(read: StructureRead, app: AppIdentity,
                                       expectedProcess: ProcessStamp?, currentProcess: ProcessStamp?,
                                       currentBundleID: String?, permissions: PermissionState) -> Bool {
    guard permissions.accessibility, permissions.screen_capture,
          read.privacyRejection == .scopeBoundaryChanged,
          read.structure.incomplete_reason == STREAM_STARTUP_GEOMETRY_FAILURE_REASON,
          !read.structure.complete, read.secureFrames.isEmpty,
          read.started > 0, read.finished > read.started,
          read.structure.app.pid == app.pid, read.structure.app.bundle_id == app.bundle_id,
          currentBundleID == app.bundle_id,
          let expectedProcess, expectedProcess.seconds > 0, expectedProcess.micros < 1_000_000,
          currentProcess == expectedProcess else { return false }
    return true
}

/// Failure diagnostics inspect only the already selected process/window's
/// metadata. The all-window lookup is never used to loosen the capture guard.
private func missingSelectedWindowReason(pid: UInt32, window: WindowInfo) -> String {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
          let id = UInt32(window.window_id.replacingOccurrences(of: "window-", with: "")),
          let entry = list.first(where: {
              ($0[kCGWindowOwnerPID as String] as? NSNumber)?.uint32Value == pid
              && ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id
          }) else { return "selected window disappeared from CG window metadata during processing" }
    let onScreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
    let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    return "selected window absent from on-screen capture geometry (on_screen=\(onScreen), layer=\(layer))"
}

private func exactFrameDescription(_ rect: Rect) -> String {
    "(x=\(rect.x),y=\(rect.y),w=\(rect.width),h=\(rect.height))"
}

private func streamObservationStructure(_ reading: AXSessionRead,
                                        includeWindowContext: Bool = true) -> Structure {
    var structure = reading.read.structure
    structure.identity_boundary = reading.identity_boundary
    if !includeWindowContext {
        // AX structure is useful while ScreenCaptureKit is starting, but it
        // cannot establish the native input window root until this same watch
        // has published its first genuine complete pixel frame. Once that
        // frame exists, later AX-only focus/menu observations retain the
        // established same-watch window context.
        structure.window_context = nil
    }
    if let context = reading.backgroundWindowContext {
        structure.background_window_context = NativeBackgroundWindowContext(
            window: WindowContext(source_session_id: context.source_session_id,
                session_epoch: context.session_epoch,
                process: KernelProcessIdentity(pid: context.process_id,
                    start_seconds: context.process.seconds, start_micros: context.process.micros),
                origin_window_id: context.window_id,
                origin_window_frame: context.frame,
                verified_source_sequence: 1,
                verified_observed_ms: reading.finished_unix_ms),
            hidden: .known(false), minimized: .known(false))
    } else {
        structure.background_window_context = nil
    }
    return structure
}

@MainActor
func watchSource(request: NativeRequest) async throws {
    guard let bundle = request.bundle_id, let outputDir = request.output_dir else {
        throw NativeFailure("watch requires target bundle_id and private output_dir")
    }
    guard let scope = request.watchScope else { throw NativeFailure("watch control scope unavailable") }
    let writer = StreamWriter(scope: scope)
    do {
        if request.modal_scope != nil {
            try await runModalAXWatchSource(request: request, bundle: bundle,
                scope: scope, writer: writer)
        } else if request.background_target != nil {
            try await runBackgroundAXWatchSource(request: request, bundle: bundle,
                scope: scope, writer: writer)
        } else {
            try await runWatchSource(request: request, bundle: bundle, outputDir: outputDir,
                                     scope: scope, writer: writer)
        }
    } catch {
        try? writer.terminalUnavailable(boundedText(String(describing: error)))
        throw WatchTerminalFailure()
    }
}

@MainActor
private func runModalAXWatchSource(request: NativeRequest, bundle: String,
                                   scope: NativeWatchScope, writer: StreamWriter) async throws {
    guard let modalScope = request.modal_scope, request.validModalScope(),
          let modalParentWindowID = request.modal_parent_window_id,
          modalWindowReferenceIsValid(modalParentWindowID),
          request.background_target == nil, request.table_scope == nil,
          request.row_popup_scope == nil, request.text_policy == nil else {
        throw NativeFailure("modal AX-only watch scope is invalid")
    }
    let controlReader = try WatchControlReader(scope: scope)
    defer { controlReader.stop() }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
        .filter { !$0.isTerminated && (request.pid == nil || UInt32($0.processIdentifier) == request.pid) }
    guard apps.count == 1, let target = apps.first,
          bundle == mvpFixtureBundleID,
          target.bundleIdentifier == bundle else {
        try writer.health(source: "ax", state: "unavailable",
            reason: "registered modal fixture target is missing or ambiguous")
        throw NativeFailure("registered modal fixture target is missing or ambiguous")
    }
    let app = AppIdentity(bundle_id: bundle, name: boundedText(target.localizedName ?? bundle),
        pid: UInt32(target.processIdentifier))
    let session = AXSession(app: app, request: request)
    defer { Task { await session.close() } }
    var lastPublishedAnchor: ModalMenuAnchor?

    func emitObservation(_ reading: AXSessionRead) throws {
        guard reading.clock_pair_valid else {
            throw NativeFailure("modal Source read did not produce a bounded clock pair")
        }
        let sequence = writer.next()
        var structure = streamObservationStructure(reading)
        var choiceOpener: ModalMenuAnchor?
        var modalAnchorMismatch = false
        if let modal = structure.modal_context {
            switch modal.menu_stage {
            case .anchor(let anchor):
                if let previous = lastPublishedAnchor, previous.sameIdentity(anchor) {
                    choiceOpener = nil
                }
            case .choice(let context):
                guard let previous = lastPublishedAnchor, previous.sameIdentity(context.opener) else {
                    modalAnchorMismatch = true
                    structure.modal_context = nil
                    structure.modal_completion_context = nil
                    break
                }
                choiceOpener = previous
            case nil:
                break
            }
        }
        structure.normalizeSourceProvenance(sequence: sequence,
            observedMS: reading.finished_unix_ms, modalChoiceOpener: choiceOpener)
        if modalAnchorMismatch { lastPublishedAnchor = nil }
        else if structure.modal_parent_activation_context != nil {
            lastPublishedAnchor = nil
        }
        else if case .anchor(let anchor)? = structure.modal_context?.menu_stage {
            lastPublishedAnchor = anchor
        } else if let modal = structure.modal_context, modal.menu_stage == nil,
                  modal.allowed_scope.kind == .setReminderCategory {
            lastPublishedAnchor = nil
        }
        var ocr = Ocr()
        ocr.complete = false
        ocr.reason = "not captured"
        let validModalEvidence = reading.read.modalScopedReadEligible
            && (structure.modal_context != nil || structure.modal_completion_context != nil
                || structure.modal_parent_activation_context != nil)
        var errors: [String] = []
        if modalAnchorMismatch {
            errors.append("modal menu opener did not match the previously published anchor")
        } else if !validModalEvidence {
            errors.append(reading.read.structure.incomplete_reason ?? "modal Source boundary unavailable")
        }
        let permissions = SourceMain.preflight()
        try SourceMain.emit(StreamObservationResponse(stream_id: writer.id, sequence: sequence,
            received_uptime_ns: reading.read.finished, received_unix_ms: reading.finished_unix_ms,
            permissions: permissions, structure: structure,
            structure_started_uptime_ns: reading.read.started,
            structure_finished_uptime_ns: reading.read.finished,
            structure_started_unix_ms: reading.started_unix_ms,
            structure_finished_unix_ms: reading.finished_unix_ms,
            frame_ref: nil, tree_revision: reading.tree_revision,
            observer_revision: reading.observer_revision,
            observer_available: reading.observer_root_available,
            observer_reason: reading.observer_reason, ocr: ocr, errors: errors))
        try writer.health(source: "ax", state: validModalEvidence ? "available" : "degraded",
            reason: validModalEvidence ? nil : reading.read.structure.incomplete_reason,
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try writer.health(source: "ax_observer",
            state: reading.read.structure.observer_coverage.state.rawValue,
            reason: reading.observer_reason,
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try writer.health(source: "screenshot", state: "unavailable",
            reason: "modal-scoped Source does not capture pixels",
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try writer.health(source: "ocr", state: "unavailable", reason: ocr.reason,
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        _ = modalScope
        _ = modalParentWindowID
    }

    var reading = await session.read(frontmostPID:
        NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
    try emitObservation(reading)
    var nextReadNs = uptimeNs() + UInt64(request.interval) * 1_000_000
    while !Task.isCancelled {
        switch controlReader.mailbox.next() {
        case .ownedFirstSave:
            throw NativeFailure("first-save Source control reached the modal watch")
        case .capture(let control):
            try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                nextSequence: { writer.next() }, code: .captureUnavailable))
            controlReader.mailbox.finish(control.requestID)
        case .cancel(let requestID):
            controlReader.mailbox.finish(requestID)
        case .rejected(let control, let code):
            try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                nextSequence: { writer.next() }, code: code))
        case .failed:
            throw NativeFailure("modal Source control channel failed")
        case .inputClosed:
            return
        case nil:
            break
        }
        if uptimeNs() >= nextReadNs {
            reading = await session.read(frontmostPID:
                NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
            try emitObservation(reading)
            nextReadNs = uptimeNs() + UInt64(request.interval) * 1_000_000
            guard NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier == app.bundle_id else {
                throw NativeFailure("modal Source fixture process exited during its watch")
            }
        }
        try await Task.sleep(for: .milliseconds(20))
    }
}

@MainActor
private func runWatchSource(request: NativeRequest, bundle: String, outputDir: String,
                            scope: NativeWatchScope, writer: StreamWriter) async throws {
    let controlReader = try WatchControlReader(scope: scope)
    defer { controlReader.stop() }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
        .filter { !$0.isTerminated && (request.pid == nil || UInt32($0.processIdentifier) == request.pid) }
    guard apps.count == 1, let target = apps.first else {
        try writer.health(source: "ax", state: "unavailable", reason: "watch target missing or ambiguous")
        throw NativeFailure("watch target missing or ambiguous")
    }
    let app = AppIdentity(bundle_id: bundle, name: boundedText(target.localizedName ?? bundle), pid: UInt32(target.processIdentifier))
    let startupStartedNs = uptimeNs()
    guard let startupDeadlineNs = streamStartupDeadlineNs(startedNs: startupStartedNs,
            timeoutMs: request.timeout, intervalMs: request.interval) else {
        throw NativeFailure("watch startup deadline is invalid")
    }
    let timer = SourceMain.watchdog(timeoutMS: request.timeout + request.interval + 1000)
    defer { timer.cancel() }
    let session = AXSession(app: app, request: request)
    let mailbox = StreamMailbox()
    let signals = stopSignals(mailbox: mailbox)
    defer { for source in signals { source.cancel() } }
    let startupProcess = ProcessStamp.read(pid: app.pid)
    var current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
    var readings: [AXSessionRead] = [current]
    var hasPublishedPixels = false
    var lastPublishedObservationNs: UInt64 = 0
    func remember(_ reading: AXSessionRead) {
        readings.append(reading)
        if readings.count > 4 { readings.removeFirst() }
    }
    var lastFrame: (id: String, metadata: StreamSampleMetadata)?
    var lastSeenDisplay: UInt64 = 0
    var lastFrameCallbackNs: UInt64 = 0
    var publishedGeometry: StreamGeometry?
    var assetNames: [String] = []
    var revision: UInt64 = 1
    var refreshAttempts = 0
    var refreshStartedNs: UInt64 = 0
    var initialPixelBaselineNs: UInt64 = 0
    var streamStarted: UInt64 = 0
    var modalMismatchRetired = false
    var lastRowPopupAnchor: RowPopupAnchor?
    func observation(_ reading: AXSessionRead, frameRef: String?, ocr: Ocr, errors: [String]) throws {
        guard reading.clock_pair_valid else {
            throw NativeFailure("native AX read did not produce a bounded clock pair")
        }
        let sequence = writer.next()
        var structure = streamObservationStructure(reading,
            includeWindowContext: hasPublishedPixels)
        var publishedErrors = errors
        var nextRowPopupAnchor: RowPopupAnchor?
        if var projection = structure.row_popup_edit {
            if var anchor = projection.anchor {
                anchor.verified_source_sequence = sequence
                anchor.verified_observed_ms = reading.finished_unix_ms
                projection.anchor = anchor
                nextRowPopupAnchor = anchor
            } else if var context = projection.menu_context,
                      let previous = lastRowPopupAnchor,
                      context.opener.sameIdentity(previous),
                      context.source_session_id == previous.source_session_id {
                // The menu context must cite the exact opener Source already
                // emitted in this stream, including its original raw stamps.
                context.opener = previous
                projection.menu_context = context
                nextRowPopupAnchor = previous
            } else {
                projection = RowPopupEditProjection(profile_id: projection.profile_id,
                    anchor: nil, menu_context: nil)
                if !publishedErrors.contains("row popup opener Source continuity unavailable") {
                    publishedErrors.append("row popup opener Source continuity unavailable")
                }
            }
            if (try? projection.validate()) != nil {
                structure.row_popup_edit = projection
            } else {
                structure.row_popup_edit = nil
                nextRowPopupAnchor = nil
            }
        }
        try SourceMain.emit(StreamObservationResponse(stream_id: writer.id, sequence: sequence,
            received_uptime_ns: reading.read.finished, received_unix_ms: reading.finished_unix_ms,
            permissions: SourceMain.preflight(), structure: structure,
            structure_started_uptime_ns: reading.read.started, structure_finished_uptime_ns: reading.read.finished,
            structure_started_unix_ms: reading.started_unix_ms, structure_finished_unix_ms: reading.finished_unix_ms,
            frame_ref: frameRef, tree_revision: reading.tree_revision, observer_revision: reading.observer_revision,
            observer_available: reading.observer_root_available, observer_reason: reading.observer_reason, ocr: ocr, errors: publishedErrors))
        lastRowPopupAnchor = nextRowPopupAnchor
        lastPublishedObservationNs = reading.read.finished
    }
    func emitGap(_ reason: String, dropped: UInt64 = 0,
                 ns: UInt64? = nil, wall: UInt64? = nil) throws {
        // Before the first real pixel there is no frame context to revoke. A
        // startup failure is reported as unavailable health, not a synthetic
        // gap that would clear an otherwise trusted initial Source scope.
        guard hasPublishedPixels else { return }
        try writer.gap(reason, dropped: dropped, ns: ns, wall: wall)
    }
    try observation(current, frameRef: nil, ocr: Ocr(), errors: [])
    // A window can move while AX is traversing it during launch/focus changes.
    // Retry only that exact failed-read class for the original watchdog budget;
    // none of the failed reads is promoted into a baseline or capture fact.
    while !streamReadPrivacyEligible(current.read) {
        let permissions = SourceMain.preflight()
        let retryDelay = streamStartupRetryDelayMs(nowNs: uptimeNs(), deadlineNs: startupDeadlineNs,
                                                   intervalMs: min(STREAM_STARTUP_RETRY_INTERVAL_MS, request.interval))
        guard !mailbox.cancelled, !Task.isCancelled,
              let retryDelay,
              streamStartupGeometryRetryAllowed(read: current.read, app: app,
                  expectedProcess: startupProcess, currentProcess: ProcessStamp.read(pid: app.pid),
                  currentBundleID: NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier,
                  permissions: permissions) else { break }
        try await Task.sleep(for: .milliseconds(retryDelay))
        let afterWaitPermissions = SourceMain.preflight()
        guard !mailbox.cancelled, !Task.isCancelled,
              streamStartupRetryDelayMs(nowNs: uptimeNs(), deadlineNs: startupDeadlineNs,
                  intervalMs: min(STREAM_STARTUP_RETRY_INTERVAL_MS, request.interval)) != nil,
              streamStartupGeometryRetryAllowed(read: current.read, app: app,
                  expectedProcess: startupProcess, currentProcess: ProcessStamp.read(pid: app.pid),
                  currentBundleID: NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier,
                  permissions: afterWaitPermissions) else { break }
        let next = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
        guard uptimeNs() < startupDeadlineNs, !mailbox.cancelled, !Task.isCancelled else { break }
        current = next
        remember(next)
        let readErrors = next.read.structure.incomplete_reason.map { [$0] } ?? []
        try observation(next, frameRef: nil, ocr: Ocr(), errors: readErrors)
    }
    let initialPermissions = SourceMain.preflight()
    guard var window = observationWindow(current.read.structure),
          captureReadPrivacyEligible(current.read, window: window),
          initialPermissions.accessibility, initialPermissions.screen_capture else {
        // Private text can withhold pixels while the window metadata remains
        // readable. Keep the AX worker alive so a later operator authorization
        // is based on a current window. No value or screenshot is promoted.
        let withheld = initialWatchFailure(current.read, permissions: initialPermissions)
        try writer.health(source: "screenshot", state: "unavailable", reason: withheld)
        while !mailbox.cancelled && SourceMain.preflight().accessibility {
            timer.schedule(deadline: .now() + .milliseconds(request.timeout + request.interval + 1000))
            try await Task.sleep(for: .milliseconds(request.interval))
            if mailbox.cancelled { break }
            current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
            try observation(current, frameRef: nil, ocr: Ocr(), errors: [withheld])
            try writer.health(source: "ax", state: current.read.structure.complete ? "available" : "degraded",
                              reason: current.read.structure.incomplete_reason,
                              ns: current.read.finished, wall: current.finished_unix_ms)
            try writer.health(source: "ax_observer", state: current.read.structure.observer_coverage.state.rawValue,
                              reason: current.observer_reason,
                              ns: current.read.finished, wall: current.finished_unix_ms)
            guard NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier == app.bundle_id else { break }
        }
        await session.close()
        return
    }
    func retireForActiveModalMismatch(_ reading: AXSessionRead,
                                      receivedNs: UInt64? = nil,
                                      receivedWall: UInt64? = nil) throws -> Bool {
        guard streamHasActiveModalCaptureMismatch(reading.read.structure, capturedWindowID: window.window_id) else {
            return false
        }
        let reason = "active modal layer differs from captured window; stream retired"
        modalMismatchRetired = true
        lastFrame = nil
        try emitGap(reason, ns: receivedNs ?? reading.read.finished,
                    wall: receivedWall ?? reading.finished_unix_ms)
        try observation(reading, frameRef: nil, ocr: Ocr(), errors: [reason])
        try writer.health(source: "screenshot", state: "unavailable", reason: reason,
                          ns: receivedNs ?? reading.read.finished,
                          wall: receivedWall ?? reading.finished_unix_ms)
        return true
    }
    let sink = StreamSink(mailbox: mailbox)
    let stream: SCStream
    let configuration: SCStreamConfiguration
    let filter: SCContentFilter
    let selectedWindow: SCWindow
    do { (stream, configuration, filter, selectedWindow) = try await prepareStream(app: app, window: window, request: request, sink: sink) }
    catch {
        await session.close()
        throw error
    }
    var streamStopAttempted = false
    func stopStreamOnce() async throws {
        guard !streamStopAttempted else { return }
        streamStopAttempted = true
        try await stream.stopCapture()
    }
    var focusAnchor: StreamFocusContinuationAnchor?
    func refreshFocusAnchor(_ reading: AXSessionRead) {
        guard let existing = focusAnchor else { return }
        focusAnchor = streamFocusContinuationAnchor(reading: reading, app: app,
            fixedWindow: existing.window, expectedRootRef: existing.rootRef,
            expectedSessionID: existing.sourceSessionID, expectedBoundary: existing.identityBoundary,
            expectedSessionEpoch: existing.sessionEpoch, tableScope: existing.tableScope,
            currentProcess: ProcessStamp.read(pid: app.pid),
            currentBundleID: NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier,
            permissions: SourceMain.preflight(), nativeWindows: targetWindows(pid: app.pid))
            ?? existing
    }
    func drainReadOnlyControls() throws {
        while let delivery = controlReader.mailbox.next(), !mailbox.cancelled {
            switch delivery {
            case .ownedFirstSave:
                throw NativeFailure("first-save Source control reached a generic capture watch")
            case .capture(let control):
                defer { controlReader.mailbox.finish(control.requestID) }
                try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                    nextSequence: { writer.next() }, code: .captureUnavailable))
            case .cancel(let requestID):
                controlReader.mailbox.finish(requestID)
            case .inputClosed:
                mailbox.cancel()
            case .rejected(let control, let code):
                try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                    nextSequence: { writer.next() }, code: code))
            case .failed:
                try writer.health(source: "ax", state: "unavailable",
                    reason: "watch control input failed its bounded scope or concurrency contract")
                try writer.health(source: "screenshot", state: "unavailable",
                    reason: "watch control unavailable")
                mailbox.cancel()
            }
        }
    }
    func continueReadOnlyAfterRowPopupMenu(scope rowScope: RowPopupScopeRequest,
                                           windowID: String,
                                           windowFrame: Rect,
                                           identityBoundary: SourceIdentityBoundary,
                                           process: ProcessStamp) async throws {
        var nextReadNs: UInt64 = 0
        while !mailbox.cancelled && !Task.isCancelled {
            timer.schedule(deadline: .now() + .milliseconds(request.timeout + request.interval + 1000))
            try drainReadOnlyControls()
            if mailbox.cancelled || Task.isCancelled { break }
            let permissions = SourceMain.preflight()
            let bundleID = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
            guard permissions.accessibility, bundleID == app.bundle_id,
                  ProcessStamp.read(pid: app.pid) == process else {
                try writer.health(source: "ax", state: "unavailable",
                    reason: "LIST-04 AX-only watch lost permission or exact target process identity")
                break
            }
            if uptimeNs() >= nextReadNs {
                let fresh = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication
                    .map { UInt32($0.processIdentifier) })
                let eligible = rowPopupAXContinuationReadEligible(fresh, scope: rowScope,
                    windowID: windowID, windowFrame: windowFrame,
                    identityBoundary: identityBoundary, process: process)
                current = fresh
                remember(fresh)
                if !eligible {
                    let reason = "LIST-04 AX-only watch lost its exact row, window, process or Source identity boundary"
                    try observation(fresh, frameRef: nil, ocr: Ocr(), errors: [reason])
                    try writer.health(source: "ax", state: "unavailable", reason: reason,
                                      ns: fresh.read.finished, wall: fresh.finished_unix_ms)
                    break
                }
                try observation(fresh, frameRef: nil, ocr: Ocr(), errors: [])
                try writer.health(source: "ax", state: "available",
                    reason: "LIST-04 same-session scoped AX watch remains active",
                    ns: fresh.read.finished, wall: fresh.finished_unix_ms)
                try writer.health(source: "ax_observer",
                    state: fresh.read.structure.observer_coverage.state.rawValue,
                    reason: fresh.observer_reason,
                    ns: fresh.read.finished, wall: fresh.finished_unix_ms)
                nextReadNs = uptimeNs() + UInt64(request.interval) * 1_000_000
            }
            try await Task.sleep(for: .milliseconds(min(50, max(10, request.interval))))
        }
    }
    func retireForRowPopupMenu(_ reading: AXSessionRead) async throws -> Bool {
        guard let rowScope = request.row_popup_scope,
              let projection = reading.read.structure.row_popup_edit,
              let menuContext = projection.menu_context else { return false }
        let matchingWindows = reading.read.structure.windows.filter {
            $0.window_id == menuContext.opener.origin_window_id
        }
        guard matchingWindows.count == 1, let window = matchingWindows.first else { return false }

        let anchorProcess = ProcessStamp(seconds: menuContext.opener.process.start_seconds,
            micros: menuContext.opener.process.start_micros)
        let readEligible: Bool
        if let identityBoundary = reading.identity_boundary {
            readEligible = rowPopupWatchReadEligible(reading, scope: rowScope,
                    windowID: menuContext.opener.origin_window_id)
                && ProcessStamp.read(pid: app.pid) == anchorProcess
                && rowPopupAXContinuationReadEligible(reading, scope: rowScope,
                    windowID: menuContext.opener.origin_window_id,
                    windowFrame: window.frame, identityBoundary: identityBoundary,
                    process: anchorProcess)
        } else {
            readEligible = false
        }

        // A menu proof retires pixels even if the subsequent AX-only gate
        // fails. It can never use this menu read to renew capture privacy.
        mailbox.retire()
        lastFrame = nil
        try emitGap("LIST-04 popup opened; pixel stream permanently retired for this watch")
        try observation(reading, frameRef: nil, ocr: Ocr(),
            errors: readEligible ? [] : ["LIST-04 popup read failed its same-session AX-only continuation gate"])
        try writer.health(source: "screenshot", state: "unavailable",
            reason: "LIST-04 popup opened; this watch is permanently AX-only",
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try writer.health(source: "ocr", state: "unavailable",
            reason: "pixel stream retired after scoped LIST-04 popup opened",
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try await stopStreamOnce()
        guard readEligible, let identityBoundary = reading.identity_boundary else {
            try writer.health(source: "ax", state: "unavailable",
                reason: "LIST-04 popup read did not preserve its exact AX identity boundary",
                ns: reading.read.finished, wall: reading.finished_unix_ms)
            return true
        }
        try writer.health(source: "ax", state: "available",
            reason: "LIST-04 same-session scoped AX watch remains active",
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try await continueReadOnlyAfterRowPopupMenu(scope: rowScope,
            windowID: menuContext.opener.origin_window_id, windowFrame: window.frame,
            identityBoundary: identityBoundary,
            process: ProcessStamp(seconds: menuContext.opener.process.start_seconds,
                micros: menuContext.opener.process.start_micros))
        return true
    }
    func continueReadOnlyAfterFocusLoss(_ initialLostRead: AXSessionRead) async throws {
        guard let retirementClock = boundedNativeClockPair() else {
            throw NativeFailure("native focus-loss retirement clock pair was unstable")
        }
        let retirementNs = retirementClock.uptimeNs
        let retirementWall = retirementClock.unixMs
        let anchor = focusAnchor

        // Retire before awaiting ScreenCaptureKit so no callback can republish
        // queued or late pixels. This does not cancel the shared AX watch.
        mailbox.retire()
        lastFrame = nil
        try emitGap("target window lost foreground; pixel stream retired",
                    ns: retirementNs, wall: retirementWall)
        try writer.health(source: "screenshot", state: "unavailable",
                          reason: "target window lost foreground; this watch remains AX-only",
                          ns: retirementNs, wall: retirementWall)
        try writer.health(source: "ocr", state: "unavailable",
                          reason: "pixel stream retired after foreground loss",
                          ns: retirementNs, wall: retirementWall)
        try writer.health(source: "ax", state: "unavailable",
                          reason: "waiting for the same AX window to regain foreground",
                          ns: retirementNs, wall: retirementWall)
        try await stopStreamOnce()

        let permissions = SourceMain.preflight()
        let currentProcess = ProcessStamp.read(pid: app.pid)
        let currentBundle = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
        let selectedIdentity = StreamSelectedWindowIdentity(windowID: selectedWindow.windowID,
            processID: selectedWindow.owningApplication?.processID,
            bundleID: selectedWindow.owningApplication?.bundleIdentifier,
            frame: Rect(selectedWindow.frame))
        guard var activeAnchor = anchor,
              streamFocusSelectedWindowMatches(selectedIdentity, anchor: activeAnchor),
              streamFocusLossReadEligible(initialLostRead, anchor: activeAnchor,
                  retirementNs: retirementNs, currentProcess: currentProcess,
                  currentBundleID: currentBundle, permissions: permissions,
                  nativeWindows: targetWindows(pid: app.pid)) else { return }
        var lostRead = initialLostRead
        var lostBoundary = retirementNs
        var awaitingFocusRecovery = true
        var nextReadNs: UInt64 = 0

        while !mailbox.cancelled && !Task.isCancelled {
            timer.schedule(deadline: .now() + .milliseconds(request.timeout + request.interval + 1000))
            try drainReadOnlyControls()
            if mailbox.cancelled || Task.isCancelled { break }
            let currentPermissions = SourceMain.preflight()
            let currentBundleID = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
            let process = ProcessStamp.read(pid: app.pid)
            guard currentPermissions.accessibility, currentPermissions.screen_capture,
                  currentBundleID == app.bundle_id, process == activeAnchor.process else {
                try writer.health(source: "ax", state: "unavailable",
                    reason: "read-only focus watch lost permission or target process identity")
                break
            }
            if uptimeNs() >= nextReadNs {
                let fresh = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication
                    .map { UInt32($0.processIdentifier) })
                let readProcess = ProcessStamp.read(pid: app.pid)
                let readBundleID = NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier
                let readPermissions = SourceMain.preflight()
                if fresh.read.privacyRejection == .notFrontmost {
                    let nextLostBoundary = uptimeNs()
                    guard streamFocusLossReadEligible(fresh, anchor: activeAnchor,
                              retirementNs: nextLostBoundary, currentProcess: readProcess,
                              currentBundleID: readBundleID, permissions: readPermissions,
                              nativeWindows: targetWindows(pid: app.pid)) else {
                        try writer.health(source: "ax", state: "unavailable",
                            reason: "read-only focus watch identity or privacy boundary changed")
                        break
                    }
                    lostRead = fresh
                    lostBoundary = nextLostBoundary
                    awaitingFocusRecovery = true
                } else {
                    let freshNativeWindows = targetWindows(pid: app.pid)
                    let recoveredWindow = awaitingFocusRecovery
                        ? streamFocusRecoveryWindow(anchor: activeAnchor, lostRead: lostRead,
                            retirementNs: lostBoundary, fresh: fresh, currentProcess: readProcess,
                            currentBundleID: readBundleID, permissions: readPermissions,
                            mailboxCancelled: mailbox.cancelled, taskCancelled: Task.isCancelled,
                            nativeWindows: freshNativeWindows)
                        : (fresh.read.started > activeAnchor.readFinishedNS
                            ? activeAnchor.window : nil)
                    guard let recoveredWindow,
                          let recoveredAnchor = streamFocusContinuationAnchor(reading: fresh, app: app,
                              fixedWindow: activeAnchor.window, expectedRootRef: activeAnchor.rootRef,
                              expectedSessionID: activeAnchor.sourceSessionID,
                              expectedBoundary: activeAnchor.identityBoundary,
                              expectedSessionEpoch: activeAnchor.sessionEpoch,
                              tableScope: activeAnchor.tableScope, currentProcess: readProcess,
                              currentBundleID: readBundleID, permissions: readPermissions,
                              nativeWindows: freshNativeWindows),
                          recoveredAnchor.window.window_id == recoveredWindow.window_id else {
                        try writer.health(source: "ax", state: "unavailable",
                            reason: "read-only focus watch could not revalidate its original AX root")
                        break
                    }
                    activeAnchor = recoveredAnchor
                    focusAnchor = recoveredAnchor
                    awaitingFocusRecovery = false
                    current = fresh
                    try observation(fresh, frameRef: nil, ocr: Ocr(), errors: [])
                    try writer.health(source: "ax",
                        state: fresh.read.structure.complete ? "available" : "degraded",
                        reason: fresh.read.structure.incomplete_reason,
                        ns: fresh.read.finished, wall: fresh.finished_unix_ms)
                    try writer.health(source: "ax_observer",
                        state: fresh.read.structure.observer_coverage.state.rawValue,
                        reason: fresh.observer_reason,
                        ns: fresh.read.finished, wall: fresh.finished_unix_ms)
                    // Screenshot and OCR stay unavailable for the remaining
                    // lifetime of this watch; recovery is AX-only.
                }
                nextReadNs = uptimeNs() + UInt64(request.interval) * 1_000_000
            }
            try await Task.sleep(for: .milliseconds(min(50, max(10, request.interval))))
        }
    }
    // Native titlebar children can finish materializing when ScreenCaptureKit
    // first enumerates the target. Establish a stable pre-start AX baseline,
    // then refresh it against a new read after SCStream starts and before the
    // first pixel can be published.
    do {
        for _ in 0..<3 {
            guard !mailbox.cancelled, !Task.isCancelled else {
                throw NativeFailure("watch cancelled during startup baseline")
            }
            let next = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
            let stableBaseline = streamStartupBaselineReadStable(before: current, fresh: next, window: window)
            current = next
            remember(next)
            if stableBaseline { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        if try retireForActiveModalMismatch(current) {
            mailbox.cancel()
            await session.close()
            return
        }
        guard streamStartupBaselineReadEligible(current, window: window) else {
            throw NativeFailure(preparedStreamAXBaselineFailureReason(reading: current, window: window))
        }
        try observation(current, frameRef: nil, ocr: Ocr(), errors: [])
        let baselineBeforeStream = current
        guard !mailbox.cancelled, !Task.isCancelled else {
            throw NativeFailure("watch cancelled before stream startup")
        }
        try await stream.startCapture()
        streamStarted = uptimeNs()
        // Discard callbacks queued before the post-start AX read, then do one
        // fresh, identity-bound read before accepting any pixels.
        mailbox.beginRefresh(boundary: streamStarted, width: configuration.width, height: configuration.height)
        guard !mailbox.cancelled, !Task.isCancelled else {
            throw NativeFailure("watch cancelled during startup baseline")
        }
        let fresh = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
        current = fresh
        remember(fresh)
        let currentProcess = ProcessStamp.read(pid: app.pid)
        let freshNativeWindows = targetWindows(pid: app.pid)
        let postStartPermissions = SourceMain.preflight()
        let axBaseline = classifyStreamStartupBaseline(previous: baselineBeforeStream,
            previousWindow: window, fresh: fresh, expectedSessionEpoch: scope.sessionEpoch,
            streamStartedNs: streamStarted, currentProcess: currentProcess,
            nativeWindows: freshNativeWindows)
        let selectedBaseline = StreamSelectedWindowIdentity(windowID: selectedWindow.windowID,
            processID: selectedWindow.owningApplication?.processID,
            bundleID: selectedWindow.owningApplication?.bundleIdentifier,
            frame: Rect(selectedWindow.frame))
        let postStartBaseline = classifyPostStartStreamBaseline(axBaseline: axBaseline,
            previousWindow: window, app: app, selectedWindow: selectedBaseline,
            currentBundleID: NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier,
            permissions: postStartPermissions, mailboxCancelled: mailbox.cancelled,
            taskCancelled: Task.isCancelled)
        let freshWindow: WindowInfo
        switch postStartBaseline {
        case .success(let verifiedWindow): freshWindow = verifiedWindow
        case .failure(let failure):
            let reason = postStartBaselineFailureReason(failure)
            try observation(fresh, frameRef: nil, ocr: Ocr(),
                            errors: [reason])
            try writer.health(source: "ax", state: "unavailable", reason: reason,
                              ns: fresh.read.finished, wall: fresh.finished_unix_ms)
            try writer.health(source: "screenshot", state: "unavailable", reason: reason,
                              ns: fresh.read.finished, wall: fresh.finished_unix_ms)
            throw NativeFailure(reason)
        }
        window = freshWindow
        focusAnchor = streamFocusContinuationAnchor(reading: fresh, app: app,
            fixedWindow: window, expectedSessionEpoch: scope.sessionEpoch,
            tableScope: request.table_scope, currentProcess: currentProcess,
            currentBundleID: NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier,
            permissions: postStartPermissions, nativeWindows: freshNativeWindows)
        try observation(fresh, frameRef: nil, ocr: Ocr(), errors: [])
        // Updating configuration can replace the independently audited auxiliary
        // root. Preserve the post-start baseline and wait for a real complete
        // callback displayed after it. A static window may otherwise produce
        // only idle callbacks after startup; force ScreenCaptureKit to render a
        // new full-size frame through the same bounded configuration refresh
        // used by later rebaseline recovery. The new boundary keeps any pixels
        // captured before this matching AX baseline ineligible.
        guard let startupRefreshClock = boundedNativeClockPair() else {
            throw NativeFailure("native startup refresh clock pair was unstable")
        }
        refreshStartedNs = startupRefreshClock.uptimeNs
        initialPixelBaselineNs = fresh.read.finished
        mailbox.beginRefresh(boundary: refreshStartedNs,
                             width: configuration.width, height: configuration.height)
        let startupWidth = configuration.width; let startupHeight = configuration.height
        configuration.width = max(1, startupWidth / 2); configuration.height = max(1, startupHeight / 2)
        try await stream.updateConfiguration(configuration)
        configuration.width = startupWidth; configuration.height = startupHeight
        try await stream.updateConfiguration(configuration)
        try writer.health(source: "screenshot", state: "degraded",
                          reason: "waiting for new complete pixels after startup AX baseline and bounded refresh",
                          ns: refreshStartedNs, wall: startupRefreshClock.unixMs)
    } catch {
        mailbox.cancel()
        try? await stopStreamOnce()
        await session.close()
        throw error
    }
    do {
        watchLoop: while !mailbox.cancelled {
            timer.schedule(deadline: .now() + .milliseconds(request.timeout + request.interval + 1000))
            guard SourceMain.preflight().accessibility, SourceMain.preflight().screen_capture,
                  NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier == app.bundle_id else {
                try emitGap("watch permissions or app identity changed")
                try writer.health(source: "screenshot", state: "unavailable", reason: "watch permissions or app identity changed")
                break
            }
            // Idle callbacks attest transport activity, not new pixels. They
            // cannot extend the fixed first-complete deadline or a retry budget.
            if !hasPublishedPixels && streamInitialCompleteDeadlineExpired(nowNs: uptimeNs(),
                baselineFinishedNs: initialPixelBaselineNs,
                timeoutNs: UInt64(max(request.interval * 3, 3000)) * 1_000_000) {
                try writer.health(source: "screenshot", state: "unavailable",
                                  reason: "SCStream first complete pixel deadline exceeded")
                break
            }
            let batch = mailbox.drain()
            if let error = batch.4 {
                try emitGap(error)
                try writer.health(source: "screenshot", state: "unavailable", reason: error)
                break
            }
            if streamRefreshBatchUnsafe(batch.1, boundary: refreshStartedNs) {
                lastFrame = nil
                let reason = "SCStream unsafe refresh status \(batch.1?.status ?? "unknown")"
                try emitGap(reason, dropped: batch.2)
                try writer.health(source: "screenshot", state: "unavailable", reason: reason)
                // An unsafe co-batch precedes all positive publication and
                // queue recovery; none of its queued pixels are eligible.
                break
            }
            let activity = batch.3 == 0 ? streamStarted : batch.3
            if uptimeNs() - activity > UInt64(max(request.interval * 3, 3000)) * 1_000_000 {
                try emitGap("SCStream callback deadline exceeded")
                try writer.health(source: "screenshot", state: "unavailable", reason: "SCStream callback deadline exceeded")
                break
            }
            if batch.2 > 0 {
                lastFrame = nil
                try emitGap("SCStream latest-frame queue replaced unprocessed pixels", dropped: batch.2)
                if refreshStartedNs > 0 {
                    // Discard the whole batch. A queued callback predates gap
                    // detection and cannot restore health, even at full size.
                    current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                    remember(current)
                    if try await retireForRowPopupMenu(current) { break watchLoop }
                    if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                        try await continueReadOnlyAfterFocusLoss(current)
                        break
                    }
                    if try retireForActiveModalMismatch(current) { break }
                    try observation(current, frameRef: nil, ocr: Ocr(), errors: ["refresh pixel queue gap"])
                    if current.captureRootContinuous == true
                        && streamRebaselineAllowed(current.read, window: window,
                        nativeWindows: targetWindows(pid: app.pid), refreshAttempts: refreshAttempts) {
                        refreshFocusAnchor(current)
                        refreshAttempts += 1; revision += 2
                        guard let refreshClock = boundedNativeClockPair() else {
                            throw NativeFailure("native queue-recovery clock pair was unstable")
                        }
                        refreshStartedNs = refreshClock.uptimeNs
                        let refreshStartedWall = refreshClock.unixMs
                        let width = configuration.width; let height = configuration.height
                        mailbox.beginRefresh(boundary: refreshStartedNs, width: width, height: height)
                        // Keep the selected capture surface at its original size.
                        // Resizing can recreate macOS's audited sharing indicator
                        // during every retry and prevent its privacy baseline
                        // from settling. Only a later genuine complete callback
                        // can satisfy the existing boundary and privacy checks.
                        try await stream.updateConfiguration(configuration)
                        try writer.health(source: "screenshot", state: "degraded", reason: "waiting for new complete pixels after bounded refresh queue recovery",
                                          ns: refreshStartedNs, wall: refreshStartedWall)
                        continue
                    }
                }
                try writer.health(source: "screenshot", state: "unavailable", reason: "SCStream pixel queue gap requires a new capture session")
                // The queued sample predates detecting the gap. Never restore
                // source health using that older callback's observation time.
                break
            }
            while let delivery = controlReader.mailbox.next(), !mailbox.cancelled {
                switch delivery {
                case .ownedFirstSave:
                    throw NativeFailure("first-save Source control reached a generic capture watch")
                case .capture(let control):
                    defer { controlReader.mailbox.finish(control.requestID) }
                    if request.row_popup_scope != nil {
                        current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication
                            .map { UInt32($0.processIdentifier) })
                        remember(current)
                        if try await retireForRowPopupMenu(current) { break watchLoop }
                    }
                    guard let pixels = lastFrame?.metadata else {
                        try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                            nextSequence: { writer.next() }, code: .captureUnavailable))
                        continue
                    }
                    do {
                        if let result = try await captureSameWatch(control: control, scope: scope, app: app,
                            window: window, request: request, filter: filter, selectedWindow: selectedWindow,
                            configuration: configuration, pixelMetadata: pixels, geometryRevision: revision,
                            session: session, mailbox: controlReader.mailbox,
                            didRead: { reading in current = reading; remember(reading) },
                            nextSequence: { writer.next() }) {
                            // The async capture does not attest stream liveness.
                            guard !controlReader.mailbox.isCancelled(control.requestID),
                                  mailbox.captureAllowed(nowNS: uptimeNs(), timeoutNS: UInt64(max(request.interval * 3, 3000)) * 1_000_000) else {
                                if let frame = result.frame { removeCancelledCaptureAsset(frame.png_file, outputDir: outputDir) }
                                // Discarded results already reserved one stream record sequence.
                                // Emit a correlated failure using that sequence, without a gap.
                                guard let failureClock = boundedNativeClockPair() else {
                                    throw NativeFailure("native capture result clock pair was unstable")
                                }
                                let failure = CaptureResultResponse(stream_id: result.stream_id, sequence: result.sequence,
                                    received_uptime_ns: failureClock.uptimeNs, received_unix_ms: failureClock.unixMs,
                                    watch_id: scope.watchID, request_id: control.requestID, session_epoch: scope.sessionEpoch,
                                    surface: scope.surface, status: "failed", requested_after_ms: control.afterMS,
                                    deadline_ms: control.deadlineMS, capture_started_uptime_ns: nil, capture_finished_uptime_ns: nil,
                                    capture_started_unix_ms: nil, capture_finished_unix_ms: nil,
                                    image_frame_id: nil, frame: nil, observation: nil, code: NativeCaptureResultCode.captureUnavailable.rawValue)
                                try SourceMain.emit(failure)
                                continue
                            }
                            try SourceMain.emit(result)
                        }
                    } catch let failure as WatchCaptureFailure {
                        if !controlReader.mailbox.isCancelled(control.requestID) {
                            try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                                nextSequence: { writer.next() }, code: failure.code))
                        }
                    } catch {
                        if !controlReader.mailbox.isCancelled(control.requestID) {
                            try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                                nextSequence: { writer.next() }, code: .internalError))
                        }
                    }
                case .cancel(let requestID):
                    controlReader.mailbox.finish(requestID)
                case .inputClosed:
                    mailbox.cancel()
                case .rejected(let control, let code):
                    try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                        nextSequence: { writer.next() }, code: code))
                case .failed:
                    try emitGap("watch control input failed its bounded scope or concurrency contract")
                    try writer.health(source: "screenshot", state: "unavailable", reason: "watch control unavailable")
                    mailbox.cancel()
                }
            }
            if let sample = batch.0 {
                lastFrame = nil
                let metadata = sample.metadata
                if metadata.receivedNs < lastFrameCallbackNs {
                    try emitGap("queued complete callback precedes published frame status", ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                    try writer.health(source: "screenshot", state: "unavailable", reason: "queued complete callback chronology regressed")
                    break
                }
                guard let display = metadata.displayNs, display > lastSeenDisplay,
                      display <= metadata.receivedNs,
                      metadata.receivedNs - display <= UInt64(request.timeout) * 1_000_000 else {
                    try emitGap("SCStream complete timestamp stale, replayed or unmapped", ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                    try writer.health(source: "screenshot", state: "unavailable", reason: "SCStream source clock invalid")
                    break
                }
                lastSeenDisplay = display
                // Configuration refresh can briefly deliver an intermediate
                // size. Only its restored, newly displayed pixels are eligible.
                if !streamRefreshSampleEligible(metadata, boundary: refreshStartedNs,
                                                width: configuration.width, height: configuration.height) {
                    if streamRefreshTransitionDiscardable(metadata, boundary: refreshStartedNs,
                        width: configuration.width, height: configuration.height) { continue }
                    try emitGap("SCStream unexpected refresh complete clock or geometry")
                    try writer.health(source: "screenshot", state: "unavailable", reason: "SCStream unexpected refresh complete clock or geometry")
                    break
                }
                if let geometry = publishedGeometry, geometry != StreamGeometry(metadata) {
                    try emitGap("SCStream pixel geometry or scale changed", ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                    try writer.health(source: "screenshot", state: "unavailable", reason: "SCStream geometry change requires a new capture session",
                                      ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                    break
                }
                // Callback pixels can queue while AX/OCR processes the previous
                // frame. Choose a retained AX reading that actually preceded
                // this source display time; the newest reading may be later.
                guard let before = precedingAXRead(readings, displayNs: display) else {
                    try emitGap("no retained AX baseline precedes queued frame", ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                    try writer.health(source: "screenshot", state: "unavailable", reason: "queued frame lacks a preceding AX privacy baseline")
                    break
                }
                current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                remember(current)
                if try await retireForRowPopupMenu(current) { break watchLoop }
                if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                    try await continueReadOnlyAfterFocusLoss(current)
                    break watchLoop
                }
                // Indicator creation or switching to the Operator can race a
                // global window pre/post check. Retry bounded complete reads;
                // the incomplete reading is never promoted into a fact.
                for _ in 0..<2 where !streamReadPrivacyEligible(current.read) {
                    if mailbox.cancelled { break }
                    try await Task.sleep(for: .milliseconds(50))
                    current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                    remember(current)
                    if try await retireForRowPopupMenu(current) { break watchLoop }
                    if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                        try await continueReadOnlyAfterFocusLoss(current)
                        break watchLoop
                    }
                }
                if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                    try await continueReadOnlyAfterFocusLoss(current)
                    break
                }
                if try retireForActiveModalMismatch(current, receivedNs: metadata.receivedNs,
                                                    receivedWall: metadata.receivedUnixMs) { break }
                let beforeWindow = capturedWindowRead(before.read, windowID: window.window_id)
                let afterWindow = capturedWindowRead(current.read, windowID: window.window_id)
                let currentNativeWindows = targetWindows(pid: app.pid)
                let valid = unchangedPrivacyContext(before: beforeWindow, after: afterWindow)
                    && before.captureRootContinuous == true
                    && current.captureRootContinuous == true
                    && before.read.finished <= metadata.receivedNs
                    && current.read.started >= metadata.receivedNs
                    && metadata.receivedNs - before.read.finished <= UInt64(request.timeout) * 1_000_000
                    && streamCurrentAXCGWindowMatches(current.read, window: window,
                        nativeWindows: currentNativeWindows)
                if !valid {
                    let privacySummary = captureRevalidationPrivacySummary(
                        before: beforeWindow, after: afterWindow, window: window,
                        beforeCaptureRootContinuous: before.captureRootContinuous,
                        afterCaptureRootContinuous: current.captureRootContinuous)
                    let reason = revalidationReason(before: beforeWindow, after: afterWindow,
                        metadata: metadata, window: window, request: request,
                        privacySummary: privacySummary)
                    try emitGap(reason, ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                    try observation(current, frameRef: nil, ocr: Ocr(), errors: [reason])
                    if current.captureRootContinuous == true
                        && streamRebaselineAllowed(current.read, window: window,
                        nativeWindows: targetWindows(pid: app.pid), refreshAttempts: refreshAttempts) {
                        refreshAttempts += 1; revision += 2
                        guard let refreshClock = boundedNativeClockPair() else {
                            throw NativeFailure("native rebaseline clock pair was unstable")
                        }
                        refreshStartedNs = refreshClock.uptimeNs
                        let refreshStartedWall = refreshClock.unixMs
                        let width = configuration.width; let height = configuration.height
                        mailbox.beginRefresh(boundary: refreshStartedNs, width: width, height: height)
                        // Do not recreate the sharing indicator by resizing the
                        // capture surface after a failed privacy comparison.
                        // The fresh boundary still rejects every older pixel.
                        try await stream.updateConfiguration(configuration)
                        try writer.health(source: "screenshot", state: "degraded",
                                          reason: "waiting for genuine SCStream complete after bounded configuration refresh",
                                          ns: refreshStartedNs, wall: refreshStartedWall)
                        continue
                    }
                    let terminalReason = boundedText(
                        "stream AX revalidation failed; bounded refresh exhausted or privacy unsafe; \(privacySummary)")
                    try writer.health(source: "screenshot", state: "unavailable", reason: terminalReason)
                    break
                } else if let image = sample.image() {
                    // One-window stream is configured without shadows. Surface
                    // points must be converted before checking for padding.
                    guard streamContentCoversPixels(metadata) else {
                        throw NativeFailure("SCStream content rectangle does not cover captured pixels")
                    }
                    let ocr = await recognizeText(
                        image: image,
                        window: window.frame,
                        maxBlocks: request.ocrLimit,
                        deadlineUptimeNs: metadata.receivedNs + UInt64(request.timeout) * 1_000_000
                    )
                    guard uptimeNs() - metadata.receivedNs <= UInt64(request.timeout) * 1_000_000 else {
                        throw NativeFailure("stream frame processing exceeded freshness budget")
                    }
                    current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                    remember(current)
                    if try await retireForRowPopupMenu(current) { break watchLoop }
                    if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                        try await continueReadOnlyAfterFocusLoss(current)
                        break watchLoop
                    }
                    for _ in 0..<2 where !streamReadPrivacyEligible(current.read) {
                        if mailbox.cancelled { break }
                        try await Task.sleep(for: .milliseconds(50))
                        current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                        remember(current)
                        if try await retireForRowPopupMenu(current) { break watchLoop }
                        if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                            try await continueReadOnlyAfterFocusLoss(current)
                            break watchLoop
                        }
                    }
                    if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                        try await continueReadOnlyAfterFocusLoss(current)
                        break
                    }
                    if try retireForActiveModalMismatch(current, receivedNs: metadata.receivedNs,
                                                        receivedWall: metadata.receivedUnixMs) { break }
                    guard current.captureRootContinuous == true,
                          captureReadPrivacyEligible(current.read, window: window) else {
                        let reason = "AX privacy validation unavailable before frame publication"
                        lastFrame = nil
                        try emitGap(reason, ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                        try observation(current, frameRef: nil, ocr: Ocr(), errors: [reason])
                        try writer.health(source: "screenshot", state: "unavailable", reason: reason,
                                          ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                        break
                    }
                    let publicationWindow = capturedWindowRead(current.read, windowID: window.window_id)
                    guard unchangedPrivacyContext(before: afterWindow, after: publicationWindow) else {
                        let reason = "AX privacy context changed before frame publication"
                        lastFrame = nil
                        try emitGap(reason, ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                        try observation(current, frameRef: nil, ocr: Ocr(), errors: [reason])
                        try writer.health(source: "screenshot", state: "unavailable", reason: reason,
                                          ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                        break
                    }
                    refreshFocusAnchor(current)
                    let afterProcessing = SourceMain.preflight()
                    guard afterProcessing.accessibility else { throw NativeFailure("Accessibility permission unavailable after stream processing") }
                    guard afterProcessing.screen_capture else { throw NativeFailure("Screen Recording permission unavailable after stream processing") }
                    let postProcessingNativeWindows = targetWindows(pid: app.pid)
                    guard let actual = postProcessingNativeWindows.first(where: { $0.ref == window.window_id }) else {
                        throw NativeFailure(missingSelectedWindowReason(pid: app.pid, window: window))
                    }
                    guard actual.frame == window.frame else {
                        throw NativeFailure("selected window bounds changed during processing: expected \(exactFrameDescription(window.frame)); actual \(exactFrameDescription(actual.frame))")
                    }
                    guard streamCurrentAXCGWindowMatches(current.read, window: window,
                            nativeWindows: postProcessingNativeWindows) else {
                        throw NativeFailure("selected AX and native window identity, metadata or stacking changed during processing")
                    }
                    if mailbox.cancelled { break }
                    let (file, bytes) = try savePNG(image, outputDir: outputDir)
                    let frameID = "frame-\(writer.id)-\(writer.sequence + 1)"
                    try SourceMain.emit(StreamFrameResponse(stream_id: writer.id, sequence: writer.next(),
                        received_uptime_ns: metadata.receivedNs, received_unix_ms: metadata.receivedUnixMs,
                        frame: streamFrame(metadata: metadata, window: window, app: app, revision: revision, id: frameID, bytes: bytes, file: file)))
                    hasPublishedPixels = true
                    lastFrameCallbackNs = metadata.receivedNs
                    publishedGeometry = StreamGeometry(metadata)
                    lastFrame = (frameID, metadata)
                    assetNames.append(file)
                    if assetNames.count > 8 {
                        let old = assetNames.removeFirst()
                        let dir = open(outputDir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
                        if dir >= 0 { _ = unlinkat(dir, old, 0); close(dir) }
                    }
                    try observation(current, frameRef: frameID, ocr: ocr, errors: [])
                    try writer.health(source: "screenshot", state: "available", reason: nil, ns: metadata.receivedNs, wall: metadata.receivedUnixMs)
                    try writer.health(source: "ocr", state: ocr.complete ? "available" : "degraded", reason: ocr.reason,
                                      ns: current.read.finished, wall: current.finished_unix_ms)
                    refreshStartedNs = 0
                    mailbox.endRefresh()
                } else { throw NativeFailure("SCStream owned pixel image invalid") }
            }
            // Configuration changes can deliver half-size idle metadata too.
            // No idle confirmation is published until new full COMPLETE pixels
            // have passed the refreshed AX baseline; unsafe statuses stay visible.
            if let status = batch.1, status.receivedNs >= lastFrameCallbackNs,
               !(refreshStartedNs > 0 && lastFrame == nil && ["idle", "started"].contains(status.status)) {
                if let geometry = publishedGeometry, geometry != StreamGeometry(status) {
                    try emitGap("SCStream idle/status geometry or scale changed", ns: status.receivedNs, wall: status.receivedUnixMs)
                    try writer.health(source: "screenshot", state: "unavailable", reason: "SCStream geometry change requires a new capture session",
                                      ns: status.receivedNs, wall: status.receivedUnixMs)
                    break
                }
                let reference = status.status == "idle" ? lastFrame : nil
                if reference != nil {
                    current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                    remember(current)
                    if try await retireForRowPopupMenu(current) { break watchLoop }
                    if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                        try await continueReadOnlyAfterFocusLoss(current)
                        break watchLoop
                    }
                    for _ in 0..<2 where !streamReadPrivacyEligible(current.read) {
                        if mailbox.cancelled { break }
                        try await Task.sleep(for: .milliseconds(50))
                        current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                        remember(current)
                        if try await retireForRowPopupMenu(current) { break watchLoop }
                        if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                            try await continueReadOnlyAfterFocusLoss(current)
                            break watchLoop
                        }
                    }
                    if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                        try await continueReadOnlyAfterFocusLoss(current)
                        break
                    }
                    if try retireForActiveModalMismatch(current, receivedNs: status.receivedNs,
                                                        receivedWall: status.receivedUnixMs) { break }
                    if current.captureRootContinuous != true
                        || !captureReadPrivacyEligible(current.read, window: window) {
                        let diagnostic = captureReadPrivacySummary(read: current.read,
                            captureRootContinuous: current.captureRootContinuous, window: window)
                        let reason = boundedText(
                            "AX privacy validation unavailable before cached frame; \(diagnostic)")
                        lastFrame = nil
                        try emitGap(reason, ns: status.receivedNs, wall: status.receivedUnixMs)
                        try observation(current, frameRef: nil, ocr: Ocr(), errors: [reason])
                        try writer.health(source: "screenshot", state: "unavailable", reason: reason,
                                          ns: status.receivedNs, wall: status.receivedUnixMs)
                        break
                    }
                    refreshFocusAnchor(current)
                }
                try SourceMain.emit(StreamFrameResponse(stream_id: writer.id, sequence: writer.next(),
                    received_uptime_ns: status.receivedNs, received_unix_ms: status.receivedUnixMs,
                    frame: streamFrame(metadata: status, window: window, app: app, revision: revision,
                                       id: reference?.id, pixelMetadata: reference?.metadata)))
                lastFrameCallbackNs = status.receivedNs
                if ["blank", "suspended", "stopped"].contains(status.status) {
                    lastFrame = nil
                    try writer.health(source: "screenshot", state: "unavailable", reason: "SCStream status \(status.status)",
                                      ns: status.receivedNs, wall: status.receivedUnixMs)
                    if status.status == "stopped" { break }
                }
            }
            if streamObservationIntervalElapsed(nowNs: uptimeNs(),
                    lastPublishedNs: lastPublishedObservationNs, intervalMs: request.interval) {
                current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                remember(current)
                if try await retireForRowPopupMenu(current) { break watchLoop }
                if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                    try await continueReadOnlyAfterFocusLoss(current)
                    break watchLoop
                }
                for _ in 0..<2 where !streamReadPrivacyEligible(current.read) {
                    if mailbox.cancelled { break }
                    try await Task.sleep(for: .milliseconds(50))
                    current = await session.read(frontmostPID: NSWorkspace.shared.frontmostApplication.map { UInt32($0.processIdentifier) })
                    remember(current)
                    if try await retireForRowPopupMenu(current) { break watchLoop }
                    if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                        try await continueReadOnlyAfterFocusLoss(current)
                        break watchLoop
                    }
                }
                if hasPublishedPixels, current.read.privacyRejection == .notFrontmost {
                    try await continueReadOnlyAfterFocusLoss(current)
                    break
                }
                if try retireForActiveModalMismatch(current) { break }
                if current.captureRootContinuous != true
                    || !captureReadPrivacyEligible(current.read, window: window)
                    || !streamCurrentAXCGWindowMatches(current.read, window: window,
                        nativeWindows: targetWindows(pid: app.pid)) {
                    lastFrame = nil
                    try emitGap("AX periodic validation invalidated the captured surface")
                    try writer.health(source: "screenshot", state: "unavailable", reason: "AX selected window, privacy or geometry invalid")
                    break
                }
                refreshFocusAnchor(current)
                try observation(current, frameRef: nil, ocr: Ocr(), errors: [])
                try writer.health(source: "ax", state: current.read.structure.complete ? "available" : "degraded",
                                  reason: current.read.structure.incomplete_reason,
                                  ns: current.read.finished, wall: current.finished_unix_ms)
                try writer.health(source: "ax_observer", state: current.read.structure.observer_coverage.state.rawValue,
                                  reason: current.observer_reason,
                                  ns: current.read.finished, wall: current.finished_unix_ms)
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        try await stopStreamOnce()
        await session.close()
        try writer.health(source: "screenshot", state: "unavailable",
                          reason: modalMismatchRetired ? "active modal layer differs from captured window; stream retired" : "watch stopped")
    } catch {
        mailbox.cancel()
        try? await stopStreamOnce()
        await session.close()
        if hasPublishedPixels { try? writer.gap(boundedText(String(describing: error))) }
        throw error
    }
}

@MainActor
private func runBackgroundAXWatchSource(request: NativeRequest, bundle: String,
                                        scope: NativeWatchScope, writer: StreamWriter) async throws {
    guard let backgroundTarget = request.background_target,
          backgroundTarget.valid(bundle: request.bundle_id, pid: request.pid),
          request.table_scope == nil, request.text_policy == nil else {
        throw NativeFailure("background AX-only watch request is invalid")
    }
    let controlReader = try WatchControlReader(scope: scope)
    defer { controlReader.stop() }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
        .filter { !$0.isTerminated && (request.pid == nil || UInt32($0.processIdentifier) == request.pid) }
    guard apps.count == 1, let target = apps.first else {
        try writer.health(source: "ax", state: "unavailable", reason: "background AX target missing or ambiguous")
        throw NativeFailure("background AX target missing or ambiguous")
    }
    let app = AppIdentity(bundle_id: bundle, name: boundedText(target.localizedName ?? bundle),
                          pid: UInt32(target.processIdentifier))
    let session = AXSession(app: app, request: request)
    defer { Task { await session.close() } }

    func emitObservation(_ reading: AXSessionRead) throws {
        guard reading.clock_pair_valid else {
            throw NativeFailure("native background AX read did not produce a bounded clock pair")
        }
        var ocr = Ocr()
        ocr.complete = false
        ocr.reason = "background AX-only Source does not capture OCR"
        let errors = reading.read.structure.complete ? [] : [reading.read.structure.incomplete_reason ?? "background AX read unavailable"]
        try SourceMain.emit(StreamObservationResponse(stream_id: writer.id, sequence: writer.next(),
            received_uptime_ns: reading.read.finished, received_unix_ms: reading.finished_unix_ms,
            permissions: SourceMain.preflight(), structure: streamObservationStructure(reading),
            structure_started_uptime_ns: reading.read.started, structure_finished_uptime_ns: reading.read.finished,
            structure_started_unix_ms: reading.started_unix_ms, structure_finished_unix_ms: reading.finished_unix_ms,
            frame_ref: nil, tree_revision: reading.tree_revision, observer_revision: reading.observer_revision,
            observer_available: reading.observer_root_available, observer_reason: reading.observer_reason,
            ocr: ocr, errors: errors))
        let axState = reading.read.structure.complete ? "available" : "degraded"
        try writer.health(source: "ax", state: axState,
            reason: reading.read.structure.incomplete_reason,
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try writer.health(source: "ax_observer", state: reading.read.structure.observer_coverage.state.rawValue,
            reason: reading.observer_reason,
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try writer.health(source: "screenshot", state: "unavailable",
            reason: "background AX-only Source does not capture pixels",
            ns: reading.read.finished, wall: reading.finished_unix_ms)
        try writer.health(source: "ocr", state: "unavailable",
            reason: ocr.reason, ns: reading.read.finished, wall: reading.finished_unix_ms)
    }

    var reading = await session.readBackgroundAXOnly()
    try emitObservation(reading)
    var nextReadNs = uptimeNs() + UInt64(request.interval) * 1_000_000
    while !Task.isCancelled {
        switch controlReader.mailbox.next() {
        case .ownedFirstSave:
            throw NativeFailure("first-save Source control reached the background watch")
        case .capture(let control):
            try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                nextSequence: { writer.next() }, code: .captureUnavailable))
            controlReader.mailbox.finish(control.requestID)
        case .cancel(let requestID):
            controlReader.mailbox.finish(requestID)
        case .rejected(let control, let code):
            try SourceMain.emit(failedCaptureResult(control: control, scope: scope,
                nextSequence: { writer.next() }, code: code))
        case .failed:
            throw NativeFailure("background AX watch control channel failed")
        case .inputClosed:
            return
        case nil:
            break
        }
        if uptimeNs() >= nextReadNs {
            reading = await session.readBackgroundAXOnly()
            try emitObservation(reading)
            nextReadNs = uptimeNs() + UInt64(request.interval) * 1_000_000
            guard NSRunningApplication(processIdentifier: pid_t(app.pid))?.bundleIdentifier == app.bundle_id else {
                throw NativeFailure("background AX target process exited during its watch")
            }
        }
        try await Task.sleep(for: .milliseconds(20))
    }
}

func runStreamTests() throws -> [String] {
    var uptimeSamples: [UInt64] = [100, 100_000_100, 200_000_000, 208_000_000]
    var wallSamples: [UInt64] = [1_000, 2_000]
    let retriedClock = boundedNativeClockPair(
        uptime: { uptimeSamples.removeFirst() },
        wall: { wallSamples.removeFirst() },
        maxAttempts: 2,
        maxBracketNs: 10_000_000)
    try requireTest(retriedClock == NativeClockPair(uptimeNs: 204_000_000, unixMs: 2_000),
                    "a preempted clock-pair sample retries and uses the tight bracket midpoint")
    var unstableUptimeSamples: [UInt64] = [0, 10_000_001, 20_000_000, 30_000_001]
    var unstableWallSamples: [UInt64] = [1_000, 1_001]
    let unstableClock = boundedNativeClockPair(
        uptime: { unstableUptimeSamples.removeFirst() },
        wall: { unstableWallSamples.removeFirst() },
        maxAttempts: 2,
        maxBracketNs: 10_000_000)
    try requireTest(unstableClock == nil,
                    "repeatedly wide clock brackets fail closed")

    let terminalScope = NativeWatchScope(watchID: "watch-terminal-test", sessionEpoch: 7,
                                         surface: SurfaceRef(id: "main", epoch: 7))
    guard let terminal = streamTerminalResponse(scope: terminalScope, sequence: 4,
            receivedUptimeNS: 1_200, receivedUnixMS: 1_700_000_000_000,
            reason: "SCStream startup failed") else {
        throw NativeFailure("watch terminal record fixture invalid")
    }
    let terminalWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(terminal)) as? [String: Any]
    let terminalSurface = terminalWire?["surface"] as? [String: Any]
    let terminalSequence = (terminalWire?["sequence"] as? NSNumber)?.uint64Value
    let terminalEpoch = (terminalWire?["session_epoch"] as? NSNumber)?.uint64Value
    let terminalSurfaceEpoch = (terminalSurface?["epoch"] as? NSNumber)?.uint64Value
    try requireTest((terminalWire?["protocol_version"] as? NSNumber)?.intValue == 1
                    && terminalWire?["kind"] as? String == "health"
                    && terminalWire?["stream_id"] as? String == terminalScope.watchID
                    && terminalSequence == 4
                    && terminalWire?["source"] as? String == "screenshot"
                    && terminalWire?["state"] as? String == "unavailable"
                    && terminalWire?["reason"] as? String == "SCStream startup failed"
                    && (terminalWire?["received_uptime_ns"] as? NSNumber)?.uint64Value == 1_200
                    && (terminalWire?["received_unix_ms"] as? NSNumber)?.uint64Value == 1_700_000_000_000
                    && terminalEpoch == 7
                    && terminalSurface?["id"] as? String == "main"
                    && terminalSurfaceEpoch == 7
                    && terminalWire?.keys.sorted() == ["kind", "protocol_version", "received_unix_ms",
                        "received_uptime_ns", "reason", "sequence", "session_epoch", "source",
                        "state", "stream_id", "surface"].sorted(),
                    "terminal watch health retains stream, session, surface and a closed wire shape")
    try requireTest(streamTerminalResponse(scope: NativeWatchScope(watchID: "",
                        sessionEpoch: 7, surface: SurfaceRef(id: "main", epoch: 7)), sequence: 4,
                        receivedUptimeNS: 1_200, receivedUnixMS: 1_700_000_000_000,
                        reason: "mismatched scope") == nil
                    && streamTerminalResponse(scope: terminalScope, sequence: 0,
                        receivedUptimeNS: 1_200, receivedUnixMS: 1_700_000_000_000,
                        reason: "zero sequence") == nil
                    && streamTerminalResponse(scope: terminalScope, sequence: 5,
                        receivedUptimeNS: 1_200, receivedUnixMS: 1_700_000_000_000,
                        reason: " \n ") == nil,
                    "terminal watch health rejects mismatched scope, zero sequence and empty reason")
    try requireTest(!shouldEmitGenericErrorResponse(for: WatchTerminalFailure())
                    && shouldEmitGenericErrorResponse(for: NativeFailure("ordinary command failure")),
                    "only a watch with its own terminal record suppresses generic ErrorResponse")
    let observationPublishedAt: UInt64 = 1_000_000_000
    let idleValidationReads: [UInt64] = [1_100_000_000, 1_400_000_000, 1_900_000_000]
    try requireTest(idleValidationReads.allSatisfy {
                        !streamObservationIntervalElapsed(nowNs: $0,
                            lastPublishedNs: observationPublishedAt, intervalMs: 1_000)
                    }
                    && streamObservationIntervalElapsed(nowNs: 2_000_000_000,
                        lastPublishedNs: observationPublishedAt, intervalMs: 1_000)
                    && !streamObservationIntervalElapsed(nowNs: observationPublishedAt - 1,
                        lastPublishedNs: observationPublishedAt, intervalMs: 1_000)
                    && !streamObservationIntervalElapsed(nowNs: 2_000_000_000,
                        lastPublishedNs: observationPublishedAt, intervalMs: 0),
                    "repeated idle privacy reads do not reset the published AX observation cadence")
    let content = Rect(CGRect(x: 0, y: 0, width: 2, height: 2))
    let metadata = StreamSampleMetadata(status: "complete", displayTicks: 1, displayNs: 100_000_000,
        receivedNs: 120_000_000, receivedUnixMs: 1000, width: 2, height: 2, scaleFactor: 1,
        contentScale: 1, contentRect: content, dirtyRects: [content])
    try requireTest(streamSourceUnixMs(metadata) == 980, "source clock uses original callback age")
    let fractional = StreamSampleMetadata(status: "complete", displayTicks: 1, displayNs: 99_999_999,
        receivedNs: 120_000_000, receivedUnixMs: 1000, width: 2, height: 2, scaleFactor: 1,
        contentScale: 1, contentRect: content, dirtyRects: [])
    try requireTest(streamSourceUnixMs(fractional) == 979, "fractional source age rounds conservatively")
    try requireTest(streamContentCoversPixels(metadata), "1x surface points match pixel dimensions")
    func geometry(_ rect: CGRect, scale: Double = 2) -> StreamSampleMetadata {
        StreamSampleMetadata(status: "complete", displayTicks: 1, displayNs: 100_000_000,
            receivedNs: 120_000_000, receivedUnixMs: 1000, width: 640, height: 328, scaleFactor: scale,
            contentScale: 0.5, contentRect: Rect(rect), dirtyRects: [])
    }
    try requireTest(streamContentCoversPixels(geometry(CGRect(x: 0, y: 0, width: 320, height: 164))),
                    "Retina surface points are converted to pixels")
    try requireTest(!streamContentCoversPixels(geometry(CGRect(x: 4, y: 0, width: 316, height: 164)))
                    && !streamContentCoversPixels(geometry(CGRect(x: 0, y: 0, width: 320, height: 150)))
                    && !streamContentCoversPixels(geometry(CGRect(x: 0, y: 0, width: 320, height: 164), scale: .nan)),
                    "unknown padding, aspect or scale does not authorize full-window OCR")
    let mailbox = StreamMailbox()
    let pixels = OwnedStreamSample(metadata: metadata, pixels: Data(repeating: 255, count: 16), bytesPerRow: 8)
    mailbox.offer(metadata, pixels: pixels)
    let idle = StreamSampleMetadata(status: "idle", displayTicks: 2, displayNs: 110_000_000,
        receivedNs: 130_000_000, receivedUnixMs: 1010, width: 2, height: 2, scaleFactor: 1,
        contentScale: 1, contentRect: content, dirtyRects: [])
    mailbox.offer(idle, pixels: nil)
    let batch = mailbox.drain()
    try requireTest(batch.0 != nil && batch.1?.status == "idle" && batch.2 == 0,
                    "idle callback preserves queued complete pixels")
    let retiredMailbox = StreamMailbox()
    retiredMailbox.offer(metadata, pixels: pixels)
    retiredMailbox.retire()
    retiredMailbox.offer(metadata, pixels: pixels)
    let retiredBatch = retiredMailbox.drain()
    try requireTest(retiredMailbox.retired && !retiredMailbox.cancelled
                    && retiredMailbox.fallback() == nil && retiredBatch.0 == nil
                    && retiredBatch.1 == nil
                    && !retiredMailbox.captureAllowed(nowNS: metadata.receivedNs + 1, timeoutNS: 1_000_000),
                    "retired pixel mailbox drops queued and late samples without cancelling its AX watch")
    let window = WindowInfo(window_id: "window-1", title: nil, frame: content, z_index: 0,
                            kind: "window", modal: false, owner_bundle_id: "test.fixture")
    let app = AppIdentity(bundle_id: "test.fixture", name: "Fixture", pid: 1)
    let confirmation = streamFrame(metadata: idle, window: window, app: app, revision: 1,
                                   id: "original", pixelMetadata: metadata)
    try requireTest(confirmation.status == "idle" && confirmation.frame_id == "original"
                    && confirmation.display_time_uptime_ns == metadata.displayNs
                    && confirmation.source_unix_ms == streamSourceUnixMs(metadata)
                    && confirmation.byte_length == 0 && confirmation.png_file == nil,
                    "idle does not refresh pixel time or create assets")
    var structure = Structure(app: app)
    structure.complete = true; structure.incomplete_reason = nil
    structure.active_layer = window.window_id; structure.windows = [window]
    try requireTest(!streamHasActiveModalCaptureMismatch(structure, capturedWindowID: window.window_id),
                    "active captured parent window does not retire its own stream")
    var inactiveStructure = structure
    inactiveStructure.active_layer = nil
    try requireTest(!streamHasActiveModalCaptureMismatch(inactiveStructure, capturedWindowID: window.window_id),
                    "unknown foreground activity preserves the existing inactive capture policy")
    let sheet = WindowInfo(window_id: "window-2", title: nil, frame: content, z_index: 1,
                           kind: "sheet", modal: true, owner_bundle_id: app.bundle_id)
    var modalStructure = structure
    modalStructure.active_layer = sheet.window_id
    modalStructure.windows.append(sheet)
    try requireTest(streamHasActiveModalCaptureMismatch(modalStructure, capturedWindowID: window.window_id),
                    "a proven active modal sheet retires the parent-window stream")
    var unknownActiveLayer = structure
    unknownActiveLayer.active_layer = "window-unknown"
    try requireTest(!streamHasActiveModalCaptureMismatch(unknownActiveLayer, capturedWindowID: window.window_id),
                    "an unmapped active layer is not guessed to be a modal sheet")
    let unrelatedWindow = WindowInfo(window_id: "window-3", title: nil, frame: content, z_index: 2,
                                     kind: "window", modal: false, owner_bundle_id: app.bundle_id)
    var unrelatedActiveWindow = structure
    unrelatedActiveWindow.active_layer = unrelatedWindow.window_id
    unrelatedActiveWindow.windows.append(unrelatedWindow)
    try requireTest(!streamHasActiveModalCaptureMismatch(unrelatedActiveWindow, capturedWindowID: window.window_id),
                    "an unrelated nonmodal active window preserves existing capture policy")
    var incompleteModalStructure = modalStructure
    incompleteModalStructure.complete = false
    try requireTest(streamHasActiveModalCaptureMismatch(incompleteModalStructure, capturedWindowID: window.window_id)
                    && !incompleteModalStructure.complete,
                    "modal retirement does not upgrade an incomplete Source tree")
    let object = UiObject(instance_ref: "captured", parent: nil, window_id: window.window_id,
        role: "AXButton", subrole: nil, title: "safe", description: nil, value: nil,
        enabled: true, focused: false, frame: content, actions: [], in_view: true, group: nil, secure: false)
    structure.objects = [object]
    func reading(_ time: UInt64, secure: Bool = false,
                 identityBoundary: SourceIdentityBoundary? = nil) -> AXSessionRead {
        AXSessionRead(read: StructureRead(structure: structure, started: time, finished: time,
                                         secureFrames: secure ? [content] : []),
                      tree_revision: 1, observer_revision: 0, observer_available: false,
                      observer_reason: "offline", started_unix_ms: 1, finished_unix_ms: 1,
                      identity_boundary: identityBoundary)
    }
    let identityBoundary = SourceIdentityBoundary(namespace: "00112233-4455-6677-8899-aabbccddeeff", generation: 3)
    try requireTest(streamObservationStructure(reading(140)).identity_boundary == nil &&
                    streamObservationStructure(reading(140, identityBoundary: identityBoundary)).identity_boundary == identityBoundary,
                    "stream DTO carries only the actual AXSession identity boundary")
    let boundaryStructure = streamObservationStructure(reading(140, identityBoundary: identityBoundary))
    let boundaryWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(boundaryStructure)) as? [String: Any]
    let boundaryFields = boundaryWire?["identity_boundary"] as? [String: Any]
    try requireTest(boundaryFields?["namespace"] as? String == identityBoundary.namespace &&
                    boundaryFields?["generation"] as? Int == 3,
                    "stream DTO encodes the identity boundary beside its Source structure")
    let streamContext = WindowContext(source_session_id: "watch-ready", session_epoch: 7,
        process: KernelProcessIdentity(pid: app.pid, start_seconds: 1, start_micros: 0),
        origin_window_id: window.window_id, origin_window_frame: window.frame,
        verified_source_sequence: 12, verified_observed_ms: 34)
    var readinessStructure = structure
    readinessStructure.window_context = streamContext
    let readinessRead = AXSessionRead(read: StructureRead(structure: readinessStructure,
        started: 140, finished: 140, secureFrames: []), tree_revision: 1,
        observer_revision: 0, observer_available: false, observer_reason: "offline",
        started_unix_ms: 1, finished_unix_ms: 1, identity_boundary: identityBoundary)
    let startupRead = streamObservationStructure(readinessRead, includeWindowContext: false)
    let publishedRead = streamObservationStructure(readinessRead, includeWindowContext: true)
    try requireTest(startupRead.window_context?.source_session_id == nil
                    && startupRead.objects.map { $0.instance_ref } == readinessStructure.objects.map { $0.instance_ref }
                    && startupRead.active_layer == readinessStructure.active_layer
                    && startupRead.identity_boundary == identityBoundary
                    && publishedRead.window_context?.source_session_id == "watch-ready"
                    && publishedRead.window_context?.origin_window_id == window.window_id,
                    "pre-pixel watch keeps AX census but withholds the native window root until same-watch pixels publish")
    let preceding = reading(50); let newer = reading(150)
    try requireTest(precedingAXRead([preceding, newer], displayNs: 100)?.read.finished == 50,
                    "queued frame selects AX reading before display, not latest")
    try requireTest(precedingAXRead([newer], displayNs: 100) == nil, "missing preceding AX read fails closed")
    let original = reading(50).read
    var beforeValue = structure
    beforeValue.objects.insert(UiObject(instance_ref: "root", parent: nil, window_id: window.window_id,
        role: "AXWindow", subrole: "AXStandardWindow", title: "Root", description: nil, value: nil,
        enabled: true, focused: true, frame: content, actions: [], in_view: true, group: nil, secure: false), at: 0)
    beforeValue.objects.append(UiObject(instance_ref: "value", parent: "root", window_id: window.window_id,
        role: "AXMenuButton", subrole: nil, title: "Menu", description: nil, value: .text("before"),
        enabled: true, focused: false, frame: content, actions: ["show_menu"], in_view: true, group: nil, secure: false))
    var afterValue = beforeValue
    afterValue.objects[2] = UiObject(instance_ref: "value", parent: "root", window_id: window.window_id,
        role: "AXMenuButton", subrole: nil, title: "Menu", description: nil, value: .text("selected"),
        enabled: true, focused: false, frame: content, actions: ["show_menu"], in_view: true, group: nil, secure: false)
    func recoveryRead(_ value: Structure, sensitive: Bool = false) -> StructureRead {
        StructureRead(structure: value, started: 140_000_000, finished: 150_000_000,
            secureFrames: sensitive ? [content] : [])
    }
    let native = [NativeWindow(id: 1, pid: app.pid, frame: content, zIndex: 0)]
    try requireTest(!unchangedPrivacyContext(before: recoveryRead(beforeValue), after: recoveryRead(afterValue))
                    && streamRebaselineAllowed(recoveryRead(afterValue), window: window, nativeWindows: native, refreshAttempts: 0)
                    && streamRebaselineAllowed(recoveryRead(afterValue), window: window, nativeWindows: native, refreshAttempts: 1)
                    && !streamRebaselineAllowed(recoveryRead(afterValue), window: window, nativeWindows: native, refreshAttempts: 2),
                    "post-publication actual value changes reject old pixels but permit at most two fresh baselines")
    for reason in ["AX read truncated", "unknown menu relationship", "AX geometry noValue"] {
        var partial = afterValue; partial.complete = false; partial.incomplete_reason = reason
        try requireTest(!streamRebaselineAllowed(recoveryRead(partial), window: window, nativeWindows: native, refreshAttempts: 0),
                        "partial or unknown privacy cannot acquire a replacement baseline")
    }
    var missingRoot = afterValue; missingRoot.objects.removeFirst()
    try requireTest(!streamRebaselineAllowed(recoveryRead(afterValue, sensitive: true), window: window, nativeWindows: native, refreshAttempts: 0)
                    && !streamRebaselineAllowed(recoveryRead(missingRoot), window: window, nativeWindows: native, refreshAttempts: 0)
                    && !streamRebaselineAllowed(recoveryRead(afterValue), window: window, nativeWindows: [], refreshAttempts: 0),
                    "sensitive, missing AX root or invalid CG window cannot refresh pixels")
    func refreshSample(status: String = "complete", display: UInt64 = 170_000_000, width: Int = 2) -> StreamSampleMetadata {
        StreamSampleMetadata(status: status, displayTicks: 3, displayNs: display, receivedNs: 180_000_000,
            receivedUnixMs: 1010, width: width, height: 2, scaleFactor: 1, contentScale: 1,
            contentRect: content, dirtyRects: [])
    }
    let boundary: UInt64 = 160_000_000
    try requireTest(streamRefreshSampleEligible(refreshSample(), boundary: boundary, width: 2, height: 2)
                    && !streamRefreshSampleEligible(metadata, boundary: boundary, width: 2, height: 2)
                    && !streamRefreshSampleEligible(refreshSample(display: boundary), boundary: boundary, width: 2, height: 2)
                    && !streamRefreshSampleEligible(refreshSample(display: 190_000_000), boundary: boundary, width: 2, height: 2)
                    && !streamRefreshSampleEligible(refreshSample(width: 1), boundary: boundary, width: 2, height: 2)
                    && !streamRefreshSampleEligible(refreshSample(status: "idle"), boundary: boundary, width: 2, height: 2),
                    "refresh accepts only actual full COMPLETE pixels after the new baseline boundary")
    let refreshMailbox = StreamMailbox()
    refreshMailbox.beginRefresh(boundary: boundary, width: 2, height: 2)
    let full = refreshSample()
    let freshPixels = OwnedStreamSample(metadata: full, pixels: Data(repeating: 255, count: 16), bytesPerRow: 8)

    let startupMailbox = StreamMailbox()
    let beforeStartupBaseline = refreshSample(display: boundary - 1)
    let preBaselinePixels = OwnedStreamSample(metadata: beforeStartupBaseline,
        pixels: Data(repeating: 255, count: 16), bytesPerRow: 8)
    startupMailbox.offer(beforeStartupBaseline, pixels: preBaselinePixels)
    startupMailbox.beginRefresh(boundary: boundary, width: 2, height: 2)
    let discardedStartupPixels = startupMailbox.drain()
    startupMailbox.offer(full, pixels: freshPixels)
    let refreshedStartupPixels = startupMailbox.drain()
    let refreshedStartupSample = refreshedStartupPixels.0?.metadata
    try requireTest(discardedStartupPixels.0 == nil
                    && refreshedStartupSample?.displayNs == full.displayNs
                    && refreshedStartupSample.map { streamRefreshSampleEligible($0,
                        boundary: boundary, width: 2, height: 2) } == true,
                    "startup refresh discards pre-baseline pixels and accepts only a new complete frame")

    refreshMailbox.offer(full, pixels: freshPixels)
    let half = StreamSampleMetadata(status: "complete", displayTicks: 3, displayNs: 170_000_000,
        receivedNs: 180_000_000, receivedUnixMs: 1010, width: 1, height: 1, scaleFactor: 1,
        contentScale: 0.5, contentRect: content, dirtyRects: [])
    refreshMailbox.offer(half, pixels: freshPixels)
    refreshMailbox.offer(refreshSample(display: boundary), pixels: freshPixels)
    let filtered = refreshMailbox.drain()
    try requireTest(filtered.0?.metadata.displayNs == full.displayNs && filtered.0?.metadata.width == 2 && filtered.2 == 0,
                    "refresh half-size and stale transitions cannot overwrite queued genuine full pixels")
    refreshMailbox.endRefresh()
    refreshMailbox.offer(full, pixels: freshPixels); refreshMailbox.offer(full, pixels: freshPixels)
    try requireTest(refreshMailbox.drain().2 == 1, "ordinary pixel replacements still produce a queue gap")
    for unsafe in ["blank", "suspended", "stopped"] {
        let queue = StreamMailbox(); queue.beginRefresh(boundary: boundary, width: 2, height: 2)
        queue.offer(full, pixels: freshPixels); queue.offer(full, pixels: freshPixels)
        queue.offer(refreshSample(status: unsafe), pixels: nil)
        queue.offer(refreshSample(status: "idle"), pixels: nil)
        queue.offer(full, pixels: freshPixels)
        let unsafeBatch = queue.drain()
        try requireTest(unsafeBatch.0 == nil && unsafeBatch.2 == 1
                        && streamRefreshBatchUnsafe(unsafeBatch.1, boundary: boundary),
                        "unsafe refresh co-batch precedes positive publication and gap recovery")
        let crossing = StreamMailbox(); crossing.beginRefresh(boundary: boundary, width: 2, height: 2)
        crossing.offer(refreshSample(status: unsafe), pixels: nil)
        crossing.endRefresh()
        crossing.offer(refreshSample(status: "idle"), pixels: nil)
        crossing.offer(full, pixels: freshPixels)
        let crossed = crossing.drain()
        try requireTest(crossed.0 == nil && crossed.1?.status == unsafe,
                        "unsafe pending callback remains latched across endRefresh and later positive callbacks")
    }
    for invalid in [refreshSample(display: 0), refreshSample(display: 190_000_000), StreamSampleMetadata(status: "complete", displayTicks: nil,
        displayNs: nil, receivedNs: 180_000_000, receivedUnixMs: 1010, width: 2, height: 2,
        scaleFactor: 1, contentScale: 1, contentRect: content, dirtyRects: [])] {
        let queue = StreamMailbox(); queue.beginRefresh(boundary: boundary, width: 2, height: 2)
        queue.offer(full, pixels: freshPixels); queue.offer(invalid, pixels: freshPixels)
        let invalidBatch = queue.drain()
        try requireTest(!streamRefreshTransitionDiscardable(invalid, boundary: boundary, width: 2, height: 2)
                        && invalidBatch.0 == nil && invalidBatch.4 != nil,
                        "invalid refresh clock remains a fatal visible failure rather than a discarded transition")
    }
    let badGeometry = StreamMailbox(); badGeometry.beginRefresh(boundary: boundary, width: 2, height: 2)
    badGeometry.offer(refreshSample(width: 1), pixels: freshPixels)
    try requireTest(!streamRefreshTransitionDiscardable(refreshSample(width: 1), boundary: boundary, width: 2, height: 2)
                    && badGeometry.drain().4 != nil, "fresh dimensions outside the exact requested half-size pair remain fatal")
    let restarted = StreamMailbox(); restarted.beginRefresh(boundary: boundary, width: 2, height: 2)
    restarted.offer(full, pixels: freshPixels); restarted.offer(full, pixels: freshPixels)
    let lost = restarted.drain()
    try requireTest(lost.2 == 1, "true pending full-frame replacement remains a gap")
    let newBoundary: UInt64 = 175_000_000
    restarted.beginRefresh(boundary: newBoundary, width: 2, height: 2)
    restarted.offer(full, pixels: freshPixels)
    try requireTest(restarted.drain().0 == nil, "gap-preceding queued pixels cannot restore health at the new boundary")
    let idleDeadline = StreamMailbox()
    idleDeadline.beginRefresh(boundary: newBoundary, width: 2, height: 2)
    idleDeadline.offer(refreshSample(status: "idle"), pixels: nil)
    try requireTest(idleDeadline.drain().0 == nil
                    && !streamInitialCompleteDeadlineExpired(nowNs: newBoundary + 19_999_999,
                        baselineFinishedNs: newBoundary, timeoutNs: 20_000_000)
                    && streamInitialCompleteDeadlineExpired(nowNs: newBoundary + 20_000_000,
                        baselineFinishedNs: newBoundary, timeoutNs: 20_000_000)
                    && streamInitialCompleteDeadlineExpired(nowNs: newBoundary - 1,
                        baselineFinishedNs: newBoundary, timeoutNs: 20_000_000),
                    "idle transport cannot supply pixels or extend the fixed first-complete deadline")
    let startupStartedNs: UInt64 = 1_000_000_000
    let startupDeadline = streamStartupDeadlineNs(startedNs: startupStartedNs,
        timeoutMs: 1_500, intervalMs: 1_000)
    try requireTest(startupDeadline == startupStartedNs + 3_500_000_000
                    && streamStartupRetryDelayMs(nowNs: startupStartedNs + 1,
                        deadlineNs: startupDeadline!, intervalMs: STREAM_STARTUP_RETRY_INTERVAL_MS) == STREAM_STARTUP_RETRY_INTERVAL_MS
                    && streamStartupRetryDelayMs(nowNs: startupDeadline! - 100_000_000,
                        deadlineNs: startupDeadline!, intervalMs: STREAM_STARTUP_RETRY_INTERVAL_MS) == 100
                    && streamStartupRetryDelayMs(nowNs: startupDeadline!,
                        deadlineNs: startupDeadline!, intervalMs: STREAM_STARTUP_RETRY_INTERVAL_MS) == nil
                    && streamStartupRetryDelayMs(nowNs: startupDeadline! + 1,
                        deadlineNs: startupDeadline!, intervalMs: STREAM_STARTUP_RETRY_INTERVAL_MS) == nil
                    && streamStartupDeadlineNs(startedNs: .max - 1,
                        timeoutMs: 1_500, intervalMs: 1_000) == nil,
                    "startup AX retries share one fixed watchdog deadline and stop at its expiry")
    var transientStartupRead = visiblePrivacySelfTestRead()
    transientStartupRead.structure.incomplete_reason = STREAM_STARTUP_GEOMETRY_FAILURE_REASON
    transientStartupRead.privacyRejection = .scopeBoundaryChanged
    let transientStartupApp = transientStartupRead.structure.app
    let startupRetryProcess = ProcessStamp(seconds: 1, micros: 0)
    let startupPermissions = PermissionState(accessibility: true, screen_capture: true)
    try requireTest(streamStartupGeometryRetryAllowed(read: transientStartupRead,
                        app: transientStartupApp, expectedProcess: startupRetryProcess,
                        currentProcess: startupRetryProcess, currentBundleID: transientStartupApp.bundle_id,
                        permissions: startupPermissions)
                    && !captureReadPrivacyEligible(transientStartupRead,
                        window: transientStartupRead.structure.windows[0]),
                    "the exact transient AX geometry error may be reacquired but never becomes capture proof")
    var wrongStartupFailure = transientStartupRead
    wrongStartupFailure.structure.incomplete_reason = "AX observer unavailable"
    var permanentPrivacyFailure = transientStartupRead
    permanentPrivacyFailure.privacyRejection = .visibleCoverageRejected
    let sensitiveStartupFailure = StructureRead(structure: transientStartupRead.structure,
        started: transientStartupRead.started, finished: transientStartupRead.finished,
        secureFrames: [transientStartupRead.structure.windows[0].frame],
        visiblePrivacy: transientStartupRead.visiblePrivacy,
        privacyRejection: transientStartupRead.privacyRejection)
    try requireTest(!streamStartupGeometryRetryAllowed(read: wrongStartupFailure,
                        app: transientStartupApp, expectedProcess: startupRetryProcess,
                        currentProcess: startupRetryProcess, currentBundleID: transientStartupApp.bundle_id,
                        permissions: startupPermissions)
                    && !streamStartupGeometryRetryAllowed(read: permanentPrivacyFailure,
                        app: transientStartupApp, expectedProcess: startupRetryProcess,
                        currentProcess: startupRetryProcess, currentBundleID: transientStartupApp.bundle_id,
                        permissions: startupPermissions)
                    && !streamStartupGeometryRetryAllowed(read: sensitiveStartupFailure,
                        app: transientStartupApp, expectedProcess: startupRetryProcess,
                        currentProcess: startupRetryProcess, currentBundleID: transientStartupApp.bundle_id,
                        permissions: startupPermissions)
                    && !streamStartupGeometryRetryAllowed(read: transientStartupRead,
                        app: transientStartupApp, expectedProcess: startupRetryProcess,
                        currentProcess: ProcessStamp(seconds: 2, micros: 0),
                        currentBundleID: transientStartupApp.bundle_id, permissions: startupPermissions)
                    && !streamStartupGeometryRetryAllowed(read: transientStartupRead,
                        app: AppIdentity(bundle_id: "other.bundle", name: "Other", pid: transientStartupApp.pid),
                        expectedProcess: startupRetryProcess, currentProcess: startupRetryProcess,
                        currentBundleID: transientStartupApp.bundle_id, permissions: startupPermissions)
                    && !streamStartupGeometryRetryAllowed(read: transientStartupRead,
                        app: transientStartupApp, expectedProcess: startupRetryProcess,
                        currentProcess: startupRetryProcess,
                        currentBundleID: transientStartupApp.bundle_id,
                        permissions: PermissionState(accessibility: true, screen_capture: false)),
                    "startup retries reject permanent privacy, sensitive content, process, app and permission failures")
    var indicator = original
    indicator.structure.objects.append(UiObject(instance_ref: "indicator", parent: nil, window_id: "window-2",
        role: "AXButton", subrole: nil, title: "WindowSharingSessionButton", description: nil, value: nil,
        enabled: true, focused: false, frame: content, actions: [], in_view: true, group: nil, secure: false))
    try requireTest(unchangedPrivacyContext(before: capturedWindowRead(original, windowID: window.window_id),
                                           after: capturedWindowRead(indicator, windowID: window.window_id)),
                    "uncaptured sharing indicator does not change captured window content")
    let sensitiveIndicator = StructureRead(structure: indicator.structure, started: indicator.started,
                                           finished: indicator.finished, secureFrames: [content])
    try requireTest(!unchangedPrivacyContext(before: capturedWindowRead(original, windowID: window.window_id),
                                            after: capturedWindowRead(sensitiveIndicator, windowID: window.window_id)),
                    "window scoped comparison retains global sensitive fail closed")
    var background = original
    background.structure.active_layer = nil
    try requireTest(unchangedPrivacyContext(before: capturedWindowRead(original, windowID: window.window_id),
                                           after: capturedWindowRead(background, windowID: window.window_id))
                    && background.structure.active_layer == nil,
                    "readonly privacy comparison leaves actual inactive layer unknown")
    let standardRoot = UiObject(instance_ref: "standard", parent: nil, window_id: window.window_id,
        role: "AXWindow", subrole: "AXStandardWindow", title: nil, description: nil, value: nil,
        enabled: false, focused: false, frame: content, actions: [], in_view: true, group: nil, secure: false)
    background.structure.objects = [standardRoot]
    try requireTest(observationWindow(background.structure)?.window_id == window.window_id,
                    "inactive observation selects only one standard nonmodal window")
    let second = WindowInfo(window_id: "window-2", title: nil, frame: content, z_index: 1,
                            kind: "window", modal: false, owner_bundle_id: app.bundle_id)
    background.structure.windows.append(second)
    background.structure.objects.append(UiObject(instance_ref: "sharing-indicator", parent: nil, window_id: second.window_id,
        role: "AXWindow", subrole: "AXDialog", title: nil, description: nil, value: nil,
        enabled: false, focused: false, frame: content, actions: [], in_view: true, group: nil, secure: false))
    try requireTest(observationWindow(background.structure)?.window_id == window.window_id,
                    "uncaptured sharing dialog is not a second standard target")
    background.structure.objects.removeLast()
    background.structure.objects.append(UiObject(instance_ref: "standard-2", parent: nil, window_id: second.window_id,
        role: "AXWindow", subrole: "AXStandardWindow", title: nil, description: nil, value: nil,
        enabled: false, focused: false, frame: content, actions: [], in_view: true, group: nil, secure: false))
    try requireTest(observationWindow(background.structure) == nil, "ambiguous inactive windows fail closed")
    mailbox.offer(metadata, pixels: pixels); mailbox.offer(metadata, pixels: pixels)
    try requireTest(mailbox.drain().2 == 1, "latest frame replacement records a gap")
    try requireTest(pixels.image()?.width == 2, "owned BGRA image survives callback lifetime")
    let overflow = machTicksToNs(UInt64.max)
    var info = mach_timebase_info_data_t(); _ = mach_timebase_info(&info)
    try requireTest(info.numer <= info.denom || overflow == nil, "mach clock overflow rejected")
    let scopedRead = visiblePrivacySelfTestRead()
    let scopedWindow = scopedRead.structure.windows[0]
    let scopedNative = NativeWindow(id: 1, pid: scopedRead.structure.app.pid,
        frame: scopedWindow.frame, zIndex: 0)
    let scopedComparison = capturedWindowRead(scopedRead, windowID: scopedWindow.window_id)
    try requireTest(!scopedComparison.structure.complete && scopedComparison.visiblePrivacy == scopedRead.visiblePrivacy
                    && captureReadPrivacyEligible(scopedComparison, window: scopedWindow)
                    && unchangedPrivacyContext(before: scopedComparison,
                        after: capturedWindowRead(visiblePrivacySelfTestRead(identitySuffix: "new-read"),
                                                  windowID: scopedWindow.window_id))
                    && streamRebaselineAllowed(scopedRead, window: scopedWindow,
                                               nativeWindows: [scopedNative], refreshAttempts: 0),
                    "stream scoped comparison and rebaseline require current private coverage without promoting complete")
    var uncovered = scopedRead; uncovered.visiblePrivacy = nil
    try requireTest(!captureReadPrivacyEligible(uncovered, window: scopedWindow)
                    && !unchangedPrivacyContext(before: scopedComparison,
                                                after: capturedWindowRead(uncovered, windowID: scopedWindow.window_id))
                    && !streamRebaselineAllowed(uncovered, window: scopedWindow,
                                                nativeWindows: [scopedNative], refreshAttempts: 0)
                    && !streamRebaselineAllowed(scopedRead, window: scopedWindow,
                                                nativeWindows: [scopedNative], refreshAttempts: 2),
                    "stream scope census cannot retain pixels or bypass the bounded refresh limit without private coverage")
    var changedStackingRead = scopedRead
    changedStackingRead.structure.windows[0] = WindowInfo(window_id: scopedWindow.window_id,
        title: scopedWindow.title, frame: scopedWindow.frame, z_index: scopedWindow.z_index + 7,
        kind: scopedWindow.kind, modal: scopedWindow.modal, owner_bundle_id: scopedWindow.owner_bundle_id)
    let changedStackingWindow = changedStackingRead.structure.windows[0]
    let changedStackingNative = NativeWindow(id: 1, pid: scopedRead.structure.app.pid,
        frame: scopedWindow.frame, zIndex: changedStackingWindow.z_index)
    let wrongRankNative = NativeWindow(id: 1, pid: scopedRead.structure.app.pid,
        frame: scopedWindow.frame, zIndex: changedStackingWindow.z_index + 1)
    let wrongProcessNative = NativeWindow(id: 1, pid: scopedRead.structure.app.pid + 1,
        frame: scopedWindow.frame, zIndex: changedStackingWindow.z_index)
    let wrongIdentityNative = NativeWindow(id: 2, pid: scopedRead.structure.app.pid,
        frame: scopedWindow.frame, zIndex: changedStackingWindow.z_index)
    let wrongGeometryNative = NativeWindow(id: 1, pid: scopedRead.structure.app.pid,
        frame: Rect(CGRect(x: scopedWindow.frame.x + 1, y: scopedWindow.frame.y,
                           width: scopedWindow.frame.width, height: scopedWindow.frame.height)),
        zIndex: changedStackingWindow.z_index)
    func readReplacingSelectedWindow(_ read: StructureRead, with replacement: WindowInfo) -> StructureRead {
        var changed = read
        if let index = changed.structure.windows.firstIndex(where: {
            $0.window_id == scopedWindow.window_id
        }) {
            changed.structure.windows[index] = replacement
        }
        return changed
    }
    let changedStackingTitle = readReplacingSelectedWindow(changedStackingRead, with: WindowInfo(
        window_id: changedStackingWindow.window_id, title: "Other title", frame: changedStackingWindow.frame,
        z_index: changedStackingWindow.z_index, kind: changedStackingWindow.kind,
        modal: changedStackingWindow.modal, owner_bundle_id: changedStackingWindow.owner_bundle_id))
    let changedStackingKind = readReplacingSelectedWindow(changedStackingRead, with: WindowInfo(
        window_id: changedStackingWindow.window_id, title: changedStackingWindow.title,
        frame: changedStackingWindow.frame, z_index: changedStackingWindow.z_index,
        kind: "dialog", modal: changedStackingWindow.modal,
        owner_bundle_id: changedStackingWindow.owner_bundle_id))
    let changedStackingModal = readReplacingSelectedWindow(changedStackingRead, with: WindowInfo(
        window_id: changedStackingWindow.window_id, title: changedStackingWindow.title,
        frame: changedStackingWindow.frame, z_index: changedStackingWindow.z_index,
        kind: changedStackingWindow.kind, modal: true,
        owner_bundle_id: changedStackingWindow.owner_bundle_id))
    let changedStackingOwner = readReplacingSelectedWindow(changedStackingRead, with: WindowInfo(
        window_id: changedStackingWindow.window_id, title: changedStackingWindow.title,
        frame: changedStackingWindow.frame, z_index: changedStackingWindow.z_index,
        kind: changedStackingWindow.kind, modal: changedStackingWindow.modal,
        owner_bundle_id: "other.bundle"))
    let changedStackingIdentity = readReplacingSelectedWindow(changedStackingRead, with: WindowInfo(
        window_id: "window-99", title: changedStackingWindow.title, frame: changedStackingWindow.frame,
        z_index: changedStackingWindow.z_index, kind: changedStackingWindow.kind,
        modal: changedStackingWindow.modal, owner_bundle_id: changedStackingWindow.owner_bundle_id))
    var changedStackingLayer = changedStackingRead
    changedStackingLayer.structure.active_layer = "window-2"
    try requireTest(captureReadPrivacyEligible(changedStackingRead, window: scopedWindow)
                    && streamCurrentAXCGWindowMatches(changedStackingRead, window: scopedWindow,
                        nativeWindows: [changedStackingNative])
                    && streamRebaselineAllowed(changedStackingRead, window: scopedWindow,
                        nativeWindows: [changedStackingNative], refreshAttempts: 0)
                    && !streamCurrentAXCGWindowMatches(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongRankNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongProcessNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongIdentityNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongGeometryNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingTitle, window: scopedWindow,
                        nativeWindows: [changedStackingNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingKind, window: scopedWindow,
                        nativeWindows: [changedStackingNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingModal, window: scopedWindow,
                        nativeWindows: [changedStackingNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingOwner, window: scopedWindow,
                        nativeWindows: [changedStackingNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingIdentity, window: scopedWindow,
                        nativeWindows: [changedStackingNative])
                    && !streamCurrentAXCGWindowMatches(changedStackingLayer, window: scopedWindow,
                        nativeWindows: [changedStackingNative])
                    && !streamRebaselineAllowed(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongRankNative], refreshAttempts: 0)
                    && !streamRebaselineAllowed(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongProcessNative], refreshAttempts: 0)
                    && !streamRebaselineAllowed(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongIdentityNative], refreshAttempts: 0)
                    && !streamRebaselineAllowed(changedStackingRead, window: scopedWindow,
                        nativeWindows: [wrongGeometryNative], refreshAttempts: 0),
                    "refresh permits a stale-rank delta only when the current AX and CG rank, identity, process and frame agree")
    var lostForeground = uncovered
    lostForeground.structure.active_layer = nil
    lostForeground.privacyRejection = .notFrontmost
    let rejectedComparison = capturedWindowRead(lostForeground, windowID: scopedWindow.window_id)
    let diagnostic = captureRevalidationPrivacySummary(before: scopedComparison,
        after: rejectedComparison, window: scopedWindow,
        beforeCaptureRootContinuous: true, afterCaptureRootContinuous: false)
    try requireTest(diagnostic.contains("privacy_before=eligible,privacy_after=missing_coverage")
                    && diagnostic.contains("reader_after=not_frontmost")
                    && diagnostic.contains("layer_before=captured,layer_after=absent")
                    && diagnostic.contains("capture_root_before=continuous,capture_root_after=discontinuous")
                    && rejectedComparison.privacyRejection == .notFrontmost,
                    "capture comparison preserves read-local rejection and identifies the failed side")
    let cachedFrameDiagnostic = captureReadPrivacySummary(read: rejectedComparison,
        captureRootContinuous: nil, window: scopedWindow)
    try requireTest(cachedFrameDiagnostic.contains("privacy=missing_coverage")
                    && cachedFrameDiagnostic.contains("reader=not_frontmost")
                    && cachedFrameDiagnostic.contains("layer=absent")
                    && cachedFrameDiagnostic.contains("capture_root=unknown"),
                    "cached-frame diagnostics expose only fixed privacy, reader, layer and root-continuity tags")
    let metadataPrivacyRead = visiblePrivacyAuxiliarySelfTestRead()
    guard let metadataCoverage = metadataPrivacyRead.visiblePrivacy,
          let metadataWindow = metadataPrivacyRead.structure.windows.first(where: {
              $0.window_id == metadataCoverage.windowID
          }) else { throw NativeFailure("metadata diagnostic test window missing") }
    let staleRankWindow = WindowInfo(window_id: metadataWindow.window_id,
        title: metadataWindow.title, frame: metadataWindow.frame,
        z_index: metadataWindow.z_index + 1, kind: metadataWindow.kind,
        modal: metadataWindow.modal, owner_bundle_id: metadataWindow.owner_bundle_id)
    let metadataRankDiagnostic = captureReadPrivacySummary(read: metadataPrivacyRead,
        captureRootContinuous: true, window: staleRankWindow)
    try requireTest(captureReadPrivacyStatus(metadataPrivacyRead, window: staleRankWindow) == .eligible
                    && metadataRankDiagnostic.contains("privacy=eligible")
                    && metadataRankDiagnostic.contains("privacy_detail=none")
                    && !metadataRankDiagnostic.contains(metadataWindow.window_id)
                    && !metadataRankDiagnostic.contains(metadataWindow.title ?? "Offline"),
                    "a changed target z-order rank does not invalidate an otherwise exact scoped privacy read")
    try requireTest(!diagnostic.contains(scopedWindow.window_id)
                    && !diagnostic.contains(scopedWindow.title ?? "Offline")
                    && !diagnostic.contains(scopedRead.structure.app.bundle_id)
                    && !diagnostic.contains(scopedRead.structure.objects[0].instance_ref)
                    && !cachedFrameDiagnostic.contains(scopedWindow.window_id)
                    && !cachedFrameDiagnostic.contains(scopedWindow.title ?? "Offline")
                    && !cachedFrameDiagnostic.contains(scopedRead.structure.app.bundle_id)
                    && !cachedFrameDiagnostic.contains(scopedRead.structure.objects[0].instance_ref),
                    "capture reason tags do not expose target text or identities")
    let postStartFailureReason = postStartBaselineFailureReason(.freshAXPrivacyRejected(.activeLayerMismatch))
    try requireTest(postStartFailureReason
                        == "post-start selected-window baseline unavailable: fresh_ax_privacy_active_layer_mismatch"
                    && !postStartFailureReason.contains(scopedWindow.window_id)
                    && !postStartFailureReason.contains(scopedWindow.title ?? "Offline")
                    && !postStartFailureReason.contains(scopedRead.structure.app.bundle_id),
                    "post-start failure health and error diagnostics preserve only the fixed gate code")
    var unchangedFacts = scopedRead
    unchangedFacts.privacyRejection = .readUnavailable
    try requireTest(captureReadPrivacyEligible(unchangedFacts, window: scopedWindow)
                    && unchangedPrivacyContext(before: scopedRead, after: unchangedFacts),
                    "diagnostic tags do not change capture authority independently of facts")
    let auxiliaryRead = visiblePrivacyAuxiliarySelfTestRead()
    let auxiliaryWindow = auxiliaryRead.structure.windows.first {
        $0.window_id == auxiliaryRead.visiblePrivacy?.windowID
    }!
    let auxiliaryComparison = capturedWindowRead(auxiliaryRead, windowID: auxiliaryWindow.window_id)
    try requireTest(auxiliaryComparison.structure.windows.count == 2
                    && auxiliaryComparison.structure.objects.map(\.instance_ref)
                        == auxiliaryRead.structure.objects.map(\.instance_ref)
                    && captureReadPrivacyEligible(auxiliaryComparison, window: auxiliaryWindow)
                    && unchangedPrivacyContext(before: auxiliaryComparison,
                        after: capturedWindowRead(visiblePrivacyAuxiliarySelfTestRead(),
                                                  windowID: auxiliaryWindow.window_id)),
                    "partial capture comparison retains both audited roots without discarding the original inventory")
    for changedAuxiliary in [
        visiblePrivacyAuxiliarySelfTestRead(auxiliaryTitle: "Changed auxiliary"),
        visiblePrivacyAuxiliarySelfTestRead(auxiliaryValue: .text("Changed overlay value")),
        visiblePrivacyAuxiliarySelfTestRead(auxiliaryFrame: Rect(CGRect(x: -519, y: 500, width: 180, height: 140))),
    ] {
        let changedComparison = capturedWindowRead(changedAuxiliary, windowID: auxiliaryWindow.window_id)
        try requireTest(captureReadPrivacyEligible(changedComparison, window: auxiliaryWindow)
                        && !unchangedPrivacyContext(before: auxiliaryComparison, after: changedComparison),
                        "auxiliary title, value or geometry changes reject pixels across individually valid readings")
    }
    func startupSessionRead(_ base: StructureRead, zIndex: UInt32,
                            started: UInt64, finished: UInt64,
                            proofStarted: UInt64, proofFinished: UInt64,
                            sessionID: String = "startup-session",
                            epoch: UInt64 = 7,
                            process: ProcessStamp = ProcessStamp(seconds: 1, micros: 0),
                            identityGeneration: UInt64 = 1,
                            rootContinuous: Bool? = true,
                            title: String? = nil) -> AXSessionRead {
        var structure = base.structure
        structure.windows = structure.windows.map { item in
            let itemTitle = item.window_id == "window-1" ? (title ?? item.title) : item.title
            return WindowInfo(window_id: item.window_id, title: itemTitle, frame: item.frame,
                z_index: item.window_id == "window-1" ? zIndex : item.z_index,
                kind: item.kind, modal: item.modal, owner_bundle_id: item.owner_bundle_id)
        }
        if let title {
            structure.objects = structure.objects.map { object in
                guard object.window_id == "window-1", object.parent == nil else { return object }
                return UiObject(instance_ref: object.instance_ref, parent: object.parent,
                    window_id: object.window_id, role: object.role, subrole: object.subrole,
                    title: title, description: object.description, value: object.value,
                    enabled: object.enabled, focused: object.focused, frame: object.frame,
                    actions: object.actions, in_view: object.in_view, group: object.group,
                    secure: object.secure, identity_continuity: object.identity_continuity,
                    scroll: object.scroll)
            }
        }
        structure.window_context = WindowContext(source_session_id: sessionID, session_epoch: epoch,
            process: KernelProcessIdentity(pid: structure.app.pid, start_seconds: process.seconds,
                                           start_micros: process.micros),
            origin_window_id: "window-1", origin_window_frame: structure.windows[0].frame,
            verified_source_sequence: 0, verified_observed_ms: 0)
        let coverage = base.visiblePrivacy.map { old in
            VisiblePrivacyCoverage(bundleID: old.bundleID, processID: old.processID,
                processStamp: process, windowID: old.windowID, windowFrame: old.windowFrame,
                tableScope: old.tableScope, readStartedNS: proofStarted, readFinishedNS: proofFinished,
                visibleNodeCount: old.visibleNodeCount, visibleTreeFingerprint: old.visibleTreeFingerprint,
                tableViewport: old.tableViewport, auxiliaryWindows: old.auxiliaryWindows)
        }
        let read = StructureRead(structure: structure, started: started, finished: finished,
            secureFrames: base.secureFrames, visiblePrivacy: coverage, privacyRejection: base.privacyRejection)
        return AXSessionRead(read: read, tree_revision: 1, observer_revision: 0,
            observer_available: false, observer_reason: "offline", started_unix_ms: 1, finished_unix_ms: 1,
            identity_boundary: SourceIdentityBoundary(namespace: sessionID, generation: identityGeneration),
            captureRootContinuous: rootContinuous)
    }
    let startupProcess = ProcessStamp(seconds: 1, micros: 0)
    let startupBefore = startupSessionRead(visiblePrivacySelfTestRead(), zIndex: 11,
        started: 10, finished: 20, proofStarted: 12, proofFinished: 19, identityGeneration: 1)
    let startupFresh = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49, identityGeneration: 2)
    let startupNative = [NativeWindow(id: 1, pid: 1,
        frame: startupFresh.read.structure.windows[0].frame, zIndex: 12)]
    let startupWindow = startupBefore.read.structure.windows[0]
    let startupPreviousOldRank = startupSessionRead(visiblePrivacySelfTestRead(), zIndex: 4,
        started: 10, finished: 20, proofStarted: 12, proofFinished: 19, identityGeneration: 1)
    let startupPreviousChangedTitle = startupSessionRead(visiblePrivacySelfTestRead(), zIndex: 4,
        started: 10, finished: 20, proofStarted: 12, proofFinished: 19,
        identityGeneration: 1, title: "Changed")
    let focusWindow = startupFresh.read.structure.windows[0]
    let focusApp = startupFresh.read.structure.app
    let focusScope = startupFresh.read.structure.table_scope_search?.requested_scope
    let focusPermissions = PermissionState(accessibility: true, screen_capture: true)
    func focusSessionRead(_ base: AXSessionRead, read: StructureRead? = nil,
                          observerAvailable: Bool = true,
                          rootContinuous: Bool?,
                          identityBoundary: SourceIdentityBoundary? = nil) -> AXSessionRead {
        AXSessionRead(read: read ?? base.read, tree_revision: base.tree_revision,
            observer_revision: base.observer_revision, observer_available: observerAvailable,
            observer_reason: observerAvailable ? nil : "offline",
            started_unix_ms: base.started_unix_ms, finished_unix_ms: base.finished_unix_ms,
            identity_boundary: identityBoundary ?? base.identity_boundary,
            captureRootContinuous: rootContinuous)
    }
    func focusLostRead(from base: AXSessionRead, started: UInt64, finished: UInt64,
                       reason: String = "target_not_frontmost") -> AXSessionRead {
        var structure = base.read.structure
        structure.complete = true; structure.incomplete_reason = nil
        structure.active_layer = nil; structure.window_context = nil
        if let search = structure.table_scope_search {
            structure.table_scope_search = TableScopeSearchResult(requested_scope: search.requested_scope,
                process_id: search.process_id, window_id: search.window_id,
                state: .incomplete(reason: reason), candidates: [])
        }
        let read = StructureRead(structure: structure, started: started, finished: finished,
            secureFrames: [], visiblePrivacy: nil, privacyRejection: .notFrontmost)
        return focusSessionRead(base, read: read, rootContinuous: nil)
    }
    let focusActive = focusSessionRead(startupFresh, rootContinuous: true)
    let focusAnchorCandidate = streamFocusContinuationAnchor(reading: focusActive, app: focusApp,
        fixedWindow: focusWindow, expectedSessionEpoch: 7, tableScope: focusScope,
        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
        permissions: focusPermissions, nativeWindows: startupNative)
    try requireTest(focusAnchorCandidate != nil,
                    "read-only recovery anchor needs the exact active AX root, session and private scope")
    guard let focusAnchor = focusAnchorCandidate else {
        throw NativeFailure("self-test failed: focus continuation anchor unavailable")
    }
    let selectedFocusWindow = StreamSelectedWindowIdentity(windowID: 1, processID: 1,
        bundleID: focusApp.bundle_id, frame: focusWindow.frame)
    try requireTest(streamFocusSelectedWindowMatches(selectedFocusWindow, anchor: focusAnchor)
                    && !streamFocusSelectedWindowMatches(StreamSelectedWindowIdentity(windowID: 2,
                        processID: 1, bundleID: focusApp.bundle_id, frame: focusWindow.frame), anchor: focusAnchor)
                    && !streamFocusSelectedWindowMatches(StreamSelectedWindowIdentity(windowID: 1,
                        processID: 2, bundleID: focusApp.bundle_id, frame: focusWindow.frame), anchor: focusAnchor)
                    && !streamFocusSelectedWindowMatches(StreamSelectedWindowIdentity(windowID: 1,
                        processID: 1, bundleID: "other.bundle", frame: focusWindow.frame), anchor: focusAnchor)
                    && !streamFocusSelectedWindowMatches(StreamSelectedWindowIdentity(windowID: 1,
                        processID: 1, bundleID: focusApp.bundle_id,
                        frame: Rect(CGRect(x: 10, y: 10, width: 20, height: 30))), anchor: focusAnchor),
                    "read-only recovery remains bound to the original SC selected-window identity")
    let focusLost = focusLostRead(from: focusActive, started: 70, finished: 80)
    let focusLostNative = [NativeWindow(id: 1, pid: 1, frame: focusWindow.frame, zIndex: 90)]
    try requireTest(streamFocusLossReadEligible(focusLost, anchor: focusAnchor,
                    retirementNs: 90, currentProcess: startupProcess,
                    currentBundleID: focusApp.bundle_id, permissions: focusPermissions,
                    nativeWindows: focusLostNative),
                    "exact not-frontmost read may retire pixels while preserving its fixed AX identity")
    let recoveredRaw = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 13,
        started: 101, finished: 120, proofStarted: 102, proofFinished: 119,
        identityGeneration: focusAnchor.identityBoundary.generation)
    let recoveredRead = focusSessionRead(recoveredRaw, rootContinuous: true)
    let recoveredNative = [NativeWindow(id: 1, pid: 1,
        frame: focusWindow.frame, zIndex: recoveredRead.read.structure.windows[0].z_index)]
    let recoveredWindow = streamFocusRecoveryWindow(anchor: focusAnchor,
        lostRead: focusLost, retirementNs: 100, fresh: recoveredRead,
        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
        permissions: focusPermissions, mailboxCancelled: false, taskCancelled: false,
        nativeWindows: recoveredNative)
    try requireTest(recoveredWindow?.window_id == focusWindow.window_id
                    && recoveredWindow?.z_index == 13,
                    "focus recovery accepts only a new matching active AX read and current CG layer")
    let recoveredAnchorCandidate = streamFocusContinuationAnchor(reading: recoveredRead, app: focusApp,
        fixedWindow: focusWindow, expectedRootRef: focusAnchor.rootRef,
        expectedSessionID: focusAnchor.sourceSessionID, expectedBoundary: focusAnchor.identityBoundary,
        expectedSessionEpoch: 7, tableScope: focusScope, currentProcess: startupProcess,
        currentBundleID: focusApp.bundle_id, permissions: focusPermissions,
        nativeWindows: recoveredNative)
    try requireTest(recoveredAnchorCandidate != nil,
                    "successful read-only focus recovery becomes the next active AX anchor")
    guard let recoveredAnchor = recoveredAnchorCandidate else {
        throw NativeFailure("self-test failed: recovered focus anchor unavailable")
    }
    let secondLoss = focusLostRead(from: recoveredRead, started: 131, finished: 140)
    let secondLossNative = [NativeWindow(id: 1, pid: 1, frame: focusWindow.frame, zIndex: 90)]
    let secondRecoveryRaw = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 14,
        started: 151, finished: 170, proofStarted: 152, proofFinished: 169,
        identityGeneration: recoveredAnchor.identityBoundary.generation)
    let secondRecoveryRead = focusSessionRead(secondRecoveryRaw, rootContinuous: true)
    let secondRecoveryNative = [NativeWindow(id: 1, pid: 1,
        frame: focusWindow.frame, zIndex: secondRecoveryRead.read.structure.windows[0].z_index)]
    try requireTest(streamFocusLossReadEligible(secondLoss, anchor: recoveredAnchor,
                        retirementNs: 150, currentProcess: startupProcess,
                        currentBundleID: focusApp.bundle_id, permissions: focusPermissions,
                        nativeWindows: secondLossNative)
                    && streamFocusRecoveryWindow(anchor: recoveredAnchor, lostRead: secondLoss,
                        retirementNs: 150, fresh: secondRecoveryRead,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, mailboxCancelled: false, taskCancelled: false,
                        nativeWindows: secondRecoveryNative)?.window_id == focusWindow.window_id,
                    "AX-only watch handles later active reads and a second focus loss without reviving pixels")
    let staleFocusReadRaw = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 13,
        started: 99, finished: 120, proofStarted: 100, proofFinished: 119,
        identityGeneration: focusAnchor.identityBoundary.generation)
    let staleFocusRead = focusSessionRead(staleFocusReadRaw, rootContinuous: true)
    let wrongEpochRaw = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 13,
        started: 101, finished: 120, proofStarted: 102, proofFinished: 119,
        epoch: 8, identityGeneration: focusAnchor.identityBoundary.generation)
    let wrongEpochRead = focusSessionRead(wrongEpochRaw, rootContinuous: true)
    let wrongBoundary = SourceIdentityBoundary(namespace: focusAnchor.identityBoundary.namespace,
        generation: focusAnchor.identityBoundary.generation + 1)
    let wrongBoundaryLost = focusSessionRead(focusLost, rootContinuous: nil, identityBoundary: wrongBoundary)
    let wrongRootLostRaw = startupSessionRead(visiblePrivacySelfTestRead(identitySuffix: "lost-replacement"),
        zIndex: 12, started: 61, finished: 69, proofStarted: 62, proofFinished: 68,
        identityGeneration: focusAnchor.identityBoundary.generation)
    let wrongRootLost = focusLostRead(from: focusSessionRead(wrongRootLostRaw, rootContinuous: true),
        started: 70, finished: 80)
    let wrongRootRaw = startupSessionRead(visiblePrivacySelfTestRead(identitySuffix: "replacement"),
        zIndex: 13, started: 101, finished: 120, proofStarted: 102, proofFinished: 119,
        identityGeneration: focusAnchor.identityBoundary.generation)
    let wrongRootRead = focusSessionRead(wrongRootRaw, rootContinuous: true)
    let brokenCaptureRootRead = focusSessionRead(recoveredRead, rootContinuous: false)
    let wrongFrameNative = [NativeWindow(id: 1, pid: 1,
        frame: Rect(CGRect(x: 40, y: 50, width: 100, height: 80)), zIndex: 13)]
    try requireTest(!streamFocusLossReadEligible(focusLostRead(from: focusActive,
                        started: 70, finished: 80, reason: "scope_boundary_changed"),
                        anchor: focusAnchor, retirementNs: 90,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, nativeWindows: focusLostNative)
                    && !streamFocusLossReadEligible(focusSessionRead(focusLost,
                        rootContinuous: nil, identityBoundary: wrongBoundary), anchor: focusAnchor,
                        retirementNs: 90, currentProcess: startupProcess,
                        currentBundleID: focusApp.bundle_id, permissions: focusPermissions,
                        nativeWindows: focusLostNative)
                    && !streamFocusLossReadEligible(wrongBoundaryLost, anchor: focusAnchor,
                        retirementNs: 90, currentProcess: startupProcess,
                        currentBundleID: focusApp.bundle_id, permissions: focusPermissions,
                        nativeWindows: focusLostNative)
                    && !streamFocusLossReadEligible(wrongRootLost, anchor: focusAnchor,
                        retirementNs: 90, currentProcess: startupProcess,
                        currentBundleID: focusApp.bundle_id, permissions: focusPermissions,
                        nativeWindows: focusLostNative)
                    && !streamFocusLossReadEligible(focusLostRead(from: focusActive,
                        started: 91, finished: 99), anchor: focusAnchor, retirementNs: 90,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, nativeWindows: focusLostNative)
                    && !streamFocusLossReadEligible(focusLost, anchor: focusAnchor,
                        retirementNs: 90, currentProcess: ProcessStamp(seconds: 2, micros: 0),
                        currentBundleID: focusApp.bundle_id, permissions: focusPermissions,
                        nativeWindows: focusLostNative)
                    && !streamFocusLossReadEligible(focusLost, anchor: focusAnchor,
                        retirementNs: 90, currentProcess: startupProcess,
                        currentBundleID: focusApp.bundle_id,
                        permissions: PermissionState(accessibility: true, screen_capture: false),
                        nativeWindows: focusLostNative),
                    "focus-loss retirement rejects wrong scope, generation, timing, process and permission")
    try requireTest(streamFocusRecoveryWindow(anchor: focusAnchor, lostRead: focusLost,
                        retirementNs: 100, fresh: staleFocusRead,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, mailboxCancelled: false, taskCancelled: false,
                        nativeWindows: recoveredNative) == nil
                    && streamFocusRecoveryWindow(anchor: focusAnchor, lostRead: focusLost,
                        retirementNs: 100, fresh: wrongEpochRead,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, mailboxCancelled: false, taskCancelled: false,
                        nativeWindows: recoveredNative) == nil
                    && streamFocusRecoveryWindow(anchor: focusAnchor, lostRead: focusLost,
                        retirementNs: 100, fresh: wrongRootRead,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, mailboxCancelled: false, taskCancelled: false,
                        nativeWindows: recoveredNative) == nil
                    && streamFocusRecoveryWindow(anchor: focusAnchor, lostRead: focusLost,
                        retirementNs: 100, fresh: brokenCaptureRootRead,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, mailboxCancelled: false, taskCancelled: false,
                        nativeWindows: recoveredNative) == nil
                    && streamFocusRecoveryWindow(anchor: focusAnchor, lostRead: focusLost,
                        retirementNs: 100, fresh: recoveredRead,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, mailboxCancelled: false, taskCancelled: false,
                        nativeWindows: wrongFrameNative) == nil
                    && streamFocusRecoveryWindow(anchor: focusAnchor, lostRead: focusLost,
                        retirementNs: 100, fresh: recoveredRead,
                        currentProcess: startupProcess, currentBundleID: focusApp.bundle_id,
                        permissions: focusPermissions, mailboxCancelled: true, taskCancelled: false,
                        nativeWindows: recoveredNative) == nil,
                    "focus recovery rejects stale read, changed epoch/root/CG geometry and cancellation")
    func startupFailureCode(_ result: Result<WindowInfo, StreamStartupBaselineFailure>) -> String? {
        if case .failure(let failure) = result { return failure.diagnosticCode }
        return nil
    }
    let validAXBaseline = classifyStreamStartupBaseline(previous: startupBefore,
        previousWindow: startupWindow, fresh: startupFresh, expectedSessionEpoch: 7,
        streamStartedNs: 30, currentProcess: startupProcess, nativeWindows: startupNative)
    let oldRankAXBaseline = classifyStreamStartupBaseline(previous: startupPreviousOldRank,
        previousWindow: startupWindow, fresh: startupFresh, expectedSessionEpoch: 7,
        streamStartedNs: 30, currentProcess: startupProcess, nativeWindows: startupNative)
    let oldRankChangedTitleCode = startupFailureCode(classifyStreamStartupBaseline(
        previous: startupPreviousChangedTitle, previousWindow: startupWindow, fresh: startupFresh,
        expectedSessionEpoch: 7, streamStartedNs: 30, currentProcess: startupProcess,
        nativeWindows: startupNative))
    let freshAXCGRankMismatchCode = startupFailureCode(classifyStreamStartupBaseline(
        previous: startupPreviousOldRank, previousWindow: startupWindow, fresh: startupFresh,
        expectedSessionEpoch: 7, streamStartedNs: 30, currentProcess: startupProcess,
        nativeWindows: [NativeWindow(id: 1, pid: 1,
            frame: startupFresh.read.structure.windows[0].frame, zIndex: 11)]))
    let rebound = streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
        fresh: startupFresh, expectedSessionEpoch: 7, streamStartedNs: 30,
        currentProcess: startupProcess, nativeWindows: startupNative)
    try requireTest(rebound?.z_index == 12
                    && startupFailureCode(validAXBaseline) == nil
                    && startupFailureCode(oldRankAXBaseline) == nil
                    && oldRankChangedTitleCode == "previous_ax_window_title_changed"
                    && freshAXCGRankMismatchCode == "native_window_layer_changed"
                    && startupBefore.read.structure.windows.count == 1
                    && startupFresh.read.structure.windows.count == 2
                    && captureReadPrivacyEligible(startupFresh.read, window: startupFresh.read.structure.windows[0]),
                    "startup baseline tolerates only the frozen prior rank; metadata and fresh AX/CG rank still agree")
    let brokenRoot = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49,
        identityGeneration: 2, rootContinuous: false)
    let unknownRoot = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49,
        identityGeneration: 2, rootContinuous: nil)
    try requireTest(unchangedPrivacyContext(before: startupFresh.read, after: unknownRoot.read)
                    && !streamStartupBaselineReadStable(before: startupFresh, fresh: unknownRoot,
                                                        window: startupWindow)
                    && unchangedPrivacyContext(before: startupFresh.read, after: brokenRoot.read)
                    && !streamStartupBaselineReadStable(before: startupFresh, fresh: brokenRoot,
                                                        window: startupWindow)
                    && streamStartupBaselineReadStable(before: startupFresh, fresh: startupFresh,
                                                        window: startupWindow),
                    "stable content cannot end startup retry until the same selected AX root is continuous")
    let brokenPreviousRoot = startupSessionRead(visiblePrivacySelfTestRead(), zIndex: 11,
        started: 10, finished: 20, proofStarted: 12, proofFinished: 19,
        identityGeneration: 1, rootContinuous: false)
    let otherSession = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49,
        sessionID: "other-session", identityGeneration: 2)
    let wrongEpoch = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49,
        epoch: 8, identityGeneration: 2)
    let regressedGeneration = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49, identityGeneration: 0)
    let changedTitle = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49,
        identityGeneration: 2, title: "Changed")
    var changedActiveLayer = startupFresh
    changedActiveLayer.read.structure.active_layer = "window-2"
    var missingFreshPrivacy = startupFresh
    missingFreshPrivacy.read.visiblePrivacy = nil
    let changedActiveLayerCode = startupFailureCode(classifyStreamStartupBaseline(previous: startupBefore,
        previousWindow: startupWindow, fresh: changedActiveLayer, expectedSessionEpoch: 7,
        streamStartedNs: 30, currentProcess: startupProcess, nativeWindows: startupNative))
    let changedEpochCode = startupFailureCode(classifyStreamStartupBaseline(previous: startupBefore,
        previousWindow: startupWindow, fresh: wrongEpoch, expectedSessionEpoch: 7,
        streamStartedNs: 30, currentProcess: startupProcess, nativeWindows: startupNative))
    let missingPrivacyCode = startupFailureCode(classifyStreamStartupBaseline(previous: startupBefore,
        previousWindow: startupWindow, fresh: missingFreshPrivacy, expectedSessionEpoch: 7,
        streamStartedNs: 30, currentProcess: startupProcess, nativeWindows: startupNative))
    let brokenRootStartup = startupSessionRead(visiblePrivacyAuxiliarySelfTestRead(), zIndex: 12,
        started: 31, finished: 50, proofStarted: 32, proofFinished: 49,
        identityGeneration: 2, rootContinuous: false)
    let rootStartupDiagnostic = preparedStreamAXBaselineFailureReason(
        reading: brokenRootStartup, window: startupWindow)
    let privacyStartupDiagnostic = preparedStreamAXBaselineFailureReason(
        reading: missingFreshPrivacy, window: startupWindow)
    try requireTest(rootStartupDiagnostic.contains("prepared stream AX privacy baseline unavailable")
                    && rootStartupDiagnostic.contains("privacy=eligible")
                    && rootStartupDiagnostic.contains("capture_root=discontinuous")
                    && rootStartupDiagnostic.contains("selected_window=matches")
                    && privacyStartupDiagnostic.contains("privacy=missing_coverage")
                    && privacyStartupDiagnostic.contains("capture_root=continuous")
                    && privacyStartupDiagnostic.contains("selected_window=matches")
                    && !rootStartupDiagnostic.contains(startupWindow.window_id)
                    && !rootStartupDiagnostic.contains(startupWindow.title ?? "Offline")
                    && !rootStartupDiagnostic.contains(startupFresh.read.structure.app.bundle_id),
                    "prepared startup failure reports fixed root/privacy tags without target identity or content")
    let selectedApp = startupFresh.read.structure.app
    let selectedSCWindow = StreamSelectedWindowIdentity(windowID: 1, processID: 1,
        bundleID: selectedApp.bundle_id, frame: startupFresh.read.structure.windows[0].frame)
    let selectedPermissions = PermissionState(accessibility: true, screen_capture: true)
    let validPostStart = classifyPostStartStreamBaseline(axBaseline: validAXBaseline,
        previousWindow: startupWindow, app: selectedApp, selectedWindow: selectedSCWindow,
        currentBundleID: selectedApp.bundle_id, permissions: selectedPermissions,
        mailboxCancelled: false, taskCancelled: false)
    let wrongSelectedFrame = StreamSelectedWindowIdentity(windowID: 1, processID: 1,
        bundleID: selectedApp.bundle_id, frame: Rect(CGRect(x: -20, y: 4, width: 1, height: 1)))
    let selectedFrameCode = startupFailureCode(classifyPostStartStreamBaseline(axBaseline: validAXBaseline,
        previousWindow: startupWindow, app: selectedApp, selectedWindow: wrongSelectedFrame,
        currentBundleID: selectedApp.bundle_id, permissions: selectedPermissions,
        mailboxCancelled: false, taskCancelled: false))
    let wrongSelectedIdentity = StreamSelectedWindowIdentity(windowID: 2, processID: 1,
        bundleID: selectedApp.bundle_id, frame: selectedSCWindow.frame)
    let selectedIdentityCode = startupFailureCode(classifyPostStartStreamBaseline(axBaseline: validAXBaseline,
        previousWindow: startupWindow, app: selectedApp, selectedWindow: wrongSelectedIdentity,
        currentBundleID: selectedApp.bundle_id, permissions: selectedPermissions,
        mailboxCancelled: false, taskCancelled: false))
    let runtimeBundleCode = startupFailureCode(classifyPostStartStreamBaseline(axBaseline: validAXBaseline,
        previousWindow: startupWindow, app: selectedApp, selectedWindow: selectedSCWindow,
        currentBundleID: nil, permissions: selectedPermissions,
        mailboxCancelled: false, taskCancelled: false))
    let permissionCode = startupFailureCode(classifyPostStartStreamBaseline(axBaseline: validAXBaseline,
        previousWindow: startupWindow, app: selectedApp, selectedWindow: selectedSCWindow,
        currentBundleID: selectedApp.bundle_id,
        permissions: PermissionState(accessibility: true, screen_capture: false),
        mailboxCancelled: false, taskCancelled: false))
    let cancellationCode = startupFailureCode(classifyPostStartStreamBaseline(axBaseline: validAXBaseline,
        previousWindow: startupWindow, app: selectedApp, selectedWindow: selectedSCWindow,
        currentBundleID: selectedApp.bundle_id, permissions: selectedPermissions,
        mailboxCancelled: false, taskCancelled: true))
    let mailboxCancellationCode = startupFailureCode(classifyPostStartStreamBaseline(axBaseline: validAXBaseline,
        previousWindow: startupWindow, app: selectedApp, selectedWindow: selectedSCWindow,
        currentBundleID: selectedApp.bundle_id, permissions: selectedPermissions,
        mailboxCancelled: true, taskCancelled: false))
    let contentFreeTags = [changedActiveLayerCode, changedEpochCode, missingPrivacyCode,
        selectedFrameCode, selectedIdentityCode, runtimeBundleCode, permissionCode,
        cancellationCode, mailboxCancellationCode].compactMap { $0 }.joined(separator: " ")
    try requireTest(startupFailureCode(validPostStart) == nil
                    && changedActiveLayerCode == "active_layer_changed"
                    && changedEpochCode == "session_epoch_changed"
                    && missingPrivacyCode == "fresh_ax_privacy_missing_coverage"
                    && selectedFrameCode == "selected_sc_window_geometry_changed"
                    && selectedIdentityCode == "selected_sc_window_identity_changed"
                    && runtimeBundleCode == "runtime_bundle_unavailable_or_changed"
                    && permissionCode == "screen_capture_permission_unavailable"
                    && cancellationCode == "task_cancelled"
                    && mailboxCancellationCode == "mailbox_cancelled"
                    && !contentFreeTags.contains(selectedApp.bundle_id)
                    && !contentFreeTags.contains(startupWindow.window_id)
                    && !contentFreeTags.contains(startupWindow.title ?? "Offline"),
                    "post-start diagnostics return closed AX, window, runtime, permission and cancellation tags without content")
    try requireTest(streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: brokenRoot, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: startupProcess, nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: brokenPreviousRoot, previousWindow: startupWindow,
                        fresh: startupFresh, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: startupProcess, nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: otherSession, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: startupProcess, nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: wrongEpoch, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: startupProcess, nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: regressedGeneration, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: startupProcess, nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: changedTitle, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: startupProcess, nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: startupFresh, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: ProcessStamp(seconds: 2, micros: 0), nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: startupFresh, expectedSessionEpoch: 7, streamStartedNs: 31,
                        currentProcess: startupProcess, nativeWindows: startupNative) == nil
                    && streamStartupBaselineWindow(previous: startupBefore, previousWindow: startupWindow,
                        fresh: startupFresh, expectedSessionEpoch: 7, streamStartedNs: 30,
                        currentProcess: startupProcess,
                        nativeWindows: [NativeWindow(id: 1, pid: 1,
                            frame: startupFresh.read.structure.windows[0].frame, zIndex: 11)]) == nil,
                    "startup baseline rejects selected AX-root, session, process, metadata, freshness and CG-window changes")
    return ["stream_terminal_health_is_scoped_and_closed",
            "stream_terminal_health_rejects_invalid_identity_and_sequence",
            "stream_terminal_failure_suppresses_only_generic_error_response",
            "stream_revalidation_failed_side_diagnostic", "stream_revalidation_diagnostic_redacted",
            "stream_revalidation_diagnostic_not_authority",
            "stream_partial_auxiliary_inventory_preserved", "stream_auxiliary_cross_read_changes_rejected",
            "stream_post_start_baseline_rebinds_only_same_registered_window",
            "stream_post_start_baseline_rejects_changed_identity_or_expired_proof",
            "stream_post_start_baseline_failure_tags_are_closed_and_content_free",
            "stream_prepared_baseline_failure_tags_are_closed_and_content_free",
            "stream_startup_stability_requires_continuous_capture_root",
            "stream_scoped_private_coverage_preserved", "stream_scope_census_is_not_pixel_authority",
            "stream_original_callback_clock", "stream_identity_boundary_dto",
            "stream_fractional_source_age_conservative",
            "stream_content_points_1x", "stream_content_points_retina", "stream_content_padding_rejected", "stream_idle_preserves_pending_pixels",
            "stream_idle_preserves_pixel_time",
            "stream_queued_frame_preceding_ax_baseline", "stream_missing_preceding_ax_rejected",
            "stream_uncaptured_indicator_scoped", "stream_global_sensitive_evidence_retained",
            "stream_readonly_input_activity_separate", "stream_inactive_unique_standard_window",
            "stream_inactive_sharing_dialog_excluded",
            "stream_inactive_ambiguous_windows_rejected", "stream_modal_parent_capture_retained",
            "stream_modal_inactive_capture_policy_preserved",
            "stream_modal_mismatch_retires", "stream_modal_active_unknown_not_inferred",
            "stream_modal_unrelated_window_policy_preserved", "stream_modal_partial_not_promoted",
            "stream_latest_frame_gap", "stream_owned_bgra_image", "stream_mach_time_overflow",
            "stream_retired_mailbox_discards_late_pixels",
            "stream_readonly_focus_anchor_and_recovery",
            "stream_readonly_focus_keeps_original_sc_window_binding",
            "stream_readonly_focus_loss_fails_closed",
            "stream_readonly_focus_recovery_rejects_stale_or_changed_identity",
            "stream_readonly_focus_continuation_survives_second_focus_loss",
            "stream_post_publication_value_change_rebaseline_bounded", "stream_partial_unknown_rebaseline_rejected",
            "stream_sensitive_missing_root_window_rebaseline_rejected", "stream_refresh_requires_new_full_complete_pixels",
            "stream_initial_complete_deadline_independent_of_idle_callbacks"]
        + ["stream_refresh_filters_transitions_before_queue_replacement", "stream_ordinary_queue_gap_preserved",
           "stream_refresh_unsafe_cobatch_not_hidden", "stream_refresh_invalid_clock_fatal",
           "stream_pending_full_queue_gap_preserved", "stream_gap_recovery_requires_later_native_pixels",
           "stream_pending_unsafe_survives_end_refresh_until_drain"]
}
