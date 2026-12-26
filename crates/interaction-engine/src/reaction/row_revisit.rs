//! Typed plans for the fixed LIST-01 page-radio transition.

use interaction_contracts::desktop::binding::RowRevisitNavigationBindingScope;
use interaction_contracts::desktop::primitive::{AxActionKind, Primitive};
use interaction_contracts::desktop::row_revisit::RowRevisitNavigationProof;

/// A one-Press plan made from an exact, current LIST-01 Source projection.
/// It cannot be converted into a generic `ActionPlan` or `Binding`.
#[derive(Debug, Clone, PartialEq)]
pub struct RowRevisitNavigationActionPlan {
    pub proof: RowRevisitNavigationProof,
    pub binding_scope: RowRevisitNavigationBindingScope,
}

impl RowRevisitNavigationActionPlan {
    pub fn new(proof: RowRevisitNavigationProof) -> Result<Self, String> {
        let binding_scope = RowRevisitNavigationBindingScope::from_navigation_proof(&proof)?;
        Ok(Self {
            proof,
            binding_scope,
        })
    }

    /// The Device purpose permits this exact single accessibility press only.
    pub fn primitive(&self) -> Primitive {
        Primitive::AxAction {
            action: AxActionKind::Press,
        }
    }
}
