// Shared ledger projection and structural auditing for the driver and evaluator.
// Dedicated multi-intent effects still require their separate first-save audit.
import assert from 'node:assert/strict';

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function nullableSafeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function matchingTeacherCall(host, decision) {
    return (Array.isArray(host.call_rows) ? host.call_rows : []).find((call) => call.scope === 's1_decision' && call.root_id === host.scope?.root_id
        && call.decision_id === decision.decision_id && call.generation === decision.generation
        && call.decision_reference_status === 'matched' && call.decision_source === decision.source
        && call.outcome === 'proposal' && call.finished_ms !== null) ?? null;
}
function s2ReferenceForDecision(host, decision) {
    const crossReference = (host.cross_references?.decisions ?? [])
        .find((item) => item.decision_id === decision.decision_id);
    const request = crossReference?.s2_request;
    if (!crossReference || !request || crossReference.plan_installation_reference_status !== 'matched'
        || crossReference.s2_request_reference_status !== 'matched'
        || host.cross_references?.s2_plan_request?.time_based_matching_used !== false
        || !Number.isSafeInteger(decision.plan_revision))
        return null;
    const plan = (host.plan_installations ?? []).find((item) => item.plan_revision === decision.plan_revision);
    const planReference = (host.cross_references?.plan_installations ?? [])
        .find((item) => item.plan_revision === decision.plan_revision);
    if (!plan || plan.root_id !== host.scope?.root_id || plan.state !== 'installed'
        || plan.attribution_status !== 'model_request'
        || plan.request_id !== request.request_id || plan.generation !== request.generation
        || plan.reason !== request.reason || !planReference
        || planReference.state !== 'installed' || planReference.attribution_status !== 'model_request'
        || planReference.request_reference_status !== 'matched')
        return null;
    const call = (host.call_rows ?? []).find((item) => item.scope === 's2_request'
        && item.root_id === host.scope?.root_id && item.request_id === request.request_id
        && item.generation === request.generation && item.reason === request.reason
        && item.outcome === 'proposal' && item.finished_ms !== null
        && item.plan_installation_reference_status === 'matched'
        && Array.isArray(item.plan_installation_revisions) && item.plan_installation_revisions.includes(decision.plan_revision));
    if (!call)
        return null;
    return { root_id: host.scope.root_id, request_id: request.request_id, generation: request.generation };
}
function typedDecisionSource(host, decision) {
    if (decision.source === 'plan' || decision.source === 's2') {
        const s2RequestRef = s2ReferenceForDecision(host, decision);
        return s2RequestRef ? { source: 's2', s2RequestRef } : { source: 'unknown', s2RequestRef: null };
    }
    if (decision.source === 'teacher' || decision.source === 's1') {
        return matchingTeacherCall(host, decision)
            ? { source: decision.source, s2RequestRef: null }
            : { source: 'unknown', s2RequestRef: null };
    }
    if (decision.source === 'rule' || decision.source === 'human' || decision.source === 'none' || decision.source === 'reference') {
        return { source: decision.source, s2RequestRef: null };
    }
    return { source: 'unknown', s2RequestRef: null };
}
function effectReferenceStatus(host, effect) {
    const row = (host.cross_references?.effect_results ?? []).find((item) => item.result_id === effect.result_id && item.revision === effect.revision);
    return row?.attempt_reference_status ?? effect.attempt_reference_status ?? null;
}
export function typedLedgerFromEvidence(host) {
    const decisions = Array.isArray(host.decisions) ? host.decisions : [];
    const attempts = Array.isArray(host.attempts) ? host.attempts : [];
    const decisionRows = decisions.map((item) => {
        const source = typedDecisionSource(host, item);
        return {
            decision_id: item.decision_id,
            source: source.source,
            selected_action_id: null,
            provider_response_id: null,
            s2_request_ref: source.s2RequestRef,
            at_ms: nullableSafeInteger(item.created_ms) ?? 0,
        };
    });
    const attemptIds = new Set(attempts.map((item) => item.attempt_id));
    const effects = (Array.isArray(host.effect_results) ? host.effect_results : []).flatMap((item) => {
        if (item.projection_status !== 'typed_effect_result' || !['satisfied', 'unsatisfied', 'unknown'].includes(item.effect_status)
            || typeof item.attempt_id !== 'string' || !attemptIds.has(item.attempt_id)
            || effectReferenceStatus(host, item) !== 'matched')
            return [];
        const verdict = item.effect_status === 'unsatisfied' ? 'not_satisfied' : item.effect_status;
        return [{ attempt_id: item.attempt_id, verdict, source_sequence: null }];
    });
    return {
        decisions: decisionRows,
        attempts: attempts.map((item) => ({
            attempt_id: item.attempt_id,
            decision_id: typeof item.decision_id === 'string' ? item.decision_id : null,
            state: item.state,
            receipt_status: item.state === 'settled' || item.state === 'completed'
                ? 'completed'
                : ['failed', 'cancelled', 'rejected', 'preempted'].includes(item.state) ? 'rejected' : 'unknown',
        })),
        effects,
    };
}
function modelCallOutcome(call) {
    const known = call.scope === 's2_request'
        ? ['proposal', 'unavailable', 'missing', 'conflict', 'invalid', 'quarantined', 'cancelled', 'expired']
        : ['proposal', 'failed', 'unavailable', 'quarantined', 'cancelled', 'expired'];
    if (call.outcome === null)
        return null;
    assert.ok(known.includes(call.outcome), `unrecognized Host model-call outcome: ${String(call.outcome)}`);
    return call.outcome;
}
export function modelAttributionFromEvidence(host) {
    const raw = (Array.isArray(host.call_rows) ? host.call_rows : [])
        .filter((call) => call.scope === 's2_request' || call.scope === 's1_decision');
    const calls = raw.map((call) => ({
        scope: call.scope,
        root_id: call.root_id,
        request_id: call.scope === 's2_request' ? call.request_id : null,
        decision_id: call.scope === 's1_decision' ? call.decision_id : null,
        generation: call.generation,
        provider: call.provider,
        model: call.model,
        provider_response_id: null,
        started_ms: call.started_ms,
        finished_ms: call.finished_ms,
        outcome: modelCallOutcome(call),
        usage: {
            input_tokens: nullableSafeInteger(call.usage?.input_tokens),
            output_tokens: nullableSafeInteger(call.usage?.output_tokens),
            cost_micros: nullableSafeInteger(call.usage?.cost_micros),
        },
        cost_usd: null,
    }));
    return { admitted_remote_call_rows: calls.length, actual_network_requests: null, calls };
}
/** Shared decision, attempt, plan, and model-reference checks; effect attribution stays domain-specific. */
export function traceStructureAuditPassed(host, typedLedger) {
    const cross = host.cross_references;
    if (!record(cross) || cross.s2_plan_request?.time_based_matching_used !== false)
        return false;
    if (typedLedger.decisions.some((decision) => decision.source === 'unknown'))
        return false;
    const decisionReferences = new Map((cross.decisions ?? []).map((item) => [item.decision_id, item]));
    for (const decision of host.decisions ?? []) {
        const reference = decisionReferences.get(decision.decision_id);
        if (!reference || !['matched', 'absent'].includes(reference.consumed_attempt_status)
            || !['matched', 'absent'].includes(reference.attempt_map_status))
            return false;
        if (decision.source === 'plan' || decision.source === 's2') {
            if (reference.plan_installation_reference_status !== 'matched'
                || reference.s2_request_reference_status !== 'matched' || !reference.s2_request)
                return false;
            const correlated = s2ReferenceForDecision(host, decision);
            if (!correlated || correlated.request_id !== reference.s2_request.request_id
                || correlated.generation !== reference.s2_request.generation)
                return false;
        }
    }
    const attemptReferences = cross.attempts ?? [];
    if (attemptReferences.length !== (host.attempts ?? []).length
        || attemptReferences.some((item) => !['matched'].includes(item.decision_reference_status)
            || !['matched', 'absent'].includes(item.admission_outbox_status)))
        return false;
    const modelRows = host.call_rows ?? [];
    if (modelRows.some((call) => call.scope === 's1_decision'
        && call.decision_reference_status !== 'matched'))
        return false;
    const planChecks = cross.plan_installations ?? [];
    const installedPlans = (host.plan_installations ?? []).filter((item) => item.state === 'installed');
    if (planChecks.filter((item) => item.state === 'installed').length !== installedPlans.length
        || planChecks.some((item) => item.state === 'installed'
            && (item.attribution_status !== 'model_request' || item.request_reference_status !== 'matched')))
        return false;
    const effectRows = host.effect_results ?? [];
    const effectReferences = cross.effect_results ?? [];
    if (effectRows.length !== effectReferences.length
        || effectRows.some((effect) => effect.projection_status !== 'typed_effect_result'))
        return false;
    if (cross.local_inference_revisions?.status === 'present_not_exported')
        return false;
    return true;
}
export function traceAuditPassed(host, typedLedger) {
    if (!traceStructureAuditPassed(host, typedLedger))
        return false;
    const cross = host.cross_references;
    const effectRows = host.effect_results ?? [];
    const effectReferences = cross.effect_results ?? [];
    const effectSummary = cross.effect_results_to_attempts;
    if (effectReferences.some((item) => item.attempt_reference_status !== 'matched')
        || typedLedger.effects.length !== effectRows.length)
        return false;
    if (effectRows.length > 0 && effectSummary?.source_sequence_status !== 'recorded')
        return false;
    if (effectRows.length === 0 && effectSummary?.status !== 'no_effect_results')
        return false;
    return true;
}
