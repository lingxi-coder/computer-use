//! Bounded scroll search. Each input consumes a new container binding and is
//! followed by a complete read; offset progress is never destination proof.

use interaction_contracts::desktop::binding::{
    BindRequest, BindScope, BindingOutcome, TargetDescription,
};
use interaction_contracts::desktop::ids::RequestId;
use interaction_contracts::desktop::planning::{ScrollDirection, ScrollToSpec};
use interaction_contracts::desktop::source::{Rect, ScrollAxisState, SourceIdentityBoundary};

use super::*;

#[derive(Debug, Clone)]
pub(super) struct ScrollRun {
    spec: ScrollToSpec,
    destination: TargetSpec,
    last_sequence: Option<u64>,
    previous: Option<ScrollAxisState>,
    scroll_actions: u32,
    prepared_frame: Option<Rect>,
    row_viewport_prepared_binding: Option<crate::environment::binding::RowViewportScrollBinding>,
    row_viewport_prepared_identity_boundary: Option<SourceIdentityBoundary>,
    context: Option<(u64, u64, Option<String>, String, u32)>,
    /// Enabled only for the Host-frozen LIST-03 plan. This path has a
    /// dedicated proof and dispatch type; it never uses generic Bindings.
    pub(super) row_viewport_scroll: bool,
}

impl ScrollRun {
    pub(super) fn new(spec: ScrollToSpec, destination: TargetSpec) -> Self {
        Self {
            spec,
            destination,
            last_sequence: None,
            previous: None,
            scroll_actions: 0,
            prepared_frame: None,
            row_viewport_prepared_binding: None,
            row_viewport_prepared_identity_boundary: None,
            context: None,
            row_viewport_scroll: false,
        }
    }

    fn decreasing(&self) -> bool {
        matches!(
            self.spec.direction,
            ScrollDirection::Up | ScrollDirection::Left
        )
    }

    fn edge(&self, axis: &ScrollAxisState) -> bool {
        if self.decreasing() {
            axis.min.is_some_and(|min| axis.value <= min)
        } else {
            axis.max.is_some_and(|max| axis.value >= max)
        }
    }
}

impl SkillRun {
    pub(crate) fn scroll_targets(&self) -> Option<(&SemanticTargetRef, &SemanticTargetRef)> {
        self.scroll.as_ref().map(|scroll| {
            (
                &scroll.spec.container.semantic_target,
                &scroll.destination.semantic_target,
            )
        })
    }

    pub(super) fn advance_scroll(&mut self, view: &mut SkillView<'_>) -> SkillStep {
        if let Phase::Ended(result) = &self.phase {
            return SkillStep::Done(result.clone());
        }
        let step = self.scroll_step(view);
        if let SkillStep::Done(result) = &step {
            self.phase = Phase::Ended(result.clone());
        }
        step
    }

    fn scroll_step(&mut self, view: &mut SkillView<'_>) -> SkillStep {
        let Some(scroll) = self.scroll.as_mut() else {
            return fail(
                FailureCode::ContextUnresolved,
                "scroll search has no parameters",
            );
        };
        if !(1..=120).contains(&scroll.spec.pixels)
            || !(1..=16).contains(&scroll.spec.max_actions)
            || scroll.spec.container.semantic_target == scroll.destination.semantic_target
            || if scroll.row_viewport_scroll {
                scroll.destination.semantic_target != self.target
            } else {
                scroll.spec.container.semantic_target != self.target
            }
        {
            return fail(
                FailureCode::ContextUnresolved,
                "invalid scroll search parameters",
            );
        }
        let preparing = matches!(self.phase, Phase::Judging(Follow::PrepareScroll, _));
        let known = match self.phase {
            Phase::Start => None,
            Phase::Judging(Follow::Verify | Follow::PrepareScroll, known) => Some(known),
            _ => {
                return fail(
                    FailureCode::ContextUnresolved,
                    "the previous scroll input has no reported outcome",
                );
            }
        };
        let floor = self.input_floor;
        let env = if scroll.row_viewport_scroll {
            let Some(row) = scroll.destination.row.as_ref() else {
                return fail(
                    FailureCode::ContextUnresolved,
                    "row viewport scrolling has no frozen row scope",
                );
            };
            let env = if let Some(floor) = floor {
                view.state.latest_since(floor)
            } else {
                view.state.latest()
            };
            let Some(env) = env else {
                return SkillStep::AwaitEvidence {
                    after_ms: floor.unwrap_or(0),
                };
            };
            if !view
                .state
                .row_scope_usable(&row.table_scope, view.now_ms, view.max_age_ms)
            {
                return SkillStep::AwaitEvidence {
                    after_ms: floor
                        .unwrap_or(env.snapshot.observed_ms)
                        .max(env.snapshot.observed_ms)
                        .saturating_add(1),
                };
            }
            env
        } else {
            match evidence(view.state, floor) {
                Ok(env) => env,
                Err(step) => return step,
            }
        };
        let state_usable = if scroll.row_viewport_scroll {
            scroll.destination.row.as_ref().is_some_and(|row| {
                view.state
                    .row_scope_usable(&row.table_scope, view.now_ms, view.max_age_ms)
            })
        } else {
            view.state.usable(view.now_ms, view.max_age_ms)
        };
        if !state_usable
            || env.snapshot.observed_ms > view.now_ms
            || view.now_ms.saturating_sub(env.snapshot.observed_ms) > view.max_age_ms
            || scroll
                .last_sequence
                .is_some_and(|last| env.snapshot.source_sequence <= last)
        {
            return SkillStep::AwaitEvidence {
                after_ms: floor
                    .unwrap_or(0)
                    .max(env.snapshot.observed_ms.saturating_add(1)),
            };
        }
        if scroll.row_viewport_scroll
            && known.is_some_and(|known| env.snapshot.observed_ms <= known.end_ms)
        {
            let end_ms = known.expect("checked above").end_ms;
            return SkillStep::AwaitEvidence {
                after_ms: end_ms.saturating_add(1),
            };
        }
        let context = (
            env.snapshot.session_epoch,
            env.layer_revision,
            env.page.clone(),
            env.snapshot.app.bundle_id.clone(),
            env.snapshot.app.pid,
        );
        if scroll
            .context
            .as_ref()
            .is_some_and(|initial| initial != &context)
        {
            return fail(
                FailureCode::ContextUnresolved,
                "the scroll search context changed",
            );
        }
        scroll.context.get_or_insert(context);
        scroll.last_sequence = Some(env.snapshot.source_sequence);

        if scroll.row_viewport_scroll {
            let decision =
                row_viewport_scroll_decision(view, scroll, known, preparing, self.actions);
            return match decision {
                RowViewportScrollDecision::Act(binding, kind, primitive) => {
                    self.act_row_viewport_scroll(*binding, kind, primitive)
                }
                RowViewportScrollDecision::Done(result) => SkillStep::Done(result),
            };
        }

        // Recreate from this read even when source instance IDs are recycled or
        // replaced. Never move the old binding's proof onto a new instance.
        let spec = &scroll.spec.container;
        let request = BindRequest {
            request_id: RequestId::new(format!("scroll-container-{}", env.revision)).unwrap(),
            semantic_target: spec.semantic_target.clone(),
            description: TargetDescription {
                label: spec.label.clone(),
                group: spec.group.clone(),
                role_hint: spec.role_hint.clone(),
            },
            scope: BindScope {
                app: env.snapshot.app.bundle_id.clone(),
                account: None,
            },
            choice: None,
            max_age_ms: view.max_age_ms,
        };
        let bound = view.bindings.bind(env, &request, view.now_ms);
        if !matches!(bound.outcome, BindingOutcome::Bound { .. }) {
            return fail(
                FailureCode::ContextUnresolved,
                "the current scroll container cannot be bound",
            );
        }
        let binding = view.bindings.current(&self.target).unwrap().clone();
        let Some(object) = object_for(env, &binding.fingerprint_digest) else {
            return fail(
                FailureCode::ContextUnresolved,
                "the scroll container is not in the active layer",
            );
        };
        self.binding = binding.binding_ref.clone();

        // BindingReducer scopes the candidate set to current descendants, so
        // a matching label elsewhere cannot prove that this search succeeded.
        let destination = view.bindings.bind_in_container(
            env,
            &scroll.destination,
            &binding,
            view.now_ms,
            view.max_age_ms,
        );
        match destination.outcome {
            BindingOutcome::Bound { .. } => {
                return SkillStep::Done(if self.actions == 0 {
                    SkillResult::AlreadyDone
                } else {
                    SkillResult::Succeeded
                });
            }
            BindingOutcome::NotFound {
                observation_complete: true,
            } => {}
            _ => {
                return fail(
                    FailureCode::ContextUnresolved,
                    "the scroll destination cannot be resolved inside the container",
                );
            }
        }
        if known.is_some_and(|known| known.unknown) {
            return fail(
                FailureCode::EffectUnknown,
                "the scroll outcome is unknown; no further input is authorized",
            );
        }

        let axis = object
            .scroll
            .as_ref()
            .and_then(|state| match scroll.spec.direction {
                ScrollDirection::Up | ScrollDirection::Down => state.vertical.as_ref(),
                ScrollDirection::Left | ScrollDirection::Right => state.horizontal.as_ref(),
            });
        let Some(axis) = axis.filter(|axis| axis.valid()) else {
            return fail(
                FailureCode::ContextUnresolved,
                "the scroll container has no valid metrics for this direction",
            );
        };
        if !preparing && let Some(previous) = &scroll.previous {
            let progress = if scroll.decreasing() {
                axis.value < previous.value
            } else {
                axis.value > previous.value
            };
            if !progress && !scroll.edge(axis) {
                return fail(
                    FailureCode::EffectUnknown,
                    "the scroll produced no directed progress and no explicit boundary",
                );
            }
        }
        if scroll.edge(axis) {
            return SkillStep::Done(SkillResult::NotFound {
                observation_complete: true,
                // AX values may be normalized and applications may jump over
                // virtual rows. Endpoint traversal cannot prove full coverage.
                search_complete: false,
                reason: "the destination is absent from the current container at the directed scroll boundary".into(),
            });
        }
        if scroll.scroll_actions >= scroll.spec.max_actions {
            return fail(
                FailureCode::BudgetExhausted,
                "the scroll search exhausted its action quota",
            );
        }
        if self.scroll_pointer_preparation {
            let (x, y) = object.frame.center();
            let center = (x.round() as i32, y.round() as i32);
            if preparing {
                // A matching rounded point cannot attest unchanged geometry:
                // same-center resizing and subpixel motion change the proof.
                if scroll.prepared_frame != Some(object.frame) {
                    return fail(
                        FailureCode::ContextUnresolved,
                        "the scroll container frame changed during pointer preparation",
                    );
                }
            } else {
                scroll.prepared_frame = Some(object.frame);
                return self.act(
                    binding,
                    Primitive::PointerPosition {
                        x: center.0,
                        y: center.1,
                    },
                    ExecutionPath::Pointer,
                    Follow::PrepareScroll,
                    "move the pointer to the current scroll container before scrolling",
                );
            }
        }
        scroll.previous = Some(*axis);
        scroll.scroll_actions += 1;
        let pixels = scroll.spec.pixels as i32;
        // Primitive::Scroll carries raw CG wheel axes, not content offsets:
        // negative Y scrolls the viewport down, and negative X scrolls right.
        // Keep semantic direction and the source offset progress check aligned
        // while translating exactly once at this input boundary.
        let (dx, dy) = match scroll.spec.direction {
            ScrollDirection::Up => (0, pixels),
            ScrollDirection::Down => (0, -pixels),
            ScrollDirection::Left => (pixels, 0),
            ScrollDirection::Right => (-pixels, 0),
        };
        self.act(
            binding,
            Primitive::Scroll { dx, dy },
            ExecutionPath::Pointer,
            Follow::Verify,
            "scroll the current container once and inspect fresh evidence",
        )
    }
}

enum RowViewportScrollDecision {
    Act(
        Box<crate::environment::binding::RowViewportScrollBinding>,
        RowViewportScrollActionKind,
        Primitive,
    ),
    Done(SkillResult),
}

fn same_row_viewport_identity(
    prepared: &crate::environment::binding::RowViewportScrollBinding,
    current: &crate::environment::binding::RowViewportScrollBinding,
) -> bool {
    use interaction_contracts::desktop::binding::DeviceContextWitness;
    let (
        DeviceContextWitness::TableViewportScrollV1 {
            app: prepared_app,
            window: prepared_window,
            table: prepared_table,
            target: prepared_target,
            scroll_path: prepared_scroll_path,
            viewport_frame: prepared_viewport_frame,
            table_scope: prepared_table_scope,
            ordered_columns: prepared_columns,
            selector_columns: prepared_selectors,
            ..
        },
        DeviceContextWitness::TableViewportScrollV1 {
            app: current_app,
            window: current_window,
            table: current_table,
            target: current_target,
            scroll_path: current_scroll_path,
            viewport_frame: current_viewport_frame,
            table_scope: current_table_scope,
            ordered_columns: current_columns,
            selector_columns: current_selectors,
            ..
        },
    ) = (
        &prepared.proof.device_context,
        &current.proof.device_context,
    )
    else {
        return false;
    };

    prepared.row_semantic_target == current.row_semantic_target
        && prepared.scroll_semantic_target == current.scroll_semantic_target
        && prepared.target == current.target
        && prepared.proof.fingerprint == current.proof.fingerprint
        && prepared.proof.display_frame == current.proof.display_frame
        && prepared.proof.continuity.scope == current.proof.continuity.scope
        && prepared_app == current_app
        && prepared_window == current_window
        && prepared_table == current_table
        && prepared_target.object == current_target.object
        && prepared_target.group == current_target.group
        && prepared_scroll_path == current_scroll_path
        && prepared_viewport_frame == current_viewport_frame
        && prepared_table_scope == current_table_scope
        && prepared_columns == current_columns
        && prepared_selectors == current_selectors
}

fn row_viewport_scroll_decision(
    view: &mut SkillView<'_>,
    scroll: &mut ScrollRun,
    known: Option<Known>,
    preparing: bool,
    actions: u32,
) -> RowViewportScrollDecision {
    let Some(env) = view.state.latest() else {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::SourceInvalid,
            reason: "row viewport scrolling has no current Source read".into(),
        });
    };
    let exact_profile = scroll.spec.direction == ScrollDirection::Down
        && scroll.spec.pixels == 120
        && scroll.spec.max_actions == 16
        && scroll.destination.row.is_some()
        && scroll.spec.container.role_hint.as_deref() == Some("AXScrollArea");
    if !exact_profile {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::ContextUnresolved,
            reason: "row viewport search does not match the frozen LIST-03 scroll profile".into(),
        });
    }

    // A visible row is positive local evidence and is resolved through the
    // existing frozen row binder. If it is not unique, the dedicated proof
    // compiler below also rejects it rather than authorizing another wheel.
    if view
        .bindings
        .bind_row(env, &scroll.destination, view.now_ms, view.max_age_ms)
        .is_ok()
    {
        return RowViewportScrollDecision::Done(if actions == 0 {
            SkillResult::AlreadyDone
        } else {
            SkillResult::Succeeded
        });
    }
    if known.is_some_and(|known| known.unknown) {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::EffectUnknown,
            reason: "the row viewport scroll outcome is unknown; no further wheel is authorized"
                .into(),
        });
    }

    let target = scroll
        .destination
        .row
        .as_ref()
        .expect("profile checked a row target");
    let nearest = target
        .table_scope
        .scroll_path
        .last()
        .expect("validated row scope has a nearest scroll container");
    if scroll.spec.container.label != nearest.label
        || scroll.spec.container.role_hint.as_deref() != Some(nearest.role.ax_role())
    {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::ContextUnresolved,
            reason: "row viewport search changed its frozen nearest container".into(),
        });
    }
    let binding = match view.bindings.bind_row_viewport_scroll(
        env,
        &scroll.destination,
        &scroll.spec.container.semantic_target,
        &scroll.spec.container.label,
        view.now_ms,
        view.max_age_ms,
    ) {
        Ok(binding) => binding,
        Err(_) => {
            return RowViewportScrollDecision::Done(SkillResult::Failed {
                code: FailureCode::ContextUnresolved,
                reason: "the current complete local census cannot authorize the frozen row viewport scroll".into(),
            });
        }
    };
    let axis = match &binding.proof.device_context {
        interaction_contracts::desktop::binding::DeviceContextWitness::TableViewportScrollV1 {
            target,
            ..
        } => target
            .scroll
            .as_ref()
            .and_then(|state| state.vertical.as_ref())
            .filter(|axis| axis.valid()),
        _ => None,
    };
    let Some(axis) = axis else {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::ContextUnresolved,
            reason: "the exact Archive container has no valid vertical scroll metrics".into(),
        });
    };
    if let Some(prepared) = &scroll.row_viewport_prepared_binding {
        if env.snapshot.identity_boundary != scroll.row_viewport_prepared_identity_boundary
            || !same_row_viewport_identity(prepared, &binding)
        {
            return RowViewportScrollDecision::Done(SkillResult::Failed {
                code: FailureCode::ContextUnresolved,
                reason:
                    "the exact row viewport identity or geometry changed after pointer preparation"
                        .into(),
            });
        }
        if preparing
            && (prepared.proof.device_context != binding.proof.device_context
                || known.is_none_or(|known| known.unknown)
                || binding.proof.continuity.source_sequence
                    <= prepared.proof.continuity.source_sequence)
        {
            return RowViewportScrollDecision::Done(SkillResult::Failed {
                code: FailureCode::ContextUnresolved,
                reason: "the post-preparation Source read is not a newer identical viewport census"
                    .into(),
            });
        }
    } else if preparing {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::ContextUnresolved,
            reason: "row viewport preparation has no admitted pre-input census".into(),
        });
    }
    if scroll.scroll_actions > 0
        && let Some(previous) = &scroll.previous
        && axis.value <= previous.value
        && !axis.max.is_some_and(|max| axis.value >= max)
    {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::EffectUnknown,
            reason: "the prior Archive wheel produced no downward progress".into(),
        });
    }
    if axis.max.is_some_and(|max| axis.value >= max)
        || scroll.scroll_actions >= scroll.spec.max_actions
    {
        return RowViewportScrollDecision::Done(SkillResult::NotFound {
            observation_complete: true,
            search_complete: false,
            reason: "the bounded Archive viewport search ended without observing the frozen row"
                .into(),
        });
    }
    if scroll.row_viewport_prepared_binding.is_none() {
        if actions >= 17 {
            return RowViewportScrollDecision::Done(SkillResult::Failed {
                code: FailureCode::BudgetExhausted,
                reason: "the bounded row viewport search exhausted its preparation and wheel quota"
                    .into(),
            });
        }
        let Some((x, y)) = binding.proof.row_viewport_scroll_prepare_point() else {
            return RowViewportScrollDecision::Done(SkillResult::Failed {
                code: FailureCode::ContextUnresolved,
                reason: "the exact table viewport has no bounded center point for preparation"
                    .into(),
            });
        };
        scroll.previous = Some(*axis);
        scroll.row_viewport_prepared_identity_boundary = env.snapshot.identity_boundary.clone();
        scroll.row_viewport_prepared_binding = Some(binding.clone());
        return RowViewportScrollDecision::Act(
            Box::new(binding),
            RowViewportScrollActionKind::PreparePointer,
            Primitive::PointerPosition { x, y },
        );
    }
    if actions >= 17 {
        return RowViewportScrollDecision::Done(SkillResult::Failed {
            code: FailureCode::BudgetExhausted,
            reason: "the bounded row viewport search exhausted its preparation and wheel quota"
                .into(),
        });
    }
    scroll.previous = Some(*axis);
    scroll.scroll_actions += 1;
    RowViewportScrollDecision::Act(
        Box::new(binding),
        RowViewportScrollActionKind::Wheel,
        Primitive::Scroll { dx: 0, dy: -120 },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::{EnvRig, meta};
    use interaction_contracts::desktop::domain::ExecutionDomain;
    use interaction_contracts::desktop::ids::{BindingRef, ObjectRef};
    use interaction_contracts::desktop::source::{
        AppIdentity, AxActionName, GlobalFocusObservation, LayerKind, ObjectIdentityContinuity,
        ObservationFact, ScrollState, SourceIdentityBoundary, StructureSnapshot, TableViewport,
        TableViewportCell, TableViewportColumn, TableViewportRow, UiObject, UiValue,
    };
    use interaction_contracts::desktop::table_scope::{
        TableScopeCandidate, TableScopePathElement, TableScopeSearch, TableScopeSearchState,
    };
    use interaction_contracts::desktop::task::{
        ExpectedValue, RowColumnConditionSpec, RowContainerRole, RowContainerScope, RowTableScope,
        RowTargetSpec,
    };

    fn spec(id: &str, label: &str, role: &str) -> TargetSpec {
        TargetSpec {
            row: None,
            semantic_target: SemanticTargetRef::new(id).unwrap(),
            label: label.into(),
            group: None,
            role_hint: Some(role.into()),
        }
    }

    fn archive_scope() -> RowTableScope {
        RowTableScope {
            scroll_path: vec![
                RowContainerScope {
                    role: RowContainerRole::AxScrollArea,
                    label: "Preferences content".into(),
                },
                RowContainerScope {
                    role: RowContainerRole::AxScrollArea,
                    label: "Archive".into(),
                },
            ],
            column_headers: vec!["Archive item".into()],
        }
    }

    fn archive_target() -> TargetSpec {
        TargetSpec {
            semantic_target: SemanticTargetRef::new("archive-row").unwrap(),
            label: "Archived item 103".into(),
            group: None,
            role_hint: Some("AXRow".into()),
            row: Some(RowTargetSpec {
                table_scope: archive_scope(),
                conditions: vec![RowColumnConditionSpec {
                    column_name: "Archive item".into(),
                    value: ExpectedValue::Text {
                        value: "Archived item 103".into(),
                    },
                }],
            }),
        }
    }

    fn fixture_object(
        root: &UiObject,
        id: &str,
        parent: Option<ObjectRef>,
        role: &str,
        frame: Rect,
        label: Option<&str>,
    ) -> UiObject {
        let mut object = root.clone();
        object.instance_ref = ObjectRef::new(id).unwrap();
        object.parent = parent;
        object.role = role.into();
        object.subrole = None;
        object.title = None;
        object.description = label.map(str::to_owned);
        object.value = None;
        object.enabled = true;
        object.focused = false;
        object.frame = frame;
        object.actions.clear();
        object.ax_action_names = None;
        object.in_view = true;
        object.group = None;
        object.secure = false;
        object.scroll = None;
        object.identity_continuity = ObjectIdentityContinuity::ReadScoped;
        object
    }

    fn archive_snapshot(
        app: &sim_world::app::SimApp,
        sequence: u64,
        observed_ms: u64,
        scroll_value: f64,
        visible_target: bool,
    ) -> StructureSnapshot {
        let mut snapshot = app.snapshot(&meta(sequence, observed_ms));
        snapshot.app = AppIdentity {
            bundle_id: "com.lingxi.computer-user.mvp-fixture".into(),
            name: "Interaction Fixture".into(),
            pid: 42,
        };
        let mut root = snapshot
            .objects
            .iter()
            .find(|object| object.role == "AXWindow" && object.parent.is_none())
            .expect("simulated app has a window root")
            .clone();
        root.subrole = Some("AXStandardWindow".into());
        root.identity_continuity = ObjectIdentityContinuity::ReadScoped;
        let root_ref = root.instance_ref.clone();
        let window_id = root.window_id.clone();
        let window_frame = root.frame;
        let outer_frame = Rect {
            x: window_frame.x + 10.0,
            y: window_frame.y + 10.0,
            width: window_frame.width - 20.0,
            height: window_frame.height - 20.0,
        };
        let viewport_frame = Rect {
            x: outer_frame.x + 10.0,
            y: outer_frame.y + 30.0,
            width: outer_frame.width - 20.0,
            height: outer_frame.height - 60.0,
        };
        let row_frame = Rect {
            x: viewport_frame.x + 8.0,
            y: viewport_frame.y + 28.0,
            width: viewport_frame.width - 16.0,
            height: 24.0,
        };
        let outer_ref = ObjectRef::new("preferences-scroll").unwrap();
        let archive_ref = ObjectRef::new("archive-scroll").unwrap();
        let table_ref = ObjectRef::new("archive-table").unwrap();
        let column_ref = ObjectRef::new("archive-column").unwrap();
        let header_ref = ObjectRef::new("archive-header").unwrap();
        let row_ref = ObjectRef::new("other-archive-row").unwrap();
        let cell_ref = ObjectRef::new("other-archive-cell").unwrap();

        let outer = fixture_object(
            &root,
            outer_ref.as_str(),
            Some(root_ref.clone()),
            "AXScrollArea",
            outer_frame,
            Some("Preferences content"),
        );
        let mut archive = fixture_object(
            &root,
            archive_ref.as_str(),
            Some(outer_ref.clone()),
            "AXScrollArea",
            viewport_frame,
            Some("Archive"),
        );
        // The real fixture reports AXEnabled=false for this scroll container;
        // wheel eligibility comes from the fresh vertical scroll witness.
        archive.enabled = false;
        archive.scroll = Some(ScrollState {
            horizontal: None,
            vertical: Some(ScrollAxisState {
                value: scroll_value,
                min: Some(0.0),
                max: Some(10_000.0),
            }),
        });
        let table = fixture_object(
            &root,
            table_ref.as_str(),
            Some(archive_ref.clone()),
            "AXTable",
            viewport_frame,
            None,
        );
        let mut column = fixture_object(
            &root,
            column_ref.as_str(),
            Some(table_ref.clone()),
            "AXColumn",
            viewport_frame,
            Some("Archive item"),
        );
        column.frame.height = 24.0;
        let column_frame = column.frame;
        let mut header = fixture_object(
            &root,
            header_ref.as_str(),
            Some(column_ref.clone()),
            "AXButton",
            column.frame,
            Some("Archive item"),
        );
        header.subrole = Some("AXSortButton".into());
        header.actions = vec![AxActionName::Press];
        let row = fixture_object(
            &root,
            row_ref.as_str(),
            Some(table_ref.clone()),
            "AXRow",
            row_frame,
            None,
        );
        let cell_value = if visible_target {
            "Archived item 103"
        } else {
            "Another archived item"
        };
        let cell = fixture_object(
            &root,
            cell_ref.as_str(),
            Some(row_ref.clone()),
            "AXCell",
            row_frame,
            None,
        );
        let mut cell = cell;
        cell.value = Some(UiValue::Text(cell_value.into()));

        let active_app = snapshot.app.clone();
        snapshot.global_focus = GlobalFocusObservation {
            app: ObservationFact::Known {
                value: active_app.clone(),
            },
            window_id: ObservationFact::Known {
                value: window_id.clone(),
            },
        };
        for window in &mut snapshot.windows {
            if window.window_id == window_id {
                window.owner_bundle_id = active_app.bundle_id.clone();
                window.frame = window_frame;
                window.kind = LayerKind::Window;
                window.modal = false;
            }
        }
        snapshot.identity_boundary = Some(SourceIdentityBoundary {
            namespace: "11111111-1111-4111-8111-111111111111".into(),
            generation: 1,
        });
        snapshot.objects = vec![
            root,
            outer.clone(),
            archive.clone(),
            table,
            column,
            header,
            row,
        ];
        snapshot.objects.push(cell);
        let row_cell = TableViewportCell {
            instance_ref: Some(cell_ref),
            parent_instance_ref: Some(row_ref.clone()),
            frame: row_frame,
            row_ax_index: Some(0),
            column_ax_index: Some(0),
            column_instance_ref: Some(column_ref.clone()),
            header_instance_ref: Some(header_ref.clone()),
            column_header: Some("Archive item".into()),
            value: Some(UiValue::Text(cell_value.into())),
        };
        snapshot.table_viewports = vec![TableViewport {
            table_instance_ref: table_ref.clone(),
            scroll_container_instance_ref: archive_ref.clone(),
            process_id: active_app.pid,
            ax_enabled: interaction_contracts::desktop::source::AxEnabledObservation::Enabled,
            table_frame: viewport_frame,
            viewport_frame,
            visible_rows_complete: true,
            visible_rows: vec![TableViewportRow {
                instance_ref: Some(row_ref.clone()),
                parent_instance_ref: table_ref.clone(),
                frame: row_frame,
                ax_enabled: interaction_contracts::desktop::source::AxEnabledObservation::Enabled,
                accessibility_identifier: None,
                ax_index: Some(0),
                selected: None,
                ax_selected_settable: None,
                cells_complete: true,
                cells: vec![row_cell],
            }],
            columns_complete: true,
            columns: vec![TableViewportColumn {
                instance_ref: Some(column_ref.clone()),
                parent_instance_ref: table_ref.clone(),
                frame: column_frame,
                header_instance_ref: Some(header_ref),
                header: Some("Archive item".into()),
                ax_index: Some(0),
            }],
        }];
        snapshot.table_scope_search = Some(TableScopeSearch {
            row_popup_edit: None,
            requested_scope: archive_scope(),
            process_id: active_app.pid,
            window_id: window_id.clone(),
            state: TableScopeSearchState::Complete,
            candidates: vec![TableScopeCandidate {
                table_instance_ref: table_ref,
                scroll_container_instance_ref: archive_ref,
                scroll_path: vec![
                    TableScopePathElement {
                        instance_ref: outer_ref,
                        label: "Preferences content".into(),
                        frame: outer_frame,
                    },
                    TableScopePathElement {
                        instance_ref: ObjectRef::new("archive-scroll").unwrap(),
                        label: "Archive".into(),
                        frame: viewport_frame,
                    },
                ],
                column_headers: vec!["Archive item".into()],
            }],
        });
        sim_world::app::refresh_simulated_observer_coverage(&mut snapshot);
        snapshot.validate().unwrap();
        snapshot
    }

    struct Rig {
        env: EnvRig,
        template: StructureSnapshot,
        run: SkillRun,
    }

    fn scroll_area(snapshot: &StructureSnapshot) -> &UiObject {
        snapshot
            .objects
            .iter()
            .find(|object| object.role == "AXScrollArea")
            .expect("fixture has its actual scroll area")
    }

    fn scroll_area_mut(snapshot: &mut StructureSnapshot) -> &mut UiObject {
        snapshot
            .objects
            .iter_mut()
            .find(|object| object.role == "AXScrollArea")
            .expect("fixture has its actual scroll area")
    }

    impl Rig {
        fn new(value: f64, max_actions: u32) -> Self {
            let mut env = EnvRig::new();
            let mut template = env.app.snapshot(&meta(1, 100));
            let window_root = template
                .objects
                .iter()
                .find(|object| object.role == "AXWindow" && object.parent.is_none())
                .expect("template has its actual AXWindow root")
                .clone();
            let mut records_group = window_root.clone();
            records_group.instance_ref = ObjectRef::new("records-group").unwrap();
            records_group.parent = Some(window_root.instance_ref.clone());
            records_group.role = "AXGroup".into();
            records_group.subrole = None;
            records_group.title = Some("Records".into());
            records_group.description = None;
            records_group.value = None;
            records_group.group = None;
            records_group.actions.clear();
            let mut container = window_root.clone();
            container.instance_ref = ObjectRef::new("container-1").unwrap();
            container.parent = Some(records_group.instance_ref.clone());
            container.role = "AXScrollArea".into();
            container.title = Some("Records".into());
            container.description = None;
            container.group = Some("Records".into());
            container.enabled = true;
            container.in_view = true;
            container.secure = false;
            container.frame.height = 400.0;
            container.scroll = Some(ScrollState {
                horizontal: None,
                vertical: Some(ScrollAxisState {
                    value,
                    min: Some(0.0),
                    max: Some(600.0),
                }),
            });
            let mut recycled = container.clone();
            recycled.instance_ref = ObjectRef::new("recycled-row").unwrap();
            recycled.parent = Some(container.instance_ref.clone());
            recycled.role = "AXRow".into();
            recycled.title = Some("Other record".into());
            recycled.scroll = None;
            recycled.identity_continuity =
                interaction_contracts::desktop::source::ObjectIdentityContinuity::ReadScoped;
            template.objects = vec![window_root, records_group, container, recycled];
            sim_world::app::refresh_simulated_observer_coverage(&mut template);
            env.state.admit(template.clone(), 100, &env.pack).unwrap();
            env.now_ms = 100;
            env.sequence = 1;
            let container = spec("scroll/records", "Records", "AXScrollArea");
            let request = BindRequest {
                request_id: RequestId::new("initial-container").unwrap(),
                semantic_target: container.semantic_target.clone(),
                description: TargetDescription {
                    label: container.label.clone(),
                    group: None,
                    role_hint: container.role_hint.clone(),
                },
                scope: BindScope {
                    app: template.app.bundle_id.clone(),
                    account: None,
                },
                choice: None,
                max_age_ms: 2000,
            };
            env.bindings
                .bind(env.state.latest().unwrap(), &request, 100);
            let binding = env
                .bindings
                .current(&container.semantic_target)
                .unwrap()
                .binding_ref
                .clone();
            let run = SkillRun::new(
                Skill::ScrollTo,
                container.semantic_target.clone(),
                None,
                binding,
            )
            .with_scroll(
                ScrollToSpec {
                    container,
                    direction: ScrollDirection::Down,
                    pixels: 120,
                    max_actions,
                },
                spec("scroll/destination", "Wanted", "AXRow"),
            );
            Self { env, template, run }
        }

        fn read(&mut self, value: Option<f64>, destination: Option<bool>, replace_container: bool) {
            self.read_with_range(
                value,
                destination,
                replace_container,
                Some(0.0),
                Some(600.0),
            );
        }

        fn read_with_range(
            &mut self,
            value: Option<f64>,
            destination: Option<bool>,
            replace_container: bool,
            min: Option<f64>,
            max: Option<f64>,
        ) {
            self.env.sequence += 1;
            self.env.now_ms += 100;
            let mut snapshot = self.template.clone();
            snapshot.objects.truncate(3);
            snapshot.snapshot_id = RequestId::new(format!("snap-{}", self.env.sequence)).unwrap();
            snapshot.source_sequence = self.env.sequence;
            snapshot.observed_ms = self.env.now_ms;
            let container = scroll_area_mut(&mut snapshot);
            if replace_container {
                container.instance_ref =
                    ObjectRef::new(format!("container-{}", self.env.sequence)).unwrap();
            }
            container.scroll = value.map(|value| ScrollState {
                horizontal: None,
                vertical: Some(ScrollAxisState { value, min, max }),
            });
            if let Some(inside) = destination {
                let mut row = container.clone();
                row.instance_ref = ObjectRef::new("recycled-row").unwrap();
                row.parent = inside.then(|| container.instance_ref.clone());
                row.role = "AXRow".into();
                row.title = Some("Wanted".into());
                row.scroll = None;
                row.identity_continuity =
                    interaction_contracts::desktop::source::ObjectIdentityContinuity::ReadScoped;
                snapshot.objects.push(row);
            }
            sim_world::app::refresh_simulated_observer_coverage(&mut snapshot);
            self.env
                .state
                .admit(snapshot, self.env.now_ms, &self.env.pack)
                .unwrap();
            self.env
                .bindings
                .revalidate(self.env.state.latest().unwrap());
        }

        fn advance(&mut self) -> SkillStep {
            self.run.advance(&mut SkillView {
                state: &self.env.state,
                bindings: &mut self.env.bindings,
                pack: &self.env.pack,
                now_ms: self.env.now_ms,
                max_age_ms: 2000,
            })
        }

        fn complete(&mut self) {
            self.run.acted(ActionOutcome::Completed {
                end_ms: self.env.now_ms + 10,
            });
        }
    }

    struct RowRig {
        env: EnvRig,
        template: StructureSnapshot,
        run: SkillRun,
    }

    impl RowRig {
        fn new() -> Self {
            let mut env = EnvRig::new();
            let template = archive_snapshot(&env.app, 1, 100, 0.0, false);
            env.state.admit(template.clone(), 100, &env.pack).unwrap();
            env.now_ms = 100;
            env.sequence = 1;
            let target = archive_target();
            let container = spec("scroll-archive", "Archive", "AXScrollArea");
            let run = SkillRun::new(
                Skill::ScrollTo,
                target.semantic_target.clone(),
                None,
                BindingRef::new("row-scroll-seed").unwrap(),
            )
            .with_execution_domain(ExecutionDomain::Simulated)
            .with_scroll(
                ScrollToSpec {
                    container,
                    direction: ScrollDirection::Down,
                    pixels: 120,
                    max_actions: 16,
                },
                target,
            )
            .with_row_viewport_scroll();
            Self { env, template, run }
        }

        fn advance(&mut self) -> SkillStep {
            self.run.advance(&mut SkillView {
                state: &self.env.state,
                bindings: &mut self.env.bindings,
                pack: &self.env.pack,
                now_ms: self.env.now_ms,
                max_age_ms: 2_000,
            })
        }

        fn complete(&mut self) {
            self.run.acted(ActionOutcome::Completed {
                end_ms: self.env.now_ms + 10,
            });
        }

        fn unknown(&mut self) {
            self.run.acted(ActionOutcome::Unknown {
                at_ms: self.env.now_ms + 10,
            });
        }

        fn read(&mut self, value: f64, observed_ms: u64, resize_container: bool) {
            self.env.sequence += 1;
            self.env.now_ms = observed_ms;
            let mut snapshot =
                archive_snapshot(&self.env.app, self.env.sequence, observed_ms, value, false);
            if resize_container {
                let container = snapshot
                    .objects
                    .iter_mut()
                    .find(|object| object.instance_ref.as_str() == "archive-scroll")
                    .unwrap();
                container.frame.x -= 1.0;
                container.frame.width += 2.0;
                snapshot.table_scope_search.as_mut().unwrap().candidates[0].scroll_path[1].frame =
                    container.frame;
            }
            self.env
                .state
                .admit(snapshot, observed_ms, &self.env.pack)
                .unwrap();
            self.env
                .bindings
                .revalidate(self.env.state.latest().unwrap());
        }
    }

    #[test]
    fn row_scroll_requires_one_center_preparation_and_a_strictly_new_identical_read() {
        let mut rig = RowRig::new();
        let (center_x, center_y) = rig.template.table_viewports[0].viewport_frame.center();
        let SkillStep::RowViewportScroll(prepare) = rig.advance() else {
            panic!("the row route starts with its typed pointer preparation")
        };
        assert_eq!(prepare.kind, RowViewportScrollActionKind::PreparePointer);
        assert_eq!(
            prepare.primitive,
            Primitive::PointerPosition {
                x: center_x.round() as i32,
                y: center_y.round() as i32,
            }
        );
        rig.complete();
        assert!(matches!(rig.advance(), SkillStep::AwaitEvidence { .. }));
        rig.read(0.0, 111, false);
        let SkillStep::RowViewportScroll(wheel) = rig.advance() else {
            panic!("a fresh exact read after preparation authorizes one wheel")
        };
        assert_eq!(wheel.kind, RowViewportScrollActionKind::Wheel);
        assert_eq!(wheel.primitive, Primitive::Scroll { dx: 0, dy: -120 });
        assert_eq!(rig.run.actions(), 2);
        assert_eq!(rig.run.scroll.as_ref().unwrap().scroll_actions, 1);
    }

    #[test]
    fn row_scroll_never_wheels_after_unknown_preparation_or_same_time_read() {
        let mut unknown = RowRig::new();
        assert!(matches!(
            unknown.advance(),
            SkillStep::RowViewportScroll(plan)
                if plan.kind == RowViewportScrollActionKind::PreparePointer
        ));
        unknown.unknown();
        unknown.read(0.0, 111, false);
        assert!(matches!(
            unknown.advance(),
            SkillStep::Done(SkillResult::Failed {
                code: FailureCode::EffectUnknown,
                ..
            })
        ));
        assert_eq!(unknown.run.actions(), 1);
        assert_eq!(unknown.run.scroll.as_ref().unwrap().scroll_actions, 0);

        let mut same_time = RowRig::new();
        assert!(matches!(
            same_time.advance(),
            SkillStep::RowViewportScroll(plan)
                if plan.kind == RowViewportScrollActionKind::PreparePointer
        ));
        same_time.complete();
        same_time.read(0.0, 110, false);
        assert!(matches!(
            same_time.advance(),
            SkillStep::AwaitEvidence { after_ms: 111 }
        ));
        assert_eq!(same_time.run.actions(), 1);
        assert_eq!(same_time.run.scroll.as_ref().unwrap().scroll_actions, 0);
        same_time.read(0.0, 111, false);
        assert!(matches!(
            same_time.advance(),
            SkillStep::RowViewportScroll(plan)
                if plan.kind == RowViewportScrollActionKind::Wheel
        ));
    }

    #[test]
    fn row_scroll_rejects_any_exact_container_geometry_change_after_preparation() {
        let mut rig = RowRig::new();
        assert!(matches!(
            rig.advance(),
            SkillStep::RowViewportScroll(plan)
                if plan.kind == RowViewportScrollActionKind::PreparePointer
        ));
        rig.complete();
        // Keep the viewport center unchanged while changing the exact
        // AXScrollArea frame, so rounded point equality cannot hide a resize.
        rig.read(0.0, 111, true);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::Failed {
                code: FailureCode::ContextUnresolved,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 1);
        assert_eq!(rig.run.scroll.as_ref().unwrap().scroll_actions, 0);
    }

    #[test]
    fn row_scroll_stops_at_one_preparation_plus_sixteen_wheels() {
        let mut rig = RowRig::new();
        assert!(matches!(
            rig.advance(),
            SkillStep::RowViewportScroll(plan)
                if plan.kind == RowViewportScrollActionKind::PreparePointer
        ));
        rig.complete();
        rig.read(0.0, 111, false);
        for wheel_index in 0..16 {
            let SkillStep::RowViewportScroll(plan) = rig.advance() else {
                panic!("wheel {wheel_index} should fit the frozen sixteen-wheel bound")
            };
            assert_eq!(plan.kind, RowViewportScrollActionKind::Wheel);
            assert_eq!(plan.primitive, Primitive::Scroll { dx: 0, dy: -120 });
            assert_eq!(rig.run.actions(), wheel_index + 2);
            assert_eq!(
                rig.run.scroll.as_ref().unwrap().scroll_actions,
                wheel_index + 1
            );
            if wheel_index < 15 {
                rig.complete();
                let observed_ms = rig.env.now_ms + 11;
                rig.read((wheel_index as f64 + 1.0) * 120.0, observed_ms, false);
            }
        }
        assert_eq!(rig.run.actions(), 17);
        assert_eq!(rig.run.scroll.as_ref().unwrap().scroll_actions, 16);
        rig.complete();
        let observed_ms = rig.env.now_ms + 11;
        rig.read(1_920.0, observed_ms, false);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::NotFound {
                observation_complete: true,
                search_complete: false,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 17);
    }

    #[test]
    fn offset_progress_and_an_off_container_duplicate_do_not_succeed() {
        let mut rig = Rig::new(0.0, 16);
        let SkillStep::Act(first) = rig.advance() else {
            panic!()
        };
        assert_eq!(first.primitive, Primitive::Scroll { dx: 0, dy: -120 });
        rig.complete();
        rig.read(Some(120.0), Some(false), false);
        assert!(matches!(rig.advance(), SkillStep::Act(_)));
        assert_eq!(rig.run.actions(), 2);
    }

    #[test]
    fn a_virtual_row_and_container_rebound_from_fresh_evidence_can_succeed() {
        let mut rig = Rig::new(0.0, 16);
        assert!(matches!(rig.advance(), SkillStep::Act(_)));
        rig.complete();
        rig.read(Some(120.0), Some(true), true);
        assert_eq!(rig.advance(), SkillStep::Done(SkillResult::Succeeded));
        assert_eq!(rig.run.actions(), 1);
        assert_eq!(
            rig.env
                .bindings
                .current(&SemanticTargetRef::new("scroll/destination").unwrap())
                .unwrap()
                .instance
                .as_str(),
            "recycled-row"
        );
    }

    #[test]
    fn each_scroll_uses_a_new_container_proof_and_source_sequence() {
        let mut rig = Rig::new(0.0, 16);
        let SkillStep::Act(first) = rig.advance() else {
            panic!()
        };
        rig.complete();
        assert!(matches!(rig.advance(), SkillStep::AwaitEvidence { .. }));
        rig.read(Some(120.0), None, true);
        let SkillStep::Act(second) = rig.advance() else {
            panic!()
        };
        assert_ne!(first.binding.binding_ref, second.binding.binding_ref);
        assert_ne!(first.binding.instance, second.binding.instance);
        assert!(second.binding.observed_ms >= rig.run.input_floor().unwrap());
    }

    #[test]
    fn missing_metrics_and_no_movement_are_unresolved() {
        for value in [None, Some(0.0)] {
            let mut rig = Rig::new(0.0, 16);
            assert!(matches!(rig.advance(), SkillStep::Act(_)));
            rig.complete();
            rig.read(value, None, false);
            assert!(matches!(
                rig.advance(),
                SkillStep::Done(SkillResult::Failed {
                    code: FailureCode::ContextUnresolved | FailureCode::EffectUnknown,
                    ..
                })
            ));
            assert_eq!(rig.run.actions(), 1);
        }
    }

    #[test]
    fn stale_evidence_cannot_start_a_scroll() {
        let mut rig = Rig::new(0.0, 16);
        rig.env.now_ms = 3000;
        assert!(matches!(rig.advance(), SkillStep::AwaitEvidence { .. }));
        assert_eq!(rig.run.actions(), 0);
    }

    #[test]
    fn incomplete_reads_and_pending_refresh_do_not_authorize_input() {
        let mut rig = Rig::new(0.0, 16);
        assert!(rig.env.state.begin_refresh().is_some());
        assert!(matches!(rig.advance(), SkillStep::AwaitEvidence { .. }));
        assert_eq!(rig.run.actions(), 0);

        let mut rig = Rig::new(0.0, 16);
        let mut snapshot = rig.template.clone();
        snapshot.source_sequence = 2;
        snapshot.snapshot_id = RequestId::new("partial-2").unwrap();
        snapshot.observed_ms = 200;
        snapshot.complete = false;
        snapshot.incomplete_reason = Some("traversal budget".into());
        rig.env.state.admit(snapshot, 200, &rig.env.pack).unwrap();
        rig.env.now_ms = 200;
        assert!(matches!(rig.advance(), SkillStep::AwaitEvidence { .. }));
        assert_eq!(rig.run.actions(), 0);
    }

    #[test]
    fn invalid_axis_metrics_do_not_authorize_input() {
        let mut rig = Rig::new(0.0, 16);
        assert!(matches!(rig.advance(), SkillStep::Act(_)));
        rig.complete();
        let mut snapshot = rig.template.clone();
        snapshot.source_sequence = 2;
        snapshot.snapshot_id = RequestId::new("invalid-metrics-2").unwrap();
        snapshot.observed_ms = 200;
        scroll_area_mut(&mut snapshot)
            .scroll
            .as_mut()
            .unwrap()
            .vertical
            .as_mut()
            .unwrap()
            .value = f64::NAN;
        assert!(rig.env.state.admit(snapshot, 200, &rig.env.pack).is_err());
        rig.env.now_ms = 200;
        assert!(matches!(rig.advance(), SkillStep::AwaitEvidence { .. }));
        assert_eq!(rig.run.actions(), 1);
    }

    #[test]
    fn direction_uses_the_declared_axis_and_a_single_bounded_scroll() {
        for (direction, expected) in [
            (ScrollDirection::Up, Primitive::Scroll { dx: 0, dy: 120 }),
            (ScrollDirection::Down, Primitive::Scroll { dx: 0, dy: -120 }),
            (ScrollDirection::Left, Primitive::Scroll { dx: 120, dy: 0 }),
            (
                ScrollDirection::Right,
                Primitive::Scroll { dx: -120, dy: 0 },
            ),
        ] {
            let mut rig = Rig::new(300.0, 16);
            rig.run.scroll.as_mut().unwrap().spec.direction = direction;
            let mut snapshot = rig.template.clone();
            snapshot.source_sequence = 2;
            snapshot.snapshot_id = RequestId::new("direction-2").unwrap();
            snapshot.observed_ms = 200;
            if matches!(direction, ScrollDirection::Left | ScrollDirection::Right) {
                let metrics = scroll_area_mut(&mut snapshot).scroll.as_mut().unwrap();
                metrics.horizontal = metrics.vertical.take();
            }
            rig.env.state.admit(snapshot, 200, &rig.env.pack).unwrap();
            rig.env.now_ms = 200;
            let SkillStep::Act(action) = rig.advance() else {
                panic!()
            };
            assert_eq!(action.primitive, expected);
            assert_eq!(rig.run.actions(), 1);
        }
    }

    #[test]
    fn an_unknown_input_can_be_verified_by_a_fresh_destination_without_more_input() {
        let mut rig = Rig::new(0.0, 16);
        assert!(matches!(rig.advance(), SkillStep::Act(_)));
        rig.run.acted(ActionOutcome::Unknown { at_ms: 110 });
        rig.read(Some(120.0), Some(true), false);
        assert_eq!(rig.advance(), SkillStep::Done(SkillResult::Succeeded));
        assert_eq!(rig.run.actions(), 1);
    }

    #[test]
    fn unknown_scroll_never_requests_another_input_even_with_offset_progress() {
        let mut rig = Rig::new(0.0, 16);
        assert!(matches!(rig.advance(), SkillStep::Act(_)));
        rig.run.acted(ActionOutcome::Unknown { at_ms: 110 });
        rig.read(Some(120.0), None, false);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::Failed {
                code: FailureCode::EffectUnknown,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 1);
    }

    #[test]
    fn a_middle_start_cannot_claim_complete_search_at_the_boundary() {
        let mut rig = Rig::new(480.0, 16);
        assert!(matches!(rig.advance(), SkillStep::Act(_)));
        rig.complete();
        rig.read(Some(600.0), None, false);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::NotFound {
                observation_complete: true,
                search_complete: false,
                ..
            })
        ));
    }

    #[test]
    fn exhausting_the_local_quota_is_not_absence_or_success() {
        let mut rig = Rig::new(0.0, 1);
        assert!(matches!(rig.advance(), SkillStep::Act(_)));
        rig.complete();
        rig.read(Some(120.0), None, false);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::Failed {
                code: FailureCode::BudgetExhausted,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 1);
    }

    #[test]
    fn actual_value_without_a_directed_bound_can_progress_but_never_prove_an_edge() {
        for min in [None, Some(0.0)] {
            let mut rig = Rig::new(0.0, 2);
            rig.read_with_range(Some(0.0), None, false, min, None);
            assert!(matches!(rig.advance(), SkillStep::Act(_)));
            rig.complete();
            // In particular, an actual value of 1.0 is not an inferred
            // normalized maximum when AXMaxValue is unavailable.
            rig.read_with_range(Some(1.0), None, false, min, None);
            assert!(matches!(rig.advance(), SkillStep::Act(_)));
            rig.complete();
            rig.read_with_range(Some(2.0), None, false, min, None);
            assert!(matches!(
                rig.advance(),
                SkillStep::Done(SkillResult::Failed {
                    code: FailureCode::BudgetExhausted,
                    ..
                })
            ));
            assert_eq!(rig.run.actions(), 2);
        }
    }

    #[test]
    fn native_preparation_moves_before_each_scroll_without_consuming_scroll_quota() {
        let mut rig = Rig::new(0.0, 2);
        rig.run = rig.run.with_scroll_pointer_preparation();
        let (x, y) = scroll_area(&rig.template).frame.center();
        let SkillStep::Act(first_move) = rig.advance() else {
            panic!()
        };
        assert_eq!(
            first_move.primitive,
            Primitive::PointerPosition {
                x: x.round() as i32,
                y: y.round() as i32
            }
        );
        assert!(!first_move.primitive.is_held_class());
        assert!(first_move.primitive.is_pointer_class());
        assert!(first_move.primitive.needs_hit_test());
        assert_eq!(rig.run.actions(), 1);
        rig.complete();
        assert!(matches!(rig.advance(), SkillStep::AwaitEvidence { .. }));
        rig.read(Some(0.0), None, true);
        let SkillStep::Act(first_scroll) = rig.advance() else {
            panic!()
        };
        assert_eq!(
            first_scroll.primitive,
            Primitive::Scroll { dx: 0, dy: -120 }
        );
        assert_ne!(
            first_move.binding.binding_ref,
            first_scroll.binding.binding_ref
        );
        assert_ne!(first_move.binding.instance, first_scroll.binding.instance);

        rig.complete();
        rig.read(Some(120.0), None, false);
        assert!(
            matches!(rig.advance(), SkillStep::Act(action) if matches!(action.primitive, Primitive::PointerPosition { .. }))
        );
        rig.complete();
        // PointerPosition needs a new source read, but does not change AXValue.
        rig.read(Some(120.0), None, false);
        assert!(
            matches!(rig.advance(), SkillStep::Act(action) if matches!(action.primitive, Primitive::Scroll { .. }))
        );
        assert_eq!(rig.run.actions(), 4);
        assert_eq!(rig.run.scroll.as_ref().unwrap().scroll_actions, 2);
        rig.complete();
        rig.read(Some(240.0), None, false);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::Failed {
                code: FailureCode::BudgetExhausted,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 4);
    }

    #[test]
    fn unknown_native_pointer_preparation_never_authorizes_a_scroll() {
        let mut rig = Rig::new(0.0, 2);
        rig.run = rig.run.with_scroll_pointer_preparation();
        assert!(
            matches!(rig.advance(), SkillStep::Act(action) if matches!(action.primitive, Primitive::PointerPosition { .. }))
        );
        rig.run.acted(ActionOutcome::Unknown { at_ms: 110 });
        rig.read(Some(0.0), None, false);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::Failed {
                code: FailureCode::EffectUnknown,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 1);
        assert_eq!(rig.run.scroll.as_ref().unwrap().scroll_actions, 0);
    }

    #[test]
    fn visible_destination_needs_no_native_pointer_preparation() {
        let mut rig = Rig::new(0.0, 2);
        rig.run = rig.run.with_scroll_pointer_preparation();
        rig.read(Some(0.0), Some(true), false);
        assert_eq!(rig.advance(), SkillStep::Done(SkillResult::AlreadyDone));
        assert_eq!(rig.run.actions(), 0);
    }

    #[test]
    fn changed_center_during_native_preparation_cannot_scroll_at_the_old_pointer() {
        let mut rig = Rig::new(0.0, 2);
        rig.run = rig.run.with_scroll_pointer_preparation();
        assert!(
            matches!(rig.advance(), SkillStep::Act(action) if matches!(action.primitive, Primitive::PointerPosition { .. }))
        );
        rig.complete();
        scroll_area_mut(&mut rig.template).frame.x += 40.0;
        rig.read(Some(0.0), None, true);
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::Failed {
                code: FailureCode::ContextUnresolved,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 1);
        assert_eq!(rig.run.scroll.as_ref().unwrap().scroll_actions, 0);
    }

    #[test]
    fn any_frame_change_during_preparation_blocks_scroll_even_at_the_same_rounded_point() {
        for resize in [true, false] {
            let mut rig = Rig::new(0.0, 2);
            rig.run = rig.run.with_scroll_pointer_preparation();
            let original = scroll_area(&rig.template).frame;
            assert!(
                matches!(rig.advance(), SkillStep::Act(action) if matches!(action.primitive, Primitive::PointerPosition { .. }))
            );
            rig.complete();
            let frame = &mut scroll_area_mut(&mut rig.template).frame;
            if resize {
                frame.width += 2.0;
                frame.height += 2.0;
                frame.x -= 1.0;
                frame.y -= 1.0;
                assert_eq!(frame.center(), original.center());
            } else {
                frame.x += 0.1;
                frame.y += 0.1;
            }
            let (old_x, old_y) = original.center();
            let (new_x, new_y) = frame.center();
            assert_eq!(
                (old_x.round() as i32, old_y.round() as i32),
                (new_x.round() as i32, new_y.round() as i32)
            );
            rig.read(Some(0.0), None, true);
            assert!(matches!(
                rig.advance(),
                SkillStep::Done(SkillResult::Failed {
                    code: FailureCode::ContextUnresolved,
                    ..
                })
            ));
            assert_eq!(rig.run.actions(), 1);
            assert_eq!(rig.run.scroll.as_ref().unwrap().scroll_actions, 0);
        }
    }

    #[test]
    fn opposite_edge_to_boundary_with_complete_reads_does_not_prove_virtual_coverage() {
        let mut rig = Rig::new(0.0, 16);
        for value in [120.0, 240.0, 360.0, 480.0, 600.0] {
            assert!(matches!(rig.advance(), SkillStep::Act(_)));
            rig.complete();
            rig.read(Some(value), None, false);
        }
        assert!(matches!(
            rig.advance(),
            SkillStep::Done(SkillResult::NotFound {
                observation_complete: true,
                search_complete: false,
                ..
            })
        ));
        assert_eq!(rig.run.actions(), 5);
    }
}
