use super::*;
use interaction_contracts::desktop::ids::RootTaskId;
use interaction_contracts::desktop::visual_memory::*;

fn scope() -> VisualScope {
    VisualScope {
        root_task_id: RootTaskId::new("root-1").unwrap(),
        task_revision: 1,
        root_epoch: 1,
        host_session_id: "session-1".into(),
        app_id: "example.app".into(),
        data_scope_id: "document-1".into(),
        account: VisualAccount::Known {
            account_id: "account-1".into(),
            tenant_id: Some("tenant-1".into()),
        },
        scope_epoch: 1,
        source_policy: VisualSourcePolicy::VisualOnly,
        continuity_proven: true,
    }
}

fn permissions() -> VisualPermissions {
    VisualPermissions {
        history_enabled: true,
        retain_window: true,
        retain_roi: true,
        send_roi: true,
        send_window: false,
    }
}

fn image(asset_id: &str, kind: VisualImageKind) -> VisualImageRef {
    VisualImageRef {
        asset_id: asset_id.into(),
        sha256: "a".repeat(64),
        width: 100,
        height: 100,
        source_width: 100,
        source_height: 100,
        encoded_bytes: 100,
        redaction_revision: 1,
        image_kind: kind,
    }
}

fn evidence(id: &str, sequence: u64) -> VisualEvidence {
    VisualEvidence {
        evidence_id: id.into(),
        event_id: format!("event-{id}"),
        event_sequence: sequence,
        available_sequence: sequence,
        scope: scope(),
        provenance: VisualProvenance {
            clock_id: "clock-1".into(),
            source_id: "source-1".into(),
            watch_id: "watch-1".into(),
            source_epoch: 1,
            source_sequence: sequence,
            frame_id: format!("frame-{id}"),
            evidence_group: format!("group-{id}"),
            capture_started_ms: 100,
            capture_finished_ms: 101,
            available_at_ms: 102,
        },
        recorded_at_ms: 103,
        expires_at_ms: 1_000,
        kind: VisualEventKind::BeforeAction,
        outcome: VisualOutcome::Unknown,
        verification_ref: None,
        action: None,
        summary: "Settings panel before saving".into(),
        summary_source_assets: vec!["roi-1".into()],
        original_permissions: permissions(),
        images: vec![
            image("window-1", VisualImageKind::TaskWindow {}),
            image(
                "roi-1",
                VisualImageKind::Roi {
                    rect: VisualRoi {
                        x: 10,
                        y: 10,
                        width: 50,
                        height: 50,
                    },
                },
            ),
        ],
        state: VisualEvidenceState::Active,
    }
}

fn history() -> VisualHistory {
    VisualHistory::new(32, 128 * 1024, 1).unwrap()
}

fn access(history: &VisualHistory) -> VisualHistoryAccess {
    let version = history.version();
    VisualHistoryAccess {
        fence: VisualHistoryFence {
            scope: scope(),
            clock_id: "clock-1".into(),
            cutoff_sequence: version.available_sequence,
            deletion_sequence: version.deletion_sequence,
            revocation_sequence: version.revocation_sequence,
            policy_sequence: version.policy_sequence,
        },
        permissions: permissions(),
        audience: VisualAudience::Local,
        now_ms: 150,
        deadline_ms: 500,
    }
}

fn query() -> HistoryQuery {
    HistoryQuery {
        text: String::new(),
        event_kind: None,
        limit: 8,
    }
}

fn read(id: &str) -> HistoryRead {
    HistoryRead {
        evidence_ids: vec![id.into()],
    }
}

fn unavailable(id: &str, reason: VisualUnavailable) -> Vec<HistoryReadResult> {
    vec![HistoryReadResult::Unavailable {
        evidence_id: id.into(),
        reason,
    }]
}

fn current_observation(access: &VisualHistoryAccess) -> VisualCurrentObservation {
    let item = evidence("now", 1);
    VisualCurrentObservation {
        observation_id: "current-1".into(),
        fence: access.fence.clone(),
        provenance: item.provenance,
        valid_until_ms: 300,
        summary: item.summary,
        summary_source_assets: item.summary_source_assets,
        original_permissions: item.original_permissions,
        images: item.images,
    }
}

#[test]
fn exact_append_retry_is_immutable_and_does_not_move_watermarks() {
    let mut history = history();
    let first = evidence("one", 1);
    assert_eq!(history.append(first.clone()), Ok(true));
    history.append(evidence("two", 2)).unwrap();
    let version = history.version();
    let bytes = history.metadata_bytes();
    assert_eq!(history.append(first.clone()), Ok(false));
    let mut changed = first;
    changed.summary = "Changed historical claim".into();
    assert_eq!(history.append(changed), Err(VisualUnavailable::Duplicate));
    assert_eq!(history.version(), version);
    assert_eq!(history.metadata_bytes(), bytes);
    assert_eq!(history.record_count(), 2);
}

#[test]
fn equal_pixels_preserve_distinct_events_and_late_event_order() {
    let mut history = history();
    let mut newest = evidence("new", 1);
    newest.event_sequence = 10;
    newest.provenance.capture_started_ms = 110;
    newest.provenance.capture_finished_ms = 111;
    newest.provenance.available_at_ms = 112;
    newest.recorded_at_ms = 113;
    let mut late = evidence("old", 2);
    late.event_sequence = 2;
    late.images = newest.images.clone();
    history.append(newest).unwrap();
    history.append(late).unwrap();
    let found = history.query(&access(&history), &query()).unwrap();
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].evidence_id, "new");
    assert_eq!(found[1].evidence_id, "old");
    assert_eq!(found[1].available_sequence, 2);
}

#[test]
fn event_identity_cannot_be_aliased_even_after_deletion() {
    let mut history = history();
    let original = evidence("one", 1);
    history.append(original.clone()).unwrap();
    let mut alias = evidence("two", 2);
    alias.event_id = original.event_id;
    assert_eq!(
        history.append(alias.clone()),
        Err(VisualUnavailable::Duplicate)
    );
    history.delete("one").unwrap();
    assert_eq!(history.append(alias), Err(VisualUnavailable::Duplicate));
    assert_eq!(history.record_count(), 1);
    assert_eq!(history.version().available_sequence, 1);
}

#[test]
fn availability_sequence_cannot_repeat_or_go_back() {
    let mut history = history();
    history.append(evidence("one", 2)).unwrap();
    let before = (history.version(), history.metadata_bytes());
    for sequence in [1, 2] {
        assert_eq!(
            history.append(evidence("two", sequence)),
            Err(VisualUnavailable::Invalid)
        );
    }
    assert_eq!((history.version(), history.metadata_bytes()), before);
    assert_eq!(history.record_count(), 1);
}

#[test]
fn every_task_and_data_scope_boundary_is_filtered_before_matching() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let current = access(&history);
    let mut variants = Vec::new();
    let mut changed = scope();
    changed.root_task_id = RootTaskId::new("root-2").unwrap();
    variants.push(changed);
    let mut changed = scope();
    changed.task_revision = 2;
    variants.push(changed);
    let mut changed = scope();
    changed.root_epoch = 2;
    variants.push(changed);
    let mut changed = scope();
    changed.host_session_id = "session-2".into();
    variants.push(changed);
    let mut changed = scope();
    changed.app_id = "other.app".into();
    variants.push(changed);
    let mut changed = scope();
    changed.data_scope_id = "document-2".into();
    variants.push(changed);
    let mut changed = scope();
    changed.account = VisualAccount::Known {
        account_id: "account-2".into(),
        tenant_id: Some("tenant-1".into()),
    };
    variants.push(changed);
    let mut changed = scope();
    changed.account = VisualAccount::Known {
        account_id: "account-1".into(),
        tenant_id: Some("tenant-2".into()),
    };
    variants.push(changed);
    let mut changed = scope();
    changed.account = VisualAccount::Unknown {};
    variants.push(changed);
    let mut changed = scope();
    changed.account = VisualAccount::NotApplicable {};
    variants.push(changed);
    let mut changed = scope();
    changed.scope_epoch = 2;
    variants.push(changed);
    for foreign_scope in variants {
        let mut foreign = current.clone();
        foreign.fence.scope = foreign_scope;
        assert!(history.query(&foreign, &query()).unwrap().is_empty());
        assert_eq!(
            history.read(&foreign, &read("one")).unwrap(),
            unavailable("one", VisualUnavailable::ScopeMismatch)
        );
    }
}

#[test]
fn unknown_and_not_applicable_are_explicit_scopes_and_still_need_continuity() {
    for account in [VisualAccount::Unknown {}, VisualAccount::NotApplicable {}] {
        let mut history = history();
        let mut item = evidence("one", 1);
        item.scope.account = account.clone();
        history.append(item).unwrap();
        let mut current = access(&history);
        current.fence.scope.account = account;
        assert_eq!(history.query(&current, &query()).unwrap().len(), 1);
        current.fence.scope.continuity_proven = false;
        assert_eq!(
            history.query(&current, &query()),
            Err(VisualUnavailable::ContinuityUnknown)
        );
        current.fence.scope.continuity_proven = true;
        current.fence.scope.scope_epoch += 1;
        assert!(history.query(&current, &query()).unwrap().is_empty());
    }
    let mut history = history();
    let mut item = evidence("one", 1);
    item.scope.continuity_proven = false;
    history.append(item).unwrap();
    assert!(
        history
            .query(&access(&history), &query())
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        history.read(&access(&history), &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::ContinuityUnknown)
    );
}

#[test]
fn visual_only_cannot_read_structure_derived_summary_or_image() {
    let mut history = history();
    let mut structured = evidence("one", 1);
    structured.scope.source_policy = VisualSourcePolicy::VisualWithStructure;
    history.append(structured).unwrap();
    let mut current = access(&history);
    assert!(history.query(&current, &query()).unwrap().is_empty());
    assert_eq!(
        history.read(&current, &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::SourcePolicyMismatch)
    );
    current.fence.scope.source_policy = VisualSourcePolicy::VisualWithStructure;
    assert_eq!(history.query(&current, &query()).unwrap().len(), 1);
    history.append(evidence("two", 2)).unwrap();
    current.fence.cutoff_sequence = 2;
    assert_eq!(history.query(&current, &query()).unwrap().len(), 2);
}

#[test]
fn frozen_cutoff_does_not_gain_late_indexed_evidence() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let frozen = access(&history);
    history.append(evidence("two", 2)).unwrap();
    assert_eq!(history.query(&frozen, &query()).unwrap().len(), 1);
    assert_eq!(
        history.read(&frozen, &read("two")).unwrap(),
        unavailable("two", VisualUnavailable::AfterCutoff)
    );
    assert_eq!(history.query(&access(&history), &query()).unwrap().len(), 2);
}

#[test]
fn wrong_clock_unavailable_time_recording_and_expiry_fail_closed() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let current = access(&history);
    let item = evidence("one", 1);
    let mut wrong_clock = item.clone();
    wrong_clock.provenance.clock_id = "clock-2".into();
    assert_eq!(
        evidence_eligibility(&current, &history.version(), &wrong_clock),
        Err(VisualUnavailable::WrongClock)
    );
    let mut future_available = item.clone();
    future_available.provenance.available_at_ms = 151;
    future_available.recorded_at_ms = 151;
    assert_eq!(
        evidence_eligibility(&current, &history.version(), &future_available),
        Err(VisualUnavailable::NotYetAvailable)
    );
    let mut future_recorded = item.clone();
    future_recorded.recorded_at_ms = 151;
    assert_eq!(
        evidence_eligibility(&current, &history.version(), &future_recorded),
        Err(VisualUnavailable::NotYetAvailable)
    );
    let mut expired = current;
    expired.now_ms = 1_000;
    expired.deadline_ms = 1_001;
    assert_eq!(
        evidence_eligibility(&expired, &history.version(), &item),
        Err(VisualUnavailable::Expired)
    );
    expired.now_ms = 999;
    assert_eq!(
        evidence_eligibility(&expired, &history.version(), &item),
        Ok(())
    );
}

#[test]
fn live_deletion_revocation_policy_and_availability_watermarks_are_required() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let current = access(&history);
    for field in 0..4 {
        let mut stale = current.clone();
        match field {
            0 => stale.fence.deletion_sequence += 1,
            1 => stale.fence.revocation_sequence += 1,
            2 => stale.fence.policy_sequence += 1,
            _ => stale.fence.cutoff_sequence += 1,
        }
        assert_eq!(
            history.query(&stale, &query()),
            Err(VisualUnavailable::StaleFence)
        );
        assert_eq!(
            history.read(&stale, &read("one")),
            Err(VisualUnavailable::StaleFence)
        );
    }
}

#[test]
fn invalid_deadline_integers_and_disabled_history_reject_reads() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let mut invalid = access(&history);
    invalid.deadline_ms = invalid.now_ms;
    assert_eq!(
        history.query(&invalid, &query()),
        Err(VisualUnavailable::Expired)
    );
    invalid = access(&history);
    invalid.now_ms = MAX_VISUAL_SAFE_INTEGER + 1;
    assert_eq!(
        history.query(&invalid, &query()),
        Err(VisualUnavailable::Invalid)
    );
    invalid = access(&history);
    invalid.permissions.history_enabled = false;
    assert_eq!(
        history.query(&invalid, &query()),
        Err(VisualUnavailable::Disabled)
    );
    invalid = access(&history);
    invalid.fence.scope.task_revision = 0;
    assert_eq!(
        history.query(&invalid, &query()),
        Err(VisualUnavailable::Invalid)
    );
    let mut version = history.version();
    version.deletion_sequence = MAX_VISUAL_SAFE_INTEGER + 1;
    assert_eq!(
        validate_access(&access(&history), &version),
        Err(VisualUnavailable::Invalid)
    );
}

#[test]
fn cloud_reads_only_roi_unless_both_original_and_current_allow_window() {
    let mut history = history();
    let item = evidence("one", 1);
    history.append(item.clone()).unwrap();
    let mut cloud = access(&history);
    cloud.audience = VisualAudience::Cloud;
    let result = history.read(&cloud, &read("one")).unwrap();
    let HistoryReadResult::Available { snapshot } = &result[0] else {
        panic!("authorized ROI must be available");
    };
    let found = &snapshot.evidence;
    assert_eq!(found.images, vec![item.images[1].clone()]);
    assert_eq!(found.provenance, item.provenance);
    cloud.permissions.send_window = true;
    assert!(!image_permitted(&cloud, &item, &item.images[0]));
    let mut original_allowed = item.clone();
    original_allowed.original_permissions.send_window = true;
    assert!(image_permitted(
        &cloud,
        &original_allowed,
        &original_allowed.images[0]
    ));
    cloud.permissions.retain_window = false;
    assert!(!image_permitted(
        &cloud,
        &original_allowed,
        &original_allowed.images[0]
    ));
}

#[test]
fn no_outbound_image_permission_cannot_leak_summaries_via_query() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let mut cloud = access(&history);
    cloud.audience = VisualAudience::Cloud;
    cloud.permissions.send_roi = false;
    assert!(history.query(&cloud, &query()).unwrap().is_empty());
    assert_eq!(
        history.read(&cloud, &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::PolicyDenied)
    );

    let mut original_denied = evidence("two", 2);
    original_denied.original_permissions.send_roi = false;
    history.append(original_denied).unwrap();
    cloud = access(&history);
    cloud.audience = VisualAudience::Cloud;
    cloud.permissions.send_window = true;
    let found = history.query(&cloud, &query()).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].evidence_id, "one");
    assert_eq!(
        history.read(&cloud, &read("two")).unwrap(),
        unavailable("two", VisualUnavailable::PolicyDenied)
    );
}

#[test]
fn a_readable_roi_does_not_authorize_a_window_derived_summary() {
    let mut history = history();
    let mut item = evidence("one", 1);
    item.summary_source_assets = vec!["roi-1".into(), "window-1".into()];
    history.append(item.clone()).unwrap();
    let mut cloud = access(&history);
    cloud.audience = VisualAudience::Cloud;
    assert!(image_permitted(&cloud, &item, &item.images[1]));
    assert!(!summary_permitted(&cloud, &item));
    assert!(history.query(&cloud, &query()).unwrap().is_empty());
    assert_eq!(
        history.read(&cloud, &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::PolicyDenied)
    );
    assert_eq!(history.query(&access(&history), &query()).unwrap().len(), 1);
    cloud.permissions.send_window = true;
    assert!(!summary_permitted(&cloud, &item));
    item.original_permissions.send_window = true;
    assert!(summary_permitted(&cloud, &item));
}

#[test]
fn every_summary_source_survives_read_image_projection() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let mut cloud = access(&history);
    cloud.audience = VisualAudience::Cloud;
    let result = history.read(&cloud, &read("one")).unwrap();
    let HistoryReadResult::Available { snapshot } = &result[0] else {
        panic!("ROI-derived summary must remain readable");
    };
    assert_eq!(snapshot.evidence.images.len(), 1);
    assert_eq!(
        snapshot.evidence.summary_source_assets,
        vec!["roi-1".to_string()]
    );
    assert!(snapshot.validate().is_ok());
    assert!(summary_permitted(&cloud, &snapshot.evidence));
}

#[test]
fn fresh_current_image_does_not_require_history_retention_or_continuity() {
    let history = history();
    let mut access = access(&history);
    access.permissions = VisualPermissions::default();
    access.fence.scope.continuity_proven = false;
    let mut current = current_observation(&access);
    current.original_permissions = VisualPermissions::default();
    // Current capture has no dependency on the catalog's availability cutoff.
    current.fence.cutoff_sequence = 999;
    current.fence.scope.continuity_proven = true;
    assert_eq!(
        current_eligibility(&access, &history.version(), &current),
        Ok(())
    );
    assert!(current_image_permitted(
        &access,
        &current,
        &current.images[0]
    ));
    assert!(current_summary_permitted(&access, &current));
    assert_eq!(
        validate_access(&access, &history.version()),
        Err(VisualUnavailable::Disabled)
    );
    access.fence.cutoff_sequence = 1;
    assert_eq!(
        current_eligibility(&access, &history.version(), &current),
        Err(VisualUnavailable::StaleFence)
    );
}

#[test]
fn current_cloud_pixels_and_summary_require_both_outbound_permissions() {
    let history = history();
    let mut access = access(&history);
    access.audience = VisualAudience::Cloud;
    access.permissions.history_enabled = false;
    access.permissions.retain_window = false;
    access.permissions.retain_roi = false;
    let mut current = current_observation(&access);
    current.original_permissions.history_enabled = false;
    current.original_permissions.retain_window = false;
    current.original_permissions.retain_roi = false;
    assert!(current_image_permitted(
        &access,
        &current,
        &current.images[1]
    ));
    assert!(current_summary_permitted(&access, &current));
    current.summary_source_assets = vec!["window-1".into(), "roi-1".into()];
    assert!(!current_summary_permitted(&access, &current));
    access.permissions.send_window = true;
    assert!(!current_image_permitted(
        &access,
        &current,
        &current.images[0]
    ));
    current.original_permissions.send_window = true;
    assert!(current_summary_permitted(&access, &current));
    access.permissions.send_roi = false;
    assert!(!current_image_permitted(
        &access,
        &current,
        &current.images[1]
    ));
    assert!(!current_summary_permitted(&access, &current));
}

#[test]
fn current_observation_requires_fresh_time_scope_clock_and_invalidation_fences() {
    let mut history = history();
    let access = access(&history);
    let current = current_observation(&access);
    let mut expired = access.clone();
    expired.now_ms = current.valid_until_ms;
    assert_eq!(
        current_eligibility(&expired, &history.version(), &current),
        Err(VisualUnavailable::Expired)
    );
    let mut early = access.clone();
    early.now_ms = current.provenance.available_at_ms - 1;
    assert_eq!(
        current_eligibility(&early, &history.version(), &current),
        Err(VisualUnavailable::NotYetAvailable)
    );
    let mut wrong_clock = current.clone();
    wrong_clock.provenance.clock_id = "clock-2".into();
    assert_eq!(
        current_eligibility(&access, &history.version(), &wrong_clock),
        Err(VisualUnavailable::WrongClock)
    );
    let mut other_scope = current.clone();
    other_scope.fence.scope.data_scope_id = "document-2".into();
    assert_eq!(
        current_eligibility(&access, &history.version(), &other_scope),
        Err(VisualUnavailable::ScopeMismatch)
    );
    let mut other_source = current.clone();
    other_source.fence.scope.source_policy = VisualSourcePolicy::VisualWithStructure;
    assert_eq!(
        current_eligibility(&access, &history.version(), &other_source),
        Err(VisualUnavailable::SourcePolicyMismatch)
    );
    history.delete("past-evidence").unwrap();
    let mut renewed_access = access;
    renewed_access.fence.deletion_sequence = history.version().deletion_sequence;
    assert_eq!(
        current_eligibility(&renewed_access, &history.version(), &current),
        Err(VisualUnavailable::StaleFence)
    );
}

#[test]
fn image_checks_reject_substitution_and_missing_current_retention() {
    let mut history = history();
    let item = evidence("one", 1);
    history.append(item.clone()).unwrap();
    let mut current = access(&history);
    assert!(image_permitted(&current, &item, &item.images[0]));
    let mut substituted = item.images[0].clone();
    substituted.sha256 = "b".repeat(64);
    assert!(!image_permitted(&current, &item, &substituted));
    current.permissions.retain_window = false;
    current.permissions.retain_roi = false;
    assert!(history.query(&current, &query()).unwrap().is_empty());
    assert_eq!(
        history.read(&current, &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::PolicyDenied)
    );
}

#[test]
fn delete_removes_content_fences_old_pack_and_prevents_resurrection() {
    let mut history = history();
    let original = evidence("one", 1);
    history.append(original.clone()).unwrap();
    let old_access = access(&history);
    let bytes_before = history.metadata_bytes();
    assert_eq!(history.delete("one"), Ok(true));
    assert_eq!(history.delete("one"), Ok(false));
    assert_eq!(history.version().deletion_sequence, 1);
    assert_eq!(
        history.query(&old_access, &query()),
        Err(VisualUnavailable::StaleFence)
    );
    assert!(
        history
            .query(&access(&history), &query())
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        history.read(&access(&history), &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::Deleted)
    );
    assert_eq!(history.append(original), Err(VisualUnavailable::Deleted));
    assert!(history.metadata_bytes() < bytes_before);
    assert!(matches!(
        history.records["one"].record,
        Record::Tombstone(VisualEvidenceState::Deleted)
    ));
}

#[test]
fn revoke_is_idempotent_and_delete_cannot_be_downgraded() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let old_access = access(&history);
    assert_eq!(history.revoke("one"), Ok(true));
    assert_eq!(history.revoke("one"), Ok(false));
    assert_eq!(
        history.query(&old_access, &query()),
        Err(VisualUnavailable::StaleFence)
    );
    assert_eq!(
        history.read(&access(&history), &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::Revoked)
    );
    assert_eq!(
        history.append(evidence("one", 1)),
        Err(VisualUnavailable::Revoked)
    );
    assert_eq!(history.delete("one"), Ok(true));
    assert_eq!(history.revoke("one"), Ok(false));
    assert_eq!(history.version().revocation_sequence, 1);
    assert_eq!(history.version().deletion_sequence, 1);
}

#[test]
fn unknown_id_tombstones_are_bounded_and_fence_late_arrivals() {
    let mut history = VisualHistory::new(2, 10_000, 1).unwrap();
    history.delete("one").unwrap();
    history.revoke("two").unwrap();
    let before = (history.version(), history.metadata_bytes());
    assert_eq!(
        history.delete("three"),
        Err(VisualUnavailable::LimitExceeded)
    );
    assert_eq!(
        history.append(evidence("one", 1)),
        Err(VisualUnavailable::Deleted)
    );
    assert_eq!(
        history.append(evidence("two", 1)),
        Err(VisualUnavailable::Revoked)
    );
    assert_eq!((history.version(), history.metadata_bytes()), before);
    assert_eq!(history.record_count(), 2);
}

#[test]
fn metadata_limit_includes_tombstones_and_failed_append_is_atomic() {
    let first = evidence("one", 1);
    let second = evidence("two", 2);
    let first_bytes = entry_bytes(
        &first.evidence_id,
        Some(&first.event_id),
        serde_json::to_vec(&first).unwrap().len(),
    )
    .unwrap();
    let second_bytes = entry_bytes(
        &second.evidence_id,
        Some(&second.event_id),
        serde_json::to_vec(&second).unwrap().len(),
    )
    .unwrap();
    let mut history = VisualHistory::new(3, first_bytes + second_bytes - 1, 1).unwrap();
    history.append(first).unwrap();
    let before = (history.version(), history.metadata_bytes());
    assert_eq!(
        history.append(second.clone()),
        Err(VisualUnavailable::LimitExceeded)
    );
    assert_eq!((history.version(), history.metadata_bytes()), before);
    history.delete("one").unwrap();
    let tombstone_bytes = history.metadata_bytes();
    assert!(tombstone_bytes > 0);
    history.append(second).unwrap();
    assert_eq!(history.metadata_bytes(), tombstone_bytes + second_bytes);
}

#[test]
fn caller_string_spare_capacity_is_not_retained_in_resident_metadata() {
    let mut history = history();
    let mut item = evidence("one", 1);
    let oversized = |value: &str| {
        let mut text = String::with_capacity(1 << 20);
        text.push_str(value);
        text
    };
    item.evidence_id = oversized("one");
    item.event_id = oversized("event-one");
    item.summary = oversized("Settings panel before saving");
    history.append(item).unwrap();
    let key = history.records.keys().next().unwrap();
    assert_eq!(key.capacity(), key.len());
    let entry = &history.records["one"];
    assert_eq!(entry.event_id.as_deref(), Some("event-one"));
    let Record::Active(bytes) = &entry.record else {
        panic!("the appended record is active");
    };
    assert!(bytes.len() < 10_000);
    assert_eq!(
        history.metadata_bytes(),
        entry_bytes("one", Some("event-one"), bytes.len()).unwrap()
    );
    history.delete("one").unwrap();
    let key = history.records.keys().next().unwrap();
    assert_eq!(key.capacity(), key.len());
    assert_eq!(
        history.metadata_bytes(),
        entry_bytes("one", Some("event-one"), 1).unwrap()
    );
}

#[test]
fn exhausted_invalidation_sequences_never_partially_mutate_records() {
    for delete in [true, false] {
        let mut history = history();
        history.append(evidence("one", 1)).unwrap();
        if delete {
            history.version.deletion_sequence = MAX_VISUAL_SAFE_INTEGER;
        } else {
            history.version.revocation_sequence = MAX_VISUAL_SAFE_INTEGER;
        }
        let before = (history.version(), history.metadata_bytes());
        let result = if delete {
            history.delete("one")
        } else {
            history.revoke("one")
        };
        assert_eq!(result, Err(VisualUnavailable::LimitExceeded));
        assert_eq!((history.version(), history.metadata_bytes()), before);
        assert!(matches!(history.records["one"].record, Record::Active(_)));
    }
}

#[test]
fn policy_updates_are_monotonic_and_invalidate_existing_access() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let old = access(&history);
    assert_eq!(history.update_policy(2), Ok(true));
    assert_eq!(history.update_policy(2), Ok(false));
    assert_eq!(history.update_policy(1), Err(VisualUnavailable::StaleFence));
    assert_eq!(history.update_policy(0), Err(VisualUnavailable::Invalid));
    assert_eq!(
        history.query(&old, &query()),
        Err(VisualUnavailable::StaleFence)
    );
    assert_eq!(history.query(&access(&history), &query()).unwrap().len(), 1);
}

#[test]
fn cached_snapshot_cannot_be_reauthorized_by_only_refreshing_outer_access() {
    for invalidation in 0..3 {
        let mut history = history();
        history.append(evidence("one", 1)).unwrap();
        let old_access = access(&history);
        let result = history.read(&old_access, &read("one")).unwrap();
        let HistoryReadResult::Available { snapshot } = &result[0] else {
            panic!("original snapshot must be available");
        };
        assert_eq!(
            snapshot_eligibility(&old_access, &history.version(), snapshot),
            Ok(())
        );
        match invalidation {
            0 => history.delete("one").unwrap(),
            1 => history.revoke("one").unwrap(),
            _ => history.update_policy(2).unwrap(),
        };
        let fresh_access = access(&history);
        assert_eq!(
            snapshot_eligibility(&fresh_access, &history.version(), snapshot),
            Err(VisualUnavailable::StaleFence)
        );
    }
}

#[test]
fn read_snapshot_preserves_its_original_cutoff_and_consumer_scope() {
    let mut history = history();
    history.append(evidence("one", 1)).unwrap();
    let first_access = access(&history);
    let result = history.read(&first_access, &read("one")).unwrap();
    let HistoryReadResult::Available { snapshot } = &result[0] else {
        panic!("original snapshot must be available");
    };
    history.append(evidence("two", 2)).unwrap();
    let fresh_access = access(&history);
    assert_eq!(
        snapshot_eligibility(&fresh_access, &history.version(), snapshot),
        Ok(())
    );
    let mut impossible = snapshot.clone();
    *impossible.evidence = evidence("two", 2);
    assert_eq!(
        snapshot_eligibility(&fresh_access, &history.version(), &impossible),
        Err(VisualUnavailable::AfterCutoff)
    );
    let mut wrong_consumer = snapshot.clone();
    wrong_consumer.fence.scope.scope_epoch += 1;
    assert_eq!(
        snapshot_eligibility(&fresh_access, &history.version(), &wrong_consumer),
        Err(VisualUnavailable::ScopeMismatch)
    );
}

#[test]
fn keywords_event_filter_empty_result_and_limit_are_deterministic() {
    let mut history = history();
    for sequence in 1..=10 {
        let mut item = evidence(&format!("item-{sequence}"), sequence);
        item.kind = VisualEventKind::Recovery;
        history.append(item).unwrap();
    }
    let mut request = query();
    request.text = "SETTINGs saving".into();
    let found = history.query(&access(&history), &request).unwrap();
    assert_eq!(found.len(), 8);
    assert_eq!(found[0].event_sequence, 10);
    assert_eq!(found[7].event_sequence, 3);
    request.event_kind = Some(VisualEventKind::Milestone);
    assert!(
        history
            .query(&access(&history), &request)
            .unwrap()
            .is_empty()
    );
    request.event_kind = None;
    request.text = "nonexistent".into();
    assert!(
        history
            .query(&access(&history), &request)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn malformed_limits_requests_and_evidence_leave_history_unchanged() {
    assert!(VisualHistory::new(0, 100, 1).is_err());
    assert!(VisualHistory::new(1, 0, 1).is_err());
    assert!(VisualHistory::new(1, 100, 0).is_err());
    let mut history = history();
    let mut invalid = evidence("one", 1);
    invalid.expires_at_ms = invalid.recorded_at_ms;
    assert_eq!(history.append(invalid), Err(VisualUnavailable::Invalid));
    let mut invalid = evidence("one", 1);
    invalid.state = VisualEvidenceState::Deleted;
    assert_eq!(history.append(invalid), Err(VisualUnavailable::Invalid));
    assert_eq!(history.record_count(), 0);
    assert_eq!(history.version().available_sequence, 0);
    assert!(
        history
            .query(&access(&history), &query())
            .unwrap()
            .is_empty()
    );
    for limit in [0, 9] {
        let mut invalid = query();
        invalid.limit = limit;
        assert_eq!(
            history.query(&access(&history), &invalid),
            Err(VisualUnavailable::Invalid)
        );
    }
    let mut invalid = read("one");
    invalid.evidence_ids.push("one".into());
    assert_eq!(
        history.read(&access(&history), &invalid),
        Err(VisualUnavailable::Invalid)
    );
    assert_eq!(
        history.read(&access(&history), &read("one")).unwrap(),
        unavailable("one", VisualUnavailable::NotFound)
    );
    assert_eq!(history.delete("../one"), Err(VisualUnavailable::Invalid));
}
