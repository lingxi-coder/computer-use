//! Closed five-slot capabilities for the active test domain.
use interaction_contracts::desktop::device::{CapabilityState, ExecutionDomainCapability};
use interaction_contracts::desktop::domain::{DomainAction, ExecutionDomain};

pub fn domain_capabilities_for_test_profile(
    active_domain: ExecutionDomain,
) -> Vec<ExecutionDomainCapability> {
    ExecutionDomain::ALL
        .into_iter()
        .map(|domain| {
            let actions = if domain == active_domain {
                match domain {
                    ExecutionDomain::ForegroundNative => vec![
                        DomainAction::NativePointer,
                        DomainAction::NativeKeyboard,
                        DomainAction::NativeScroll,
                        DomainAction::WindowActivation,
                        DomainAction::ForegroundAx,
                    ],
                    ExecutionDomain::BackgroundAx => vec![DomainAction::BackgroundAxPress],
                    ExecutionDomain::Simulated => vec![DomainAction::SimulatedAction],
                    ExecutionDomain::HeadlessBrowser | ExecutionDomain::AppIntegration => vec![],
                }
            } else {
                vec![]
            };
            ExecutionDomainCapability {
                domain,
                state: if actions.is_empty() {
                    CapabilityState::Unavailable
                } else {
                    CapabilityState::Available
                },
                actions,
            }
        })
        .collect()
}
