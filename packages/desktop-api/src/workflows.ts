/** JSON-safe workflow definition types shared between Main IPC and the renderer editor. */
export type WorkflowJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly WorkflowJsonValue[]
  | { readonly [key: string]: WorkflowJsonValue };

export type WorkflowValueType = 'string' | 'number' | 'boolean' | 'json';
export type WorkflowEffectKind = 'observe' | 'action';

export interface WorkflowCapabilityDefinition {
  readonly id: string;
  readonly kind: WorkflowEffectKind;
  readonly inputs: Readonly<Record<string, WorkflowValueType>>;
  readonly output: WorkflowValueType | null;
}

export type WorkflowCapabilityRegistry = Readonly<Record<string, WorkflowCapabilityDefinition>>;

export type WorkflowReference =
  | { readonly kind: 'parameter'; readonly name: string }
  | { readonly kind: 'stepOutput'; readonly stepId: string }
  | { readonly kind: 'loopItem'; readonly stepId: string }
  | { readonly kind: 'loopIndex'; readonly stepId: string };

export type WorkflowArgument =
  | { readonly kind: 'literal'; readonly value: WorkflowJsonValue }
  | { readonly kind: 'reference'; readonly reference: WorkflowReference };

export interface WorkflowPredicate {
  readonly op: 'equals';
  readonly left: WorkflowArgument;
  readonly right: WorkflowArgument;
}

export interface WorkflowCapabilityStep {
  readonly kind: WorkflowEffectKind;
  readonly id: string;
  readonly capability: string;
  readonly arguments: Readonly<Record<string, WorkflowArgument>>;
}

export interface WorkflowWaitStep {
  readonly kind: 'wait';
  readonly id: string;
  readonly durationMs: number;
}

export interface WorkflowConfirmStep {
  readonly kind: 'confirm';
  readonly id: string;
  readonly prompt: string;
  readonly context: Readonly<Record<string, WorkflowArgument>>;
}

export interface WorkflowVerifyStep {
  readonly kind: 'verify';
  readonly id: string;
  readonly predicate: WorkflowPredicate;
}

export interface WorkflowConditionStep {
  readonly kind: 'condition';
  readonly id: string;
  readonly predicate: WorkflowPredicate;
  readonly then: readonly WorkflowStep[];
  readonly else: readonly WorkflowStep[];
  readonly onUnknown: { readonly kind: 'wait'; readonly durationMs: number };
}

export interface WorkflowLoopStep {
  readonly kind: 'loop';
  readonly id: string;
  readonly iterations: number;
  readonly steps: readonly WorkflowStep[];
}

/** Bounded sequential iteration over a JSON array with lexically scoped item/index references. */
export interface WorkflowForEachStep {
  readonly kind: 'foreach';
  readonly id: string;
  readonly items: WorkflowArgument;
  readonly itemType: WorkflowValueType;
  readonly maxItems: number;
  readonly steps: readonly WorkflowStep[];
}

/** Runs one bounded primary branch and, only for a deterministic failure, one explicit fallback branch. */
export interface WorkflowTryStep {
  readonly kind: 'try';
  readonly id: string;
  readonly steps: readonly WorkflowStep[];
  readonly onFailure: readonly WorkflowStep[];
}

export interface WorkflowOutputStep {
  readonly kind: 'output';
  readonly id: string;
  readonly name: string;
  readonly value: WorkflowArgument;
}

export type WorkflowStep =
  | WorkflowCapabilityStep
  | WorkflowWaitStep
  | WorkflowConfirmStep
  | WorkflowVerifyStep
  | WorkflowConditionStep
  | WorkflowLoopStep
  | WorkflowForEachStep
  | WorkflowTryStep
  | WorkflowOutputStep;

export interface WorkflowLimits {
  readonly maxStepExecutions: number;
  readonly maxActionExecutions: number;
  readonly maxWaitMs: number;
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly version: number;
  readonly parameters: Readonly<Record<string, WorkflowValueType>>;
  readonly outputs: Readonly<Record<string, WorkflowValueType>>;
  readonly limits: WorkflowLimits;
  readonly steps: readonly WorkflowStep[];
}

export interface WorkflowValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/** Safe persistence DTO. The stored JSON may still be semantically incomplete. */
export interface WorkflowDraftRecord {
  readonly id: string;
  readonly revision: number;
  readonly updatedAt: number;
  readonly definition: WorkflowJsonValue;
}

export interface WorkflowDraftValidation {
  readonly valid: boolean;
  readonly issues: readonly WorkflowValidationIssue[];
  /** Safe metadata for selecting capabilities; no runtime adapter is implied. */
  readonly capabilities: WorkflowCapabilityRegistry;
}

export interface WorkflowParameterValues {
  readonly [name: string]: WorkflowJsonValue;
}

export type WorkflowExecutionState = 'running' | 'stopping' | 'completed' | 'waiting' | 'failed' | 'unknown' | 'cancelled';
export type WorkflowRunStatus = 'completed' | 'waiting' | 'failed' | 'unknown' | 'cancelled';
export type WorkflowRunMode = 'trial' | 'execution';

/** Safe renderer projection of a real Main-owned workflow run. */
export interface WorkflowRunSnapshot {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly mode: WorkflowRunMode;
  readonly draftRevision?: number;
  readonly state: WorkflowExecutionState;
  readonly parametersDigest: string;
  readonly contextDigest: string;
  readonly registryDigest: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly result?: WorkflowRunResultSnapshot;
  readonly reason?: string;
}

export interface WorkflowRunResultSnapshot {
  readonly mode: WorkflowRunMode;
  readonly status: WorkflowRunStatus;
  readonly runId: string;
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly outputs: WorkflowParameterValues;
  readonly events: readonly WorkflowRunEventSnapshot[];
  readonly reason?: string;
  readonly budget: {
    readonly remainingStepExecutions: number;
    readonly remainingActionExecutions: number;
    readonly remainingWaitMs: number;
  };
}

export interface WorkflowRunEventSnapshot {
  readonly stepId: string;
  readonly kind: WorkflowStep['kind'];
  readonly status: WorkflowRunStatus;
  readonly iterationPath: readonly number[];
  /** Present only on a try step; persisted branch selection is execution history, never a replay instruction. */
  readonly branch?: 'primary' | 'onFailure';
}

/** No registry, adapter, environment context, or published definition is exposed. */
export interface WorkflowExecutionSnapshot {
  readonly available: boolean;
  readonly activeWorkflowIds: readonly string[];
  readonly runs: readonly WorkflowRunSnapshot[];
}

/** Immutable version metadata plus its parameter schema; excludes the workflow body and registry. */
export interface WorkflowPublishedVersionSummary {
  readonly workflowId: string;
  readonly version: number;
  readonly createdAt: number;
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly testRunId: string;
  readonly parameters: Readonly<Record<string, WorkflowValueType>>;
}
