//! Private wire DTO for one typed TextEdit first-save stage. This packet is
//! separate from NativeProbe and the file-backed owned-value protocol.

use std::collections::BTreeMap;

use execution_core::backend::OwnedFirstSaveSubmitContext;
use interaction_contracts::desktop::device::{ActionIntent, SurfaceRef};
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveDeviceAuthorization, OwnedFirstSaveExecutionRequest, OwnedFirstSaveOneShotGrant,
};
use interaction_contracts::desktop::primitive::Primitive;
use serde::{Deserialize, Serialize};

pub(super) const REQUEST_LIMIT: u64 = 64 * 1024;
const MAX_REASON_BYTES: usize = 512;
const DEPENDENCIES: [&str; 4] = ["authorization", "focus", "window", "owned_scope"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeOwnedFirstSaveRequest {
    pub protocol_version: u16,
    pub session_epoch: u64,
    pub command: String,
    pub owned_first_save: NativeOwnedFirstSavePayload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeOwnedFirstSavePayload {
    pub grant: Box<OwnedFirstSaveOneShotGrant>,
    pub action_intent: Box<ActionIntent>,
    pub stop_seq: u64,
    pub guard_revision: u64,
    pub clock_domain: String,
    pub surface: SurfaceRef,
    pub dependencies: BTreeMap<String, u64>,
}

impl NativeOwnedFirstSaveRequest {
    pub(super) fn build(
        context: &OwnedFirstSaveSubmitContext<'_>,
        primitive: &Primitive,
        authorization: &OwnedFirstSaveDeviceAuthorization,
        guard_revision: u64,
        epoch: u64,
        clock_domain: &str,
    ) -> Result<Self, String> {
        let stage_request = OwnedFirstSaveExecutionRequest {
            grant: Box::new(context.grant.clone()),
            intent: Box::new(context.intent.clone()),
            acked_stop_seq: context.stop_seq,
        };
        stage_request.validate_for_authorization(authorization)?;
        if guard_revision == 0
            || epoch != context.intent.session_epoch
            || context.intent.steps.len() != 1
            || context.intent.steps[0].primitive != *primitive
            || context.intent.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || context.valid_until_ms > context.grant.expires_ms
            || context.command_end_ms > context.valid_until_ms
            || clock_domain != context.grant.source_proof.read.clock_domain
            || context
                .intent
                .dependencies
                .keys()
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>()
                != std::collections::BTreeSet::from(DEPENDENCIES)
        {
            return Err("typed first-save request differs from its current stage authority".into());
        }
        Ok(Self {
            protocol_version: 1,
            session_epoch: epoch,
            command: "owned_first_save_submit".into(),
            owned_first_save: NativeOwnedFirstSavePayload {
                grant: Box::new(context.grant.clone()),
                action_intent: Box::new(context.intent.clone()),
                stop_seq: context.stop_seq,
                guard_revision,
                clock_domain: clock_domain.into(),
                surface: context.intent.surface.clone(),
                dependencies: context.intent.dependencies.clone(),
            },
        })
    }

    pub(super) fn valid_for(&self, epoch: u64) -> bool {
        self.protocol_version == 1
            && self.session_epoch == epoch
            && self.command == "owned_first_save_submit"
            && self.owned_first_save.guard_revision > 0
            && self.owned_first_save.grant.scope.session_epoch == epoch
            && self.owned_first_save.action_intent.session_epoch == epoch
            && self.owned_first_save.action_intent.intent_id
                == self.owned_first_save.grant.intent_id
            && self.owned_first_save.action_intent.surface == self.owned_first_save.surface
            && self.owned_first_save.action_intent.dependencies
                == self.owned_first_save.dependencies
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeOwnedFirstSaveResponse {
    pub protocol_version: u16,
    pub kind: String,
    pub session_epoch: u64,
    pub request_id: String,
    pub intent_id: String,
    pub grant_id: String,
    pub outcome: String,
    pub reason: String,
    pub submitted: bool,
    #[serde(default)]
    pub committed_ms: Option<u64>,
    #[serde(default)]
    pub returned_ms: Option<u64>,
}

impl NativeOwnedFirstSaveResponse {
    pub(super) fn valid_for(&self, request: &NativeOwnedFirstSaveRequest, epoch: u64) -> bool {
        let payload = &request.owned_first_save;
        if self.protocol_version != 1
            || self.kind != "owned_first_save_submit"
            || self.session_epoch != epoch
            || self.session_epoch != request.session_epoch
            || self.request_id != payload.action_intent.intent_id
            || self.intent_id != payload.action_intent.intent_id
            || self.grant_id != payload.grant.grant_id
            || self.reason.len() > MAX_REASON_BYTES
            || self.reason.chars().any(char::is_control)
        {
            return false;
        }
        match self.outcome.as_str() {
            "applied" => {
                self.submitted
                    && self.committed_ms.is_some_and(|time| {
                        time >= payload.grant.issued_ms && time < payload.grant.expires_ms
                    })
                    && self.returned_ms.is_some_and(|time| {
                        self.committed_ms.is_some_and(|committed| time >= committed)
                            && time < payload.grant.expires_ms
                    })
            }
            "unknown" => {
                self.submitted
                    && match (self.committed_ms, self.returned_ms) {
                        (Some(committed), Some(returned)) => {
                            committed >= payload.grant.issued_ms
                                && committed < payload.grant.expires_ms
                                && returned >= committed
                                && returned < payload.grant.expires_ms
                        }
                        (Some(committed), None) => {
                            committed >= payload.grant.issued_ms
                                && committed < payload.grant.expires_ms
                        }
                        (None, Some(_)) | (None, None) => false,
                    }
            }
            "rejected" | "expired" | "revoked" | "stop_latched" | "context_unresolved" => {
                !self.submitted && self.committed_ms.is_none() && self.returned_ms.is_none()
            }
            _ => false,
        }
    }
}

pub(super) fn request_wire_within_bounds(
    request: &NativeOwnedFirstSaveRequest,
    epoch: u64,
) -> bool {
    if !request.valid_for(epoch) {
        return false;
    }
    serde_json::to_vec(request)
        .is_ok_and(|bytes| !bytes.is_empty() && bytes.len() as u64 <= REQUEST_LIMIT)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use interaction_contracts::desktop::device::{ActionIntent, CoordinateSpace, SurfaceRef};
    use interaction_contracts::desktop::domain::ExecutionDomain;
    use interaction_contracts::desktop::ids::{AttemptId, ObjectRef, RequestId, RootTaskId};
    use interaction_contracts::desktop::owned_first_save::{
        OwnedFirstSaveActionTargetEvidence, OwnedFirstSaveActionTargetRole,
        OwnedFirstSaveDocumentFormat, OwnedFirstSaveDocumentFormatEvidence,
        OwnedFirstSaveLinkedPanelEvidence, OwnedFirstSaveOneShotGrant, OwnedFirstSaveReadIdentity,
        OwnedFirstSaveScope, OwnedFirstSaveSourceFact, OwnedFirstSaveSourceProof,
        OwnedFirstSaveStage, OwnedFirstSaveTargetChild,
    };
    use interaction_contracts::desktop::source::{
        KernelProcessIdentity, Rect, SourceIdentityBoundary,
    };

    use super::*;

    fn request_fixture() -> NativeOwnedFirstSaveRequest {
        let process = KernelProcessIdentity {
            pid: 42,
            start_seconds: 1_700_000_000,
            start_micros: 123_456,
        };
        let scope = OwnedFirstSaveScope {
            root_task_id: RootTaskId::new("root-first-save-1").unwrap(),
            task_revision: 1,
            root_epoch: 1,
            attempt_id: AttemptId::new("attempt-first-save-1").unwrap(),
            session_epoch: 7,
            task_id: "TEXTEDIT-01".into(),
            untitled_registration_id: "11111111-1111-4111-8111-111111111111".into(),
            owner_process: process.clone(),
            owner_window_id: "window-textedit-42".into(),
            target_path_sha256: "a".repeat(64),
            target_directory_sha256: "b".repeat(64),
            requested_content_sha256: "c".repeat(64),
            requested_content_byte_count: 12,
        };
        let stage = OwnedFirstSaveStage::SetDirectory;
        let panel = OwnedFirstSaveLinkedPanelEvidence {
            owner_process: process,
            owner_window_id: scope.owner_window_id.clone(),
            panel_process: KernelProcessIdentity {
                pid: 99,
                start_seconds: 1_700_000_001,
                start_micros: 123_456,
            },
            panel_window_id: "save-panel-99".into(),
            panel_parent_window_id: scope.owner_window_id.clone(),
            owner_sheet_window_ids: vec!["save-panel-99".into()],
            application_focused_window_id: "save-panel-99".into(),
            system_focused_window_id: "save-panel-99".into(),
            census_complete: true,
            plain_text: true,
        };
        let frame = Rect {
            x: 20.0,
            y: 20.0,
            width: 120.0,
            height: 24.0,
        };
        let target_ref = ObjectRef::new("directory-field").unwrap();
        let identifier = Some("savePanel.directory".into());
        let label = Some("Where".into());
        let source_proof = OwnedFirstSaveSourceProof {
            scope: scope.clone(),
            stage,
            read: OwnedFirstSaveReadIdentity {
                source_session_id: "source-session-first-save".into(),
                session_epoch: 7,
                snapshot_id: RequestId::new("snapshot-first-save-1").unwrap(),
                clock_domain: "macos/7/wall".into(),
                identity_boundary: SourceIdentityBoundary {
                    namespace: "22222222-2222-4222-8222-222222222222".into(),
                    generation: 1,
                },
                source_sequence: 1,
                observed_ms: 10,
                valid_until_ms: 45,
            },
            target_ref: stage.target_ref().into(),
            document_format: OwnedFirstSaveDocumentFormatEvidence {
                document_format: OwnedFirstSaveDocumentFormat::PlainText,
                format_menu_census_complete: true,
                enabled_make_rich_text_item_count: 1,
                make_plain_text_item_count: 0,
            },
            action_target: OwnedFirstSaveActionTargetEvidence {
                object_ref: target_ref.clone(),
                parent_object_ref: ObjectRef::new("save-panel-parent").unwrap(),
                containing_window_id: panel.panel_window_id.clone(),
                parent_role: "AXSheet".into(),
                role: OwnedFirstSaveActionTargetRole::SavePanelDirectoryField,
                identifier: identifier.clone(),
                label: label.clone(),
                frame,
                parent_children: vec![OwnedFirstSaveTargetChild {
                    object_ref: target_ref,
                    role: "AXTextField".into(),
                    identifier,
                    label,
                    frame,
                }],
                target_child_index: 0,
                parent_census_complete: true,
                enabled: true,
                secure: false,
                value_settable: true,
                press_action: false,
            },
            fact: OwnedFirstSaveSourceFact::SavePanel {
                panel: Box::new(panel),
            },
        };
        let grant = Box::new(OwnedFirstSaveOneShotGrant {
            scope: scope.clone(),
            stage,
            grant_id: "grant-first-save-1".into(),
            intent_id: "intent-first-save-1".into(),
            source_proof: Box::new(source_proof),
            issued_ms: 15,
            expires_ms: 40,
        });
        let surface = SurfaceRef {
            id: "main".into(),
            epoch: 7,
        };
        let dependencies = BTreeMap::from([
            ("authorization".into(), 1),
            ("focus".into(), 1),
            ("owned_scope".into(), 1),
            ("window".into(), 1),
        ]);
        NativeOwnedFirstSaveRequest {
            protocol_version: 1,
            session_epoch: 7,
            command: "owned_first_save_submit".into(),
            owned_first_save: NativeOwnedFirstSavePayload {
                grant,
                action_intent: Box::new(ActionIntent {
                    intent_id: "intent-first-save-1".into(),
                    attempt_id: Some(scope.attempt_id.to_string()),
                    task_id: scope.root_task_id.to_string(),
                    task_revision: scope.task_revision,
                    root_epoch: scope.root_epoch,
                    session_epoch: 7,
                    execution_domain: ExecutionDomain::ForegroundNative,
                    permit: interaction_contracts::desktop::device::PermitRef {
                        id: "permit-first-save-1".into(),
                        generation: 1,
                    },
                    surface: surface.clone(),
                    target_ref: stage.target_ref().into(),
                    binding_fingerprint: None,
                    binding_proof: None,
                    owned_document_proof: None,
                    coordinate_space: CoordinateSpace::DisplayPoints,
                    dependencies: dependencies.clone(),
                    evidence_id: "snapshot-first-save-1".into(),
                    latest_start_ms: 20,
                    duration_ms: 10,
                    steps: vec![],
                }),
                stop_seq: 0,
                guard_revision: 1,
                clock_domain: "macos/7/wall".into(),
                surface,
                dependencies,
            },
        }
    }

    fn response(outcome: &str) -> NativeOwnedFirstSaveResponse {
        NativeOwnedFirstSaveResponse {
            protocol_version: 1,
            kind: "owned_first_save_submit".into(),
            session_epoch: 7,
            request_id: "intent-first-save-1".into(),
            intent_id: "intent-first-save-1".into(),
            grant_id: "grant-first-save-1".into(),
            outcome: outcome.into(),
            reason: "redacted fixture".into(),
            submitted: true,
            committed_ms: Some(20),
            returned_ms: Some(21),
        }
    }

    #[test]
    fn response_decoder_requires_exact_first_save_request_correlation() {
        let request = request_fixture();
        assert!(request.valid_for(7));
        assert!(response("applied").valid_for(&request, 7));

        let mut wrong_request_id = response("applied");
        wrong_request_id.request_id = "other-intent".into();
        assert!(!wrong_request_id.valid_for(&request, 7));

        let mut wrong_intent_id = response("applied");
        wrong_intent_id.intent_id = "other-intent".into();
        assert!(!wrong_intent_id.valid_for(&request, 7));

        let mut wrong_grant_id = response("applied");
        wrong_grant_id.grant_id = "other-grant".into();
        assert!(!wrong_grant_id.valid_for(&request, 7));

        let mut wrong_epoch = response("applied");
        wrong_epoch.session_epoch = 8;
        assert!(!wrong_epoch.valid_for(&request, 7));
    }

    #[test]
    fn committed_unknown_requires_a_known_start_and_never_claims_return() {
        let request = request_fixture();
        let mut unknown = response("unknown");
        unknown.returned_ms = None;
        assert!(unknown.valid_for(&request, 7));

        unknown.returned_ms = Some(22);
        assert!(unknown.valid_for(&request, 7));

        unknown.committed_ms = None;
        assert!(!unknown.valid_for(&request, 7));
        unknown.returned_ms = None;
        assert!(!unknown.valid_for(&request, 7));

        unknown.committed_ms = Some(20);
        unknown.returned_ms = Some(19);
        assert!(!unknown.valid_for(&request, 7));
        unknown.returned_ms = Some(40);
        assert!(!unknown.valid_for(&request, 7));
    }
}
