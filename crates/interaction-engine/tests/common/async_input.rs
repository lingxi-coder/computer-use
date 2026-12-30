//! Native asynchronous input receipts shared by keyboard and menu workflows.
use execution_core::backend::{
    HitTestOutcome, HitTestRequest, SubmitCompletion, SubmitContext, SubmitOutcome,
};
use interaction_contracts::desktop::{binding::instance_fingerprint, source::StructureSnapshot};
use std::collections::VecDeque;

#[derive(Default)]
pub struct Completions {
    sequence: u64,
    replies: VecDeque<SubmitCompletion>,
}

impl Completions {
    pub fn enqueue(
        &mut self,
        context: &SubmitContext<'_>,
        at_ms: u64,
        input_end_ms: Option<u64>,
        unknown: bool,
    ) -> SubmitOutcome {
        self.sequence += 1;
        self.replies.push_back(SubmitCompletion {
            sequence: self.sequence,
            session_epoch: context.intent.session_epoch,
            intent_id: context.intent.intent_id.clone(),
            outcome: if unknown {
                SubmitOutcome::Unknown
            } else {
                SubmitOutcome::Applied
            },
            submitted_at_ms: Some(at_ms),
            input_end_ms,
            failure_code: None,
        });
        SubmitOutcome::Pending {
            sequence: self.sequence,
            reply_deadline_ms: context.authority.valid_until_ms + 500,
        }
    }

    pub fn poll(&mut self) -> Option<SubmitCompletion> {
        self.replies.pop_front()
    }
}

pub fn hit_test(snapshot: &StructureSnapshot, request: &HitTestRequest<'_>) -> HitTestOutcome {
    let proof = request.context.intent.binding_proof.as_ref().unwrap();
    snapshot
        .objects
        .iter()
        .find(|o| o.instance_ref == proof.instance)
        .map_or(HitTestOutcome::Unresolved, |o| {
            HitTestOutcome::Element(instance_fingerprint(snapshot, o).digest())
        })
}
