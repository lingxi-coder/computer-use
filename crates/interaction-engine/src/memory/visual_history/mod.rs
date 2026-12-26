//! Bounded, task-local visual metadata. This module has no media or database
//! I/O and never obtains a clock: the Host supplies live fences and time.
//!
//! Metadata bytes are the serialized record, its index key and a fixed entry
//! allowance. Tombstones consume both a record slot and metadata bytes. This
//! is an in-memory metadata limit, not the product's media storage quota.

mod eligibility;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use interaction_contracts::desktop::visual_memory::{
    HistoryCandidate, HistoryQuery, HistoryRead, HistoryReadResult, VisualEvidence,
    VisualEvidenceSnapshot, VisualEvidenceState, VisualHistoryAccess, VisualHistoryVersion,
    VisualUnavailable, validate_visual_id, validate_visual_integer,
};

pub use eligibility::{
    current_eligibility, current_image_permitted, current_summary_permitted, evidence_eligibility,
    image_permitted, snapshot_eligibility, summary_permitted, validate_access,
};

const ENTRY_ALLOWANCE_BYTES: usize = 128;

#[derive(Debug)]
enum Record {
    // Exact-sized serialized bytes avoid retaining caller-owned spare capacity.
    Active(Box<[u8]>),
    // No old summary, scope, image reference or pixels survive invalidation.
    Tombstone(VisualEvidenceState),
}

#[derive(Debug)]
struct Entry {
    // Keep the opaque event identity after invalidation, preventing the same
    // event being resurrected under a different evidence ID.
    event_id: Option<Box<str>>,
    record: Record,
    metadata_bytes: usize,
}

#[derive(Debug)]
pub struct VisualHistory {
    records: BTreeMap<String, Entry>,
    max_records: usize,
    max_metadata_bytes: usize,
    metadata_bytes: usize,
    version: VisualHistoryVersion,
}

impl VisualHistory {
    pub fn new(
        max_records: usize,
        max_metadata_bytes: usize,
        policy_sequence: u64,
    ) -> Result<Self, VisualUnavailable> {
        for limit in [max_records, max_metadata_bytes] {
            let value = u64::try_from(limit).map_err(|_| VisualUnavailable::Invalid)?;
            validate_visual_integer(value, true).map_err(|_| VisualUnavailable::Invalid)?;
        }
        validate_visual_integer(policy_sequence, true).map_err(|_| VisualUnavailable::Invalid)?;
        Ok(Self {
            records: BTreeMap::new(),
            max_records,
            max_metadata_bytes,
            metadata_bytes: 0,
            version: VisualHistoryVersion {
                available_sequence: 0,
                deletion_sequence: 0,
                revocation_sequence: 0,
                policy_sequence,
            },
        })
    }

    pub fn version(&self) -> VisualHistoryVersion {
        self.version
    }

    /// All record slots, including tombstones. They are never silently evicted.
    pub fn record_count(&self) -> usize {
        self.records.len()
    }

    pub fn metadata_bytes(&self) -> usize {
        self.metadata_bytes
    }

    /// `true` means inserted; an exact retry is `false`. Availability advances
    /// strictly for a new record, while event/capture order may arrive late.
    /// The Host's media catalog must already guarantee that each asset ID is
    /// bound to immutable bytes, hash and geometry. This metadata index neither
    /// reads pixels nor keeps a second, unbounded asset identity registry.
    pub fn append(&mut self, evidence: VisualEvidence) -> Result<bool, VisualUnavailable> {
        evidence
            .validate()
            .map_err(|_| VisualUnavailable::Invalid)?;
        if evidence.state != VisualEvidenceState::Active {
            return Err(VisualUnavailable::Invalid);
        }
        let bytes = serde_json::to_vec(&evidence).map_err(|_| VisualUnavailable::Invalid)?;
        if let Some(existing) = self.records.get(&evidence.evidence_id) {
            return match &existing.record {
                Record::Active(original) if original.as_ref() == bytes.as_slice() => Ok(false),
                Record::Active(_) => Err(VisualUnavailable::Duplicate),
                Record::Tombstone(state) => Err(inactive_reason(*state)),
            };
        }
        if self
            .records
            .values()
            .any(|entry| entry.event_id.as_deref() == Some(evidence.event_id.as_str()))
        {
            return Err(VisualUnavailable::Duplicate);
        }
        if evidence.available_sequence <= self.version.available_sequence {
            return Err(VisualUnavailable::Invalid);
        }
        let metadata_bytes =
            entry_bytes(&evidence.evidence_id, Some(&evidence.event_id), bytes.len())?;
        let total = self.replacement_bytes(&evidence.evidence_id, metadata_bytes)?;
        self.records.insert(
            evidence.evidence_id.into_boxed_str().into_string(),
            Entry {
                event_id: Some(evidence.event_id.into_boxed_str()),
                record: Record::Active(bytes.into_boxed_slice()),
                metadata_bytes,
            },
        );
        self.metadata_bytes = total;
        self.version.available_sequence = evidence.available_sequence;
        Ok(true)
    }

    pub fn query(
        &self,
        access: &VisualHistoryAccess,
        query: &HistoryQuery,
    ) -> Result<Vec<HistoryCandidate>, VisualUnavailable> {
        validate_access(access, &self.version)?;
        query.validate().map_err(|_| VisualUnavailable::Invalid)?;
        let normalized = query.text.to_lowercase();
        let words: Vec<&str> = normalized.split_whitespace().collect();
        let mut matches = Vec::new();
        for entry in self.records.values() {
            let Record::Active(bytes) = &entry.record else {
                continue;
            };
            let evidence: VisualEvidence =
                serde_json::from_slice(bytes).map_err(|_| VisualUnavailable::Invalid)?;
            // No keyword matching or ranking sees another scope's contents.
            if evidence_eligibility(access, &self.version, &evidence).is_err()
                || !summary_permitted(access, &evidence)
                || !evidence
                    .images
                    .iter()
                    .any(|image| image_permitted(access, &evidence, image))
                || query.event_kind.is_some_and(|kind| evidence.kind != kind)
            {
                continue;
            }
            let summary = evidence.summary.to_lowercase();
            if !words.iter().all(|word| summary.contains(*word)) {
                continue;
            }
            matches.push(HistoryCandidate {
                evidence_id: evidence.evidence_id,
                event_id: evidence.event_id,
                event_sequence: evidence.event_sequence,
                available_sequence: evidence.available_sequence,
                kind: evidence.kind,
                summary: evidence.summary,
                captured_at_ms: evidence.provenance.capture_started_ms,
            });
        }
        matches.sort_by(|left, right| {
            right
                .captured_at_ms
                .cmp(&left.captured_at_ms)
                .then_with(|| right.event_sequence.cmp(&left.event_sequence))
                .then_with(|| right.available_sequence.cmp(&left.available_sequence))
                .then_with(|| left.evidence_id.cmp(&right.evidence_id))
        });
        matches.truncate(usize::from(query.limit));
        Ok(matches)
    }

    pub fn read(
        &self,
        access: &VisualHistoryAccess,
        request: &HistoryRead,
    ) -> Result<Vec<HistoryReadResult>, VisualUnavailable> {
        validate_access(access, &self.version)?;
        request.validate().map_err(|_| VisualUnavailable::Invalid)?;
        Ok(request
            .evidence_ids
            .iter()
            .map(|id| match self.read_one(access, id) {
                Ok(evidence) => HistoryReadResult::Available {
                    snapshot: Box::new(VisualEvidenceSnapshot {
                        fence: access.fence.clone(),
                        evidence: Box::new(evidence),
                    }),
                },
                Err(reason) => HistoryReadResult::Unavailable {
                    evidence_id: id.clone(),
                    reason,
                },
            })
            .collect())
    }

    fn read_one(
        &self,
        access: &VisualHistoryAccess,
        id: &str,
    ) -> Result<VisualEvidence, VisualUnavailable> {
        let entry = self.records.get(id).ok_or(VisualUnavailable::NotFound)?;
        let bytes = match &entry.record {
            Record::Active(bytes) => bytes,
            Record::Tombstone(state) => return Err(inactive_reason(*state)),
        };
        let mut evidence: VisualEvidence =
            serde_json::from_slice(bytes).map_err(|_| VisualUnavailable::Invalid)?;
        evidence_eligibility(access, &self.version, &evidence)?;
        if !summary_permitted(access, &evidence) {
            return Err(VisualUnavailable::PolicyDenied);
        }
        let permitted = evidence
            .images
            .iter()
            .filter(|image| image_permitted(access, &evidence, image))
            .cloned()
            .collect::<Vec<_>>();
        if permitted.is_empty() {
            return Err(VisualUnavailable::PolicyDenied);
        }
        evidence.images = permitted;
        Ok(evidence)
    }

    /// Tombstones also cover not-yet-seen IDs, fencing late append attempts.
    pub fn delete(&mut self, evidence_id: &str) -> Result<bool, VisualUnavailable> {
        self.invalidate(evidence_id, VisualEvidenceState::Deleted)
    }

    pub fn revoke(&mut self, evidence_id: &str) -> Result<bool, VisualUnavailable> {
        self.invalidate(evidence_id, VisualEvidenceState::Revoked)
    }

    fn invalidate(
        &mut self,
        evidence_id: &str,
        state: VisualEvidenceState,
    ) -> Result<bool, VisualUnavailable> {
        validate_visual_id(evidence_id).map_err(|_| VisualUnavailable::Invalid)?;
        if let Some(Entry {
            record: Record::Tombstone(previous),
            ..
        }) = self.records.get(evidence_id)
            && (*previous == state || *previous == VisualEvidenceState::Deleted)
        {
            return Ok(false);
        }
        let counter = match state {
            VisualEvidenceState::Deleted => self.version.deletion_sequence,
            VisualEvidenceState::Revoked => self.version.revocation_sequence,
            VisualEvidenceState::Active => return Err(VisualUnavailable::Invalid),
        };
        let next = counter
            .checked_add(1)
            .filter(|value| validate_visual_integer(*value, false).is_ok())
            .ok_or(VisualUnavailable::LimitExceeded)?;
        let event_id = self
            .records
            .get(evidence_id)
            .and_then(|entry| entry.event_id.clone());
        let metadata_bytes = entry_bytes(evidence_id, event_id.as_deref(), 1)?;
        let total = self.replacement_bytes(evidence_id, metadata_bytes)?;
        self.records.insert(
            evidence_id.to_owned().into_boxed_str().into_string(),
            Entry {
                event_id,
                record: Record::Tombstone(state),
                metadata_bytes,
            },
        );
        self.metadata_bytes = total;
        match state {
            VisualEvidenceState::Deleted => self.version.deletion_sequence = next,
            VisualEvidenceState::Revoked => self.version.revocation_sequence = next,
            VisualEvidenceState::Active => unreachable!(),
        }
        Ok(true)
    }

    /// No backward reset is allowed. Even an equal policy's fields are owned
    /// by the Host; changing those fields requires a new policy sequence.
    pub fn update_policy(&mut self, policy_sequence: u64) -> Result<bool, VisualUnavailable> {
        validate_visual_integer(policy_sequence, true).map_err(|_| VisualUnavailable::Invalid)?;
        if policy_sequence < self.version.policy_sequence {
            return Err(VisualUnavailable::StaleFence);
        }
        if policy_sequence == self.version.policy_sequence {
            return Ok(false);
        }
        self.version.policy_sequence = policy_sequence;
        Ok(true)
    }

    fn replacement_bytes(
        &self,
        id: &str,
        metadata_bytes: usize,
    ) -> Result<usize, VisualUnavailable> {
        let prior = self.records.get(id);
        if prior.is_none() && self.records.len() >= self.max_records {
            return Err(VisualUnavailable::LimitExceeded);
        }
        self.metadata_bytes
            .checked_sub(prior.map_or(0, |entry| entry.metadata_bytes))
            .and_then(|bytes| bytes.checked_add(metadata_bytes))
            .filter(|total| *total <= self.max_metadata_bytes)
            .ok_or(VisualUnavailable::LimitExceeded)
    }
}

fn entry_bytes(
    id: &str,
    event_id: Option<&str>,
    payload_bytes: usize,
) -> Result<usize, VisualUnavailable> {
    id.len()
        .checked_add(event_id.map_or(0, str::len))
        .and_then(|bytes| bytes.checked_add(payload_bytes))
        .and_then(|bytes| bytes.checked_add(ENTRY_ALLOWANCE_BYTES))
        .ok_or(VisualUnavailable::LimitExceeded)
}

fn inactive_reason(state: VisualEvidenceState) -> VisualUnavailable {
    match state {
        VisualEvidenceState::Deleted => VisualUnavailable::Deleted,
        VisualEvidenceState::Revoked => VisualUnavailable::Revoked,
        VisualEvidenceState::Active => VisualUnavailable::Invalid,
    }
}
