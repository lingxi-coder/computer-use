import Foundation

private struct ModalParentActivationDynamicKey: CodingKey {
    let stringValue: String
    let intValue: Int? = nil

    init(_ string: String) { stringValue = string }
    init?(stringValue: String) { self.init(stringValue) }
    init?(intValue: Int) { return nil }
}

private func requireModalParentActivationKeys(
    _ decoder: Decoder,
    exactly expected: Set<String>
) throws {
    let values = try decoder.container(keyedBy: ModalParentActivationDynamicKey.self)
    guard Set(values.allKeys.map(\.stringValue)) == expected else {
        throw DecodingError.dataCorrupted(.init(
            codingPath: decoder.codingPath,
            debugDescription: "modal parent activation fields do not match the frozen contract"
        ))
    }
}

/// Static authorization for one configured normal parent window. The parent
/// identifier comes from immutable Device configuration and is never learned
/// from the current Source witness.
struct NativeModalParentActivationBindingScope: Codable, Sendable, Equatable {
    let allowed_scope: NativeModalAllowedScope
    let parent_window_id: String

    private enum CodingKeys: String, CodingKey { case allowed_scope, parent_window_id }

    init(allowed_scope: NativeModalAllowedScope, parent_window_id: String) {
        self.allowed_scope = allowed_scope
        self.parent_window_id = parent_window_id
    }

    init(from decoder: Decoder) throws {
        try requireModalParentActivationKeys(decoder, exactly: ["allowed_scope", "parent_window_id"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        allowed_scope = try values.decode(NativeModalAllowedScope.self, forKey: .allowed_scope)
        parent_window_id = try values.decode(String.self, forKey: .parent_window_id)
    }

    var valid: Bool {
        allowed_scope.valid && Self.canonicalWindowID(parent_window_id)
    }

    private static func canonicalWindowID(_ value: String) -> Bool {
        guard value.hasPrefix("window-"),
              let number = UInt32(value.dropFirst("window-".count)), number > 0 else { return false }
        return value == "window-\(number)"
    }
}

struct NativeDeviceContextModalActivationParent: Codable, Sendable, Equatable {
    let window_id: String
    let frame: HitRect
    let z_index: UInt32
    let kind: NativeDeviceContextLayerKind
    let modal: Bool

    private enum CodingKeys: String, CodingKey { case window_id, frame, z_index, kind, modal }

    init(window_id: String, frame: HitRect, z_index: UInt32,
         kind: NativeDeviceContextLayerKind, modal: Bool) {
        self.window_id = window_id
        self.frame = frame
        self.z_index = z_index
        self.kind = kind
        self.modal = modal
    }

    init(from decoder: Decoder) throws {
        try requireModalParentActivationKeys(decoder,
            exactly: ["window_id", "frame", "z_index", "kind", "modal"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        window_id = try values.decode(String.self, forKey: .window_id)
        frame = try values.decode(HitRect.self, forKey: .frame)
        z_index = try values.decode(UInt32.self, forKey: .z_index)
        kind = try values.decode(NativeDeviceContextLayerKind.self, forKey: .kind)
        modal = try values.decode(Bool.self, forKey: .modal)
    }
}

struct NativeDeviceContextModalActivationSheet: Codable, Sendable, Equatable {
    let window_id: String
    let parent_window_id: String
    let frame: HitRect
    let z_index: UInt32
    let kind: NativeDeviceContextLayerKind
    let modal: Bool
    let ax_modal: NativeModalAxModalState

    private enum CodingKeys: String, CodingKey {
        case window_id, parent_window_id, frame, z_index, kind, modal, ax_modal
    }

    init(window_id: String, parent_window_id: String, frame: HitRect, z_index: UInt32,
         kind: NativeDeviceContextLayerKind, modal: Bool, ax_modal: NativeModalAxModalState) {
        self.window_id = window_id
        self.parent_window_id = parent_window_id
        self.frame = frame
        self.z_index = z_index
        self.kind = kind
        self.modal = modal
        self.ax_modal = ax_modal
    }

    init(from decoder: Decoder) throws {
        try requireModalParentActivationKeys(decoder,
            exactly: ["window_id", "parent_window_id", "frame", "z_index", "kind", "modal", "ax_modal"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        window_id = try values.decode(String.self, forKey: .window_id)
        parent_window_id = try values.decode(String.self, forKey: .parent_window_id)
        frame = try values.decode(HitRect.self, forKey: .frame)
        z_index = try values.decode(UInt32.self, forKey: .z_index)
        kind = try values.decode(NativeDeviceContextLayerKind.self, forKey: .kind)
        modal = try values.decode(Bool.self, forKey: .modal)
        ax_modal = try values.decode(NativeModalAxModalState.self, forKey: .ax_modal)
    }
}

struct NativeDeviceContextModalActivationCensus: Codable, Sendable, Equatable {
    let complete: Bool
    let scanned_nodes: UInt16
    let interactive_controls: UInt8
    let matching_scope_controls: UInt8
    let secure_nodes: UInt8

    private enum CodingKeys: String, CodingKey {
        case complete, scanned_nodes, interactive_controls, matching_scope_controls, secure_nodes
    }

    init(complete: Bool, scanned_nodes: UInt16, interactive_controls: UInt8,
         matching_scope_controls: UInt8, secure_nodes: UInt8) {
        self.complete = complete
        self.scanned_nodes = scanned_nodes
        self.interactive_controls = interactive_controls
        self.matching_scope_controls = matching_scope_controls
        self.secure_nodes = secure_nodes
    }

    init(from decoder: Decoder) throws {
        try requireModalParentActivationKeys(decoder,
            exactly: ["complete", "scanned_nodes", "interactive_controls", "matching_scope_controls", "secure_nodes"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        complete = try values.decode(Bool.self, forKey: .complete)
        scanned_nodes = try values.decode(UInt16.self, forKey: .scanned_nodes)
        interactive_controls = try values.decode(UInt8.self, forKey: .interactive_controls)
        matching_scope_controls = try values.decode(UInt8.self, forKey: .matching_scope_controls)
        secure_nodes = try values.decode(UInt8.self, forKey: .secure_nodes)
    }

    var valid: Bool {
        complete && (1...128).contains(scanned_nodes)
            && interactive_controls == 1 && matching_scope_controls == 1 && secure_nodes == 0
    }
}

/// Value-only Device context for the inactive-parent activation route. AX
/// references, modal labels, control values and actions remain in the private
/// Reader invocation and never enter this witness.
struct NativeDeviceContextModalParentActivationV1: Codable, Sendable, Equatable {
    let app: NativeDeviceContextApp
    let source_session_id: String
    let session_epoch: UInt64
    let process: NativeMenuProcessIdentity
    let parent: NativeDeviceContextModalActivationParent
    let sheet: NativeDeviceContextModalActivationSheet
    let census: NativeDeviceContextModalActivationCensus
    let verified_source_sequence: UInt64
    let verified_observed_ms: UInt64

    private enum CodingKeys: String, CodingKey {
        case app, source_session_id, session_epoch, process, parent, sheet, census
        case verified_source_sequence, verified_observed_ms
    }

    init(app: NativeDeviceContextApp, source_session_id: String, session_epoch: UInt64,
         process: NativeMenuProcessIdentity, parent: NativeDeviceContextModalActivationParent,
         sheet: NativeDeviceContextModalActivationSheet,
         census: NativeDeviceContextModalActivationCensus,
         verified_source_sequence: UInt64, verified_observed_ms: UInt64) {
        self.app = app
        self.source_session_id = source_session_id
        self.session_epoch = session_epoch
        self.process = process
        self.parent = parent
        self.sheet = sheet
        self.census = census
        self.verified_source_sequence = verified_source_sequence
        self.verified_observed_ms = verified_observed_ms
    }

    init(from decoder: Decoder) throws {
        try requireModalParentActivationKeys(decoder, exactly: [
            "app", "source_session_id", "session_epoch", "process", "parent", "sheet", "census",
            "verified_source_sequence", "verified_observed_ms",
        ])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        app = try values.decode(NativeDeviceContextApp.self, forKey: .app)
        source_session_id = try values.decode(String.self, forKey: .source_session_id)
        session_epoch = try values.decode(UInt64.self, forKey: .session_epoch)
        process = try values.decode(NativeMenuProcessIdentity.self, forKey: .process)
        parent = try values.decode(NativeDeviceContextModalActivationParent.self, forKey: .parent)
        sheet = try values.decode(NativeDeviceContextModalActivationSheet.self, forKey: .sheet)
        census = try values.decode(NativeDeviceContextModalActivationCensus.self, forKey: .census)
        verified_source_sequence = try values.decode(UInt64.self, forKey: .verified_source_sequence)
        verified_observed_ms = try values.decode(UInt64.self, forKey: .verified_observed_ms)
    }

    var validShape: Bool {
        guard process.valid, census.valid,
              !source_session_id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              source_session_id.utf8.count <= 256,
              !source_session_id.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }),
              session_epoch > 0, verified_source_sequence > 0, verified_observed_ms > 0,
              app.bundle_id == "com.lingxi.computer-user.mvp-fixture",
              app.pid > 0, app.pid <= UInt32(Int32.max), process.pid == app.pid,
              Self.canonicalWindowID(parent.window_id),
              Self.canonicalWindowID(sheet.window_id), Self.canonicalWindowID(sheet.parent_window_id),
              parent.window_id != sheet.window_id,
              sheet.parent_window_id == parent.window_id,
              parent.kind == .window, !parent.modal, parent.frame.valid,
              sheet.kind == .sheet, sheet.modal, sheet.frame.valid,
              sheet.z_index < parent.z_index,
              sheet.ax_modal == .absent || sheet.ax_modal == .falseValue else { return false }
        return true
    }

    func valid(for scope: NativeModalParentActivationBindingScope) -> Bool {
        scope.valid && validShape && parent.window_id == scope.parent_window_id
    }

    var serializedSizeWithinLimit: Bool {
        guard let data = try? JSONEncoder().encode(self) else { return false }
        return data.count <= 4 * 1024
    }

    private static func canonicalWindowID(_ value: String) -> Bool {
        guard value.hasPrefix("window-"),
              let number = UInt32(value.dropFirst("window-".count)), number > 0 else { return false }
        return value == "window-\(number)"
    }
}

/// Exact DeviceContextWitness envelope used when this value is registered in
/// the shared NativeDeviceContextWitness enum.
enum NativeModalParentActivationDeviceWitness: Codable, Sendable, Equatable {
    case modalParentActivationV1(NativeDeviceContextModalParentActivationV1)

    private enum CodingKeys: String, CodingKey { case scope, context }

    init(from decoder: Decoder) throws {
        try requireModalParentActivationKeys(decoder, exactly: ["scope", "context"])
        let values = try decoder.container(keyedBy: CodingKeys.self)
        guard try values.decode(String.self, forKey: .scope) == "modal_parent_activation_v1" else {
            throw DecodingError.dataCorruptedError(forKey: .scope, in: values,
                debugDescription: "unknown modal parent activation witness scope")
        }
        self = .modalParentActivationV1(
            try values.decode(NativeDeviceContextModalParentActivationV1.self, forKey: .context))
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .modalParentActivationV1(let context):
            try values.encode("modal_parent_activation_v1", forKey: .scope)
            try values.encode(context, forKey: .context)
        }
    }
}

/// Immutable session pin consumed only by the dedicated activation Reader.
struct NativeModalParentActivationExecutionPin: Sendable, Equatable {
    let scope: NativeModalParentActivationBindingScope
    let processStamp: DeviceProcessStamp

    init?(scope: NativeModalParentActivationBindingScope, processStamp: DeviceProcessStamp) {
        guard scope.valid, processStamp.seconds > 0, processStamp.micros < 1_000_000 else { return nil }
        self.scope = scope
        self.processStamp = processStamp
    }
}
