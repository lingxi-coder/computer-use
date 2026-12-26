import type {
  WorkflowCapabilityRegistry,
  WorkflowDefinition,
  WorkflowJsonValue,
  WorkflowStep,
  WorkflowValidationIssue,
} from '@computer-use/desktop-api';

export type {
  WorkflowArgument,
  WorkflowCapabilityDefinition,
  WorkflowCapabilityRegistry,
  WorkflowCapabilityStep,
  WorkflowConditionStep,
  WorkflowConfirmStep,
  WorkflowDefinition,
  WorkflowDraftRecord,
  WorkflowDraftValidation,
  WorkflowEffectKind,
  WorkflowForEachStep,
  WorkflowTryStep,
  WorkflowJsonValue,
  WorkflowLimits,
  WorkflowLoopStep,
  WorkflowOutputStep,
  WorkflowPredicate,
  WorkflowReference,
  WorkflowStep,
  WorkflowValidationIssue,
  WorkflowValueType,
  WorkflowVerifyStep,
  WorkflowWaitStep,
} from '@computer-use/desktop-api';

export interface WorkflowValidationSuccess {
  readonly ok: true;
  readonly definition: Readonly<WorkflowDefinition>;
  readonly capabilities: WorkflowCapabilityRegistry;
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly issues: readonly [];
}

export interface WorkflowValidationFailure {
  readonly ok: false;
  readonly issues: readonly WorkflowValidationIssue[];
}

export type WorkflowValidationResult = WorkflowValidationSuccess | WorkflowValidationFailure;

export interface WorkflowTestRunBinding {
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly status: 'passed';
  readonly runId: string;
}

export interface PublishedWorkflow {
  readonly definition: Readonly<WorkflowDefinition>;
  readonly capabilities: WorkflowCapabilityRegistry;
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly validation: {
    readonly status: 'valid';
    readonly workflowDigest: string;
    readonly registryDigest: string;
  };
  readonly testRun: WorkflowTestRunBinding;
}

export type WorkflowConfirmationOutcome = 'confirmed' | 'denied' | 'unknown';

interface WorkflowInvocationBase {
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly runId: string;
  readonly stepId: string;
  readonly capability: string;
  readonly arguments: Readonly<Record<string, WorkflowJsonValue>>;
  readonly signal: AbortSignal;
}

export interface WorkflowObservationInvocation extends WorkflowInvocationBase {
  readonly kind: 'observe';
}

export interface WorkflowActionInvocation extends WorkflowInvocationBase {
  readonly kind: 'action';
}

export type WorkflowCapabilityOutcome = WorkflowObservationOutcome | WorkflowActionOutcome;

export type WorkflowObservationOutcome =
  /** A read result only; known data does not prove a side effect completed. */
  | { readonly status: 'known'; readonly value?: WorkflowJsonValue }
  | { readonly status: 'unknown'; readonly reason?: string }
  | { readonly status: 'failed'; readonly reason?: string };

export type WorkflowActionOutcome =
  /** Action success requires evidence of the resulting business effect. */
  | {
      readonly status: 'completed';
      readonly effect: 'verified';
      readonly evidenceRef: string;
      readonly value?: WorkflowJsonValue;
    }
  | { readonly status: 'unknown'; readonly reason?: string }
  | { readonly status: 'failed'; readonly reason?: string };

export interface WorkflowAdapter {
  readonly mode: 'trial' | 'execution';
  observe(invocation: WorkflowObservationInvocation): Promise<WorkflowObservationOutcome>;
  action(invocation: WorkflowActionInvocation): Promise<WorkflowActionOutcome>;
  confirm(request: {
    readonly workflowId: string;
    readonly runId: string;
    readonly stepId: string;
    readonly prompt: string;
    readonly context: Readonly<Record<string, WorkflowJsonValue>>;
    readonly signal: AbortSignal;
  }): Promise<WorkflowConfirmationOutcome>;
  wait(request: {
    readonly workflowId: string;
    readonly runId: string;
    readonly stepId: string;
    readonly durationMs: number;
    readonly signal: AbortSignal;
  }): Promise<void>;
}

export type WorkflowTrialAdapter = WorkflowAdapter & { readonly mode: 'trial' };
export type WorkflowExecutionAdapter = WorkflowAdapter & { readonly mode: 'execution' };

export interface WorkflowRootBudget {
  remainingStepExecutions: number;
  remainingActionExecutions: number;
  remainingWaitMs: number;
  readonly deadlineAtMs: number;
}

export type WorkflowRunStatus = 'completed' | 'waiting' | 'failed' | 'unknown' | 'cancelled';

export interface WorkflowRunEvent {
  readonly stepId: string;
  readonly kind: WorkflowStep['kind'];
  readonly status: 'completed' | 'waiting' | 'failed' | 'unknown' | 'cancelled';
  readonly iterationPath: readonly number[];
  readonly evidenceRef?: string;
  readonly branch?: 'primary' | 'onFailure';
}

export interface WorkflowRunResult {
  readonly mode: 'trial' | 'execution';
  readonly status: WorkflowRunStatus;
  readonly runId: string;
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly outputs: Readonly<Record<string, WorkflowJsonValue>>;
  readonly events: readonly WorkflowRunEvent[];
  readonly reason?: string;
  readonly budget: {
    readonly remainingStepExecutions: number;
    readonly remainingActionExecutions: number;
    readonly remainingWaitMs: number;
  };
}

export interface WorkflowTrialResult extends WorkflowRunResult {
  readonly mode: 'trial';
}

export type WorkflowPublishResult =
  | { readonly ok: true; readonly publication: PublishedWorkflow; readonly issues: readonly [] }
  | { readonly ok: false; readonly issues: readonly WorkflowValidationIssue[] };
