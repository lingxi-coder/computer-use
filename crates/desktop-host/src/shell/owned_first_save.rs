//! Host carries first-save authority through Main before Device sees a submit.
use super::*;
use crate::owned_first_save_control::{self as wire, HostMessage, MainMessage};
use interaction_contracts::desktop::device::{Receipt, ReceiptStatus};
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveExecutionRequest, OwnedFirstSavePromotionCompletion,
};
use interaction_contracts::desktop::owned_registration::OwnedDocumentRegistration;
use interaction_engine::execution::{DeviceCommand, DeviceReply};
use std::collections::{BTreeMap, BTreeSet};

pub(super) struct Session {
    writer: UnixStream,
    next: u64,
    pending: Option<Pending>,
    flights: BTreeMap<String, Flight>,
    receipt_identities: BTreeMap<String, ReceiptIdentity>,
    seen: BTreeSet<String>,
    promotion: Option<Promotion>,
    failed: bool,
}
#[derive(Clone)]
struct ReceiptIdentity {
    root: interaction_contracts::desktop::ids::RootTaskId,
    attempt: String,
    epoch: u64,
}
struct Flight {
    corr: u64,
    request: Box<OwnedFirstSaveExecutionRequest>,
}
struct Promotion {
    completion: Box<OwnedFirstSavePromotionCompletion>,
    device_token: String,
    source_token: String,
    epoch: u64,
}
struct Pending {
    request_id: String,
    deadline_ms: u64,
    kind: PendingKind,
}
enum PendingKind {
    Authorize(Flight),
    Receipt { corr: u64, receipt: Box<Receipt> },
    Promote,
    Handoff,
    Revisit(Box<OwnedRevisitChallenge>),
}
impl Session {
    pub(super) fn new(stream: UnixStream, tx: Sender<Event>) -> Result<Self, String> {
        let mut reader = stream
            .try_clone()
            .map_err(|_| "first-save control unavailable")?;
        stream
            .set_write_timeout(Some(Duration::from_millis(50)))
            .map_err(|_| "first-save control unavailable")?;
        std::thread::Builder::new()
            .name("host-first-save-control".into())
            .spawn(move || {
                loop {
                    let result = wire::read_main(&mut reader);
                    let failed = result.is_err();
                    if tx.send(Event::OwnedFirstSave(result)).is_err() || failed {
                        break;
                    }
                }
            })
            .map_err(|_| "first-save control unavailable")?;
        Ok(Self {
            writer: stream,
            next: 0,
            pending: None,
            flights: BTreeMap::new(),
            receipt_identities: BTreeMap::new(),
            seen: BTreeSet::new(),
            promotion: None,
            failed: false,
        })
    }
    fn id(&mut self) -> Option<String> {
        self.next = self.next.checked_add(1)?;
        Some(format!("first-save-{}", self.next))
    }
}

/// Bound the whole private observer handshake, including partial-frame reads.
/// The shared handshake's per-read timeout is insufficient for a lifecycle
/// deadline: its peer can stall separately on HelloAck and Ready.
fn connect_observer_peer(
    path: &Path,
    token: &str,
    epoch: u64,
    clock: SharedClock,
    id: u64,
    timeout: Duration,
) -> Result<Connected, String> {
    let deadline = Instant::now()
        .checked_add(timeout)
        .ok_or("observer deadline overflow")?;
    let address = socket2::SockAddr::unix(path).map_err(|_| "observer address unavailable")?;
    let socket = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)
        .map_err(|_| "observer socket unavailable")?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("observer deadline expired".into());
    }
    // Unlike UnixStream::connect, this starts nonblocking and polls only for
    // the remaining budget, even if the listening socket backlog is full.
    socket
        .connect_timeout(&address, remaining)
        .map_err(|_| "observer socket unavailable")?;
    let stream: UnixStream = socket.into();
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("observer deadline expired".into());
    }
    stream
        .set_write_timeout(Some(remaining))
        .map_err(|_| "observer write deadline unavailable")?;
    let interrupt = stream
        .try_clone()
        .map_err(|_| "observer deadline unavailable")?;
    let (cancel, elapsed) = mpsc::channel::<()>();
    let watchdog = std::thread::Builder::new()
        .name("first-save-observer-deadline".into())
        .spawn(move || {
            if matches!(
                elapsed.recv_timeout(remaining),
                Err(RecvTimeoutError::Timeout)
            ) {
                let _ = interrupt.shutdown(std::net::Shutdown::Both);
            }
        })
        .map_err(|_| "observer deadline unavailable")?;
    let result = (|| {
        let mut conn = Connection::new(stream, "host", clock)
            .map_err(|_| "observer connection unavailable")?;
        send_hello(&mut conn, make_hello(PeerRole::Host, token, epoch, clock))
            .map_err(|_| "observer handshake unavailable")?;
        let ready = read_ready(&mut conn).map_err(|_| "observer readiness unavailable")?;
        if Instant::now() >= deadline {
            return Err("observer deadline expired".into());
        }
        Ok((
            Peer {
                id,
                link: conn.link,
            },
            ready,
            conn.reader,
        ))
    })();
    drop(cancel);
    let _ = watchdog.join();
    result
}

impl<W: Write> Shell<W> {
    pub(super) fn first_save_expected_disconnect(&self) -> bool {
        self.first_save.as_ref().is_some_and(|s| {
            !s.failed
                && s.pending.as_ref().is_some_and(|p| {
                    matches!(p.kind, PendingKind::Handoff | PendingKind::Revisit(_))
                })
        })
    }
    pub(super) fn first_save_handoff_stop(&self, message: &Message) -> bool {
        use interaction_contracts::desktop::device::{
            DeviceEventKind, ReleaseStatus, StopDisposition, StopScope, StopSource,
        };
        self.first_save_expected_disconnect()
            && matches!(message, Message::DeviceEvent(event)
                if matches!(&event.event, DeviceEventKind::Stopped { ack }
                    if ack.scope == StopScope::All
                        && ack.disposition == StopDisposition::Cancel
                        && ack.source == StopSource::Supervisor
                        && matches!(ack.cleanup, ReleaseStatus::Released | ReleaseStatus::NotNeeded)))
    }
    pub(super) fn fail_first_save(&mut self, reason: &str) {
        if let Some(session) = self.first_save.as_mut() {
            if session.failed {
                return;
            }
            session.failed = true;
            session.pending = None;
            session.flights.clear();
            if let Some(request_id) = session.id() {
                let _ = wire::write_host(
                    &mut session.writer,
                    &HostMessage::Abort {
                        version: 1,
                        request_id,
                        reason_code: "first_save_control_failed".into(),
                    },
                );
            }
        }
        // Preserve final mechanical evidence before terminalizing its Attempt,
        // including a synchronous fd3 write failure before the next loop turn.
        // Audit inputs cannot advance the reducer or dispatch any input.
        let audits: Vec<_> = self
            .queue
            .0
            .iter()
            .filter_map(|item| match item {
                ShellQueueItem::Input(Input::OwnedFirstSaveReceiptAudit {
                    root_task_id,
                    receipt,
                }) => Some(Input::OwnedFirstSaveReceiptAudit {
                    root_task_id: root_task_id.clone(),
                    receipt: receipt.clone(),
                }),
                _ => None,
            })
            .collect();
        self.queue.0.retain(|item| {
            !matches!(
                item,
                ShellQueueItem::Input(Input::OwnedFirstSaveReceiptAudit { .. })
            )
        });
        self.queue.push_front(Input::OwnedFirstSaveControlFailed {
            reason: reason.into(),
        });
        for audit in audits.into_iter().rev() {
            self.queue.push_front(audit);
        }
    }
    pub(super) fn check_first_save_timeout(&mut self) {
        if self.first_save.as_ref().is_some_and(|s| {
            !s.failed
                && s.pending
                    .as_ref()
                    .is_some_and(|p| self.clock.now_ms() >= p.deadline_ms)
        }) {
            self.fail_first_save("private first-save control timed out");
        }
    }
    fn first_save_send(&mut self, message: HostMessage, pending: Pending) -> bool {
        let Some(session) = self.first_save.as_mut() else {
            self.fail_first_save("first-save Main authorization is unavailable");
            return false;
        };
        if session.failed
            || session.pending.is_some()
            || session.seen.len() >= 1024
            || !session.seen.insert(pending.request_id.clone())
            || wire::write_host(&mut session.writer, &message).is_err()
        {
            self.fail_first_save("first-save Main authorization could not be delivered");
            return false;
        }
        session.pending = Some(pending);
        true
    }
    pub(super) fn authorize_first_save(
        &mut self,
        corr: u64,
        request: Box<OwnedFirstSaveExecutionRequest>,
    ) {
        let now = self.clock.now_ms();
        let authorized = self
            .config
            .owned_first_save_bootstrap
            .as_deref()
            .is_some_and(|bootstrap| {
                bootstrap
                    .authorization(&request.grant)
                    .is_ok_and(|auth| request.validate_for_authorization(&auth).is_ok())
            })
            && self.engine.view().is_some_and(|view| {
                view.root_task_id == request.grant.scope.root_task_id
                    && view.task_revision == request.grant.scope.task_revision
                    && view.root_epoch == request.grant.scope.root_epoch
            })
            && request.grant.validate_at(now).is_ok();
        if !authorized {
            self.fail_first_save("stage differs from the active Main-owned first-save run");
            return;
        }
        let Some(id) = self.first_save.as_mut().and_then(Session::id) else {
            self.fail_first_save("first-save Main authorization is unavailable");
            return;
        };
        let deadline_ms = request.grant.expires_ms.min(now.saturating_add(500));
        self.first_save_send(
            HostMessage::Authorize {
                version: 1,
                request_id: id.clone(),
                request: request.clone(),
            },
            Pending {
                request_id: id,
                deadline_ms,
                kind: PendingKind::Authorize(Flight { corr, request }),
            },
        );
    }
    pub(super) fn first_save_receipt(&mut self, receipt: &Receipt) -> bool {
        let Some(session) = self.first_save.as_mut() else {
            return false;
        };
        let Some(identity) = session.receipt_identities.get(&receipt.intent_id).cloned() else {
            return false;
        };
        if receipt.attempt_id.as_deref() != Some(identity.attempt.as_str())
            || receipt.session_epoch != identity.epoch
        {
            self.fail_first_save("first-save receipt differs from its dispatched identity");
            return true;
        }
        if matches!(
            receipt.status,
            ReceiptStatus::Accepted | ReceiptStatus::Running
        ) {
            return true;
        }
        self.queue.push_back(Input::OwnedFirstSaveReceiptAudit {
            root_task_id: identity.root,
            receipt: Box::new(receipt.clone()),
        });
        // A late final receipt remains a fact after Stop/timeout. Its bounded
        // identity tombstone authorizes auditing only, never Main approval or
        // another reducer transition.
        let Some(flight) = session.flights.remove(&receipt.intent_id) else {
            return true;
        };
        if session.failed {
            return true;
        }
        let Some(id) = session.id() else {
            self.fail_first_save("first-save correlation overflow");
            return true;
        };
        let intent_id = receipt.intent_id.clone();
        self.first_save_send(
            HostMessage::Receipt {
                version: 1,
                request_id: id.clone(),
                intent_id,
                receipt: Box::new(receipt.clone()),
            },
            Pending {
                request_id: id,
                deadline_ms: self.clock.now_ms().saturating_add(500),
                kind: PendingKind::Receipt {
                    corr: flight.corr,
                    receipt: Box::new(receipt.clone()),
                },
            },
        );
        true
    }
    pub(super) fn promote_first_save(
        &mut self,
        challenge: Box<
            interaction_contracts::desktop::owned_first_save::OwnedFirstSavePromotionChallenge,
        >,
    ) {
        let now = self.clock.now_ms();
        if challenge.validate_at(now).is_err() {
            self.fail_first_save("first-save promotion proof expired");
            return;
        }
        let Some(id) = self.first_save.as_mut().and_then(Session::id) else {
            self.fail_first_save("first-save control unavailable");
            return;
        };
        let deadline_ms = challenge.expires_ms.min(now.saturating_add(2000));
        self.first_save_send(
            HostMessage::Promote {
                version: 1,
                request_id: id.clone(),
                challenge,
            },
            Pending {
                request_id: id,
                deadline_ms,
                kind: PendingKind::Promote,
            },
        );
    }
    pub(super) fn handoff_first_save(&mut self, registration: Box<OwnedDocumentRegistration>) {
        let valid = self
            .first_save
            .as_ref()
            .and_then(|s| s.promotion.as_ref())
            .is_some_and(|p| p.completion.registration == registration);
        if !valid {
            self.fail_first_save("first-save watch handoff has no verified registration");
            return;
        }
        let Some(id) = self.first_save.as_mut().and_then(Session::id) else {
            self.fail_first_save("first-save control unavailable");
            return;
        };
        self.first_save_send(
            HostMessage::WatchHandoff {
                version: 1,
                request_id: id.clone(),
            },
            Pending {
                request_id: id,
                deadline_ms: self.clock.now_ms().saturating_add(5000),
                kind: PendingKind::Handoff,
            },
        );
    }
    pub(super) fn revisit_first_save(&mut self, challenge: Box<OwnedRevisitChallenge>) {
        let now = self.clock.now_ms();
        let valid = challenge.version == 1
            && is_canonical_transition_id(&challenge.transition_id)
            && challenge.old_device_session_epoch == self.config.device_epoch
            && self.config.device_epoch.checked_add(1)
                == Some(challenge.expected_device_session_epoch)
            && challenge.deadline_ms > now
            && challenge.deadline_ms <= now.saturating_add(30_000)
            && self
                .config
                .owned_document_registration
                .as_ref()
                .is_some_and(|registration| {
                    registration.registration_id == challenge.old_registration_id
                        && registration.document_sha256 == challenge.expected_sha256
                })
            && self.engine.view().is_some_and(|view| {
                view.root_task_id == challenge.root_task_id
                    && view.task_revision == challenge.task_revision
                    && view.root_epoch == challenge.root_epoch
            });
        if !valid {
            self.fail_first_save("first-save revisit differs from the retained frozen Root");
            return;
        }
        let Some(id) = self.first_save.as_mut().and_then(Session::id) else {
            self.fail_first_save("first-save revisit control unavailable");
            return;
        };
        self.first_save_send(
            HostMessage::Revisit {
                version: 1,
                request_id: id.clone(),
                challenge: challenge.clone(),
            },
            Pending {
                request_id: id,
                deadline_ms: challenge.deadline_ms,
                kind: PendingKind::Revisit(challenge),
            },
        );
    }
    pub(super) fn first_save_main(&mut self, result: Result<MainMessage, String>) {
        let Ok(reply) = result else {
            self.fail_first_save("private first-save channel closed");
            return;
        };
        let Some(session) = self.first_save.as_mut() else {
            return;
        };
        if session.failed {
            return;
        }
        let Some(pending) = session.pending.take() else {
            self.fail_first_save("unsolicited first-save Main response");
            return;
        };
        if pending.request_id != reply.request_id() || self.clock.now_ms() >= pending.deadline_ms {
            self.fail_first_save("stale or mismatched first-save Main response");
            return;
        }
        match (pending.kind, reply) {
            (PendingKind::Authorize(flight), MainMessage::Authorized { accepted: true, .. }) => {
                if flight
                    .request
                    .grant
                    .validate_at(self.clock.now_ms())
                    .is_err()
                {
                    self.fail_first_save("first-save stage expired during Main authorization");
                    return;
                }
                let identity = ReceiptIdentity {
                    root: flight.request.grant.scope.root_task_id.clone(),
                    attempt: flight.request.grant.scope.attempt_id.to_string(),
                    epoch: flight.request.grant.scope.session_epoch,
                };
                let intent_id = flight.request.intent.intent_id.clone();
                if self.first_save.as_ref().is_none_or(|session| {
                    session.receipt_identities.len() >= 5
                        || session.receipt_identities.contains_key(&intent_id)
                }) {
                    self.fail_first_save(
                        "first-save dispatched identity was replayed or exceeded its fixed stages",
                    );
                    return;
                }
                let command = DeviceCommand::OwnedFirstSave(flight.request.clone());
                let corr = flight.corr;
                let Some(peer) = self.device.as_mut() else {
                    self.fail_first_save("first-save Device unavailable");
                    return;
                };
                match peer.link.send(command_message(command.clone())) {
                    Ok(id) => {
                        self.bridge.sent(&id, corr, &command);
                        let session = self.first_save.as_mut().unwrap();
                        session
                            .receipt_identities
                            .insert(intent_id.clone(), identity);
                        session.flights.insert(intent_id, flight);
                    }
                    Err(_) => self.fail_first_save("first-save Device write failed"),
                }
            }
            (
                PendingKind::Receipt { corr, receipt },
                MainMessage::ReceiptAccepted { accepted: true, .. },
            ) => {
                self.queue.push_back(Input::Device {
                    corr,
                    reply: DeviceReply::Receipt(Some(receipt)),
                });
            }
            (
                PendingKind::Promote,
                MainMessage::Promoted {
                    completion,
                    new_device_token,
                    new_source_token,
                    ..
                },
            ) => {
                if new_device_token == self.config.device_token
                    || new_device_token == self.config.source_token
                    || new_source_token == self.config.source_token
                    || new_source_token == self.config.device_token
                {
                    self.fail_first_save("first-save handoff reused a peer token");
                    return;
                }
                let Some(epoch) = self.config.device_epoch.checked_add(1) else {
                    self.fail_first_save("first-save handoff epoch overflow");
                    return;
                };
                self.first_save.as_mut().unwrap().promotion = Some(Promotion {
                    completion: completion.clone(),
                    device_token: new_device_token,
                    source_token: new_source_token,
                    epoch,
                });
                let now_unix_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()
                    .and_then(|duration| u64::try_from(duration.as_millis()).ok());
                let Some(now_unix_ms) = now_unix_ms else {
                    self.fail_first_save("first-save registration wall clock unavailable");
                    return;
                };
                self.queue
                    .push_back(Input::OwnedFirstSavePromotionCompletion {
                        completion,
                        now_unix_ms,
                    });
            }
            (PendingKind::Handoff, MainMessage::WatchReady { accepted: true, .. }) => {
                self.connect_first_save_handoff()
            }
            (
                PendingKind::Revisit(challenge),
                MainMessage::Revisited {
                    completion,
                    new_device_token,
                    new_source_token,
                    ..
                },
            ) => {
                let valid = completion.version == 1
                    && completion.transition_id == challenge.transition_id
                    && completion.root_task_id == challenge.root_task_id
                    && completion.task_revision == challenge.task_revision
                    && completion.root_epoch == challenge.root_epoch
                    && completion.new_device_session_epoch == challenge.expected_device_session_epoch
                    && completion.clock_domain == challenge.clock_domain
                    && completion.reopen_boundary_ms > challenge.save_span.to_ms
                    && completion.reopen_boundary_ms <= self.clock.now_ms()
                    && self.config.owned_document_registration.as_ref().is_some_and(|registration| {
                        registration.registration_id == challenge.old_registration_id
                            && completion.new_registration.registration_id != registration.registration_id
                            && completion.new_registration.process_identity() != registration.process_identity()
                            && completion.new_registration.validate_identity().is_ok()
                            && interaction_engine::engine::owned_revisit::valid_file_lineage_for_host(
                                registration, &completion, &challenge).is_ok()
                    })
                    && self.engine.view().is_some_and(|view| {
                        view.root_task_id == challenge.root_task_id
                            && view.task_revision == challenge.task_revision
                            && view.root_epoch == challenge.root_epoch
                    })
                    && new_device_token != self.config.device_token
                    && new_device_token != self.config.source_token
                    && new_source_token != self.config.device_token
                    && new_source_token != self.config.source_token;
                if !valid {
                    self.fail_first_save(
                        "reopened document did not match the private frozen transition",
                    );
                    return;
                }
                let Some(manifest) = self.connect_first_save_observers(
                    Box::new(completion.new_registration.clone()),
                    completion.new_device_session_epoch,
                    new_device_token,
                    new_source_token,
                    Some(challenge.deadline_ms),
                ) else {
                    return;
                };
                self.queue.push_front(Input::OwnedFirstSaveRevisitReady {
                    completion,
                    manifest: Box::new(manifest),
                });
            }
            _ => self.fail_first_save(
                "Main rejected first-save authority or returned an out-of-order response",
            ),
        }
    }
    fn connect_first_save_handoff(&mut self) {
        let Some(p) = self.first_save.as_mut().and_then(|s| s.promotion.take()) else {
            self.fail_first_save("first-save handoff is missing");
            return;
        };
        if let Some(manifest) = self.connect_first_save_observers(
            p.completion.registration.clone(),
            p.epoch,
            p.device_token,
            p.source_token,
            None,
        ) {
            self.queue
                .push_front(Input::OwnedFirstSaveHandoffReady(Box::new(manifest)));
        }
    }
    fn connect_first_save_observers(
        &mut self,
        registration: Box<OwnedDocumentRegistration>,
        epoch: u64,
        device_token: String,
        source_token: String,
        deadline_ms: Option<u64>,
    ) -> Option<interaction_contracts::desktop::device::CapabilityManifest> {
        let Some(device_id) = self.next_conn.checked_add(1) else {
            self.fail_first_save("first-save peer identity overflow");
            return None;
        };
        let Some(source_id) = device_id.checked_add(1) else {
            self.fail_first_save("first-save peer identity overflow");
            return None;
        };
        let timeout = |now: u64| {
            deadline_ms.map_or(OWNED_REVISIT_CONNECT_TIMEOUT, |deadline| {
                OWNED_REVISIT_CONNECT_TIMEOUT
                    .min(Duration::from_millis(deadline.saturating_sub(now)))
            })
        };
        if deadline_ms.is_some_and(|deadline| self.clock.now_ms() >= deadline) {
            self.fail_first_save("first-save observer connection deadline expired");
            return None;
        }
        let device = connect_observer_peer(
            &self.config.device_socket(),
            &device_token,
            epoch,
            self.clock,
            device_id,
            timeout(self.clock.now_ms()),
        );
        let Ok((device_peer, ready, device_reader)) = device else {
            self.fail_first_save("new first-save Device unavailable");
            return None;
        };
        let Some(manifest) = ready.capabilities.filter(|m| {
            ready.role == PeerRole::Device
                && m.validate().is_ok()
                && m.backend == BackendKind::Macos
                && m.input == CapabilityState::Unavailable
                && m.human_input == CapabilityState::Unavailable
                && m.hit_test == CapabilityState::Unavailable
                && m.identity.session_epoch == epoch
                && m.identity.surface.epoch == epoch
                && m.execution_domain
                    == interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
                && m.max_uninterruptible_ms == 0
        }) else {
            self.fail_first_save("new first-save Device is not observe-only");
            return None;
        };
        if deadline_ms.is_some_and(|deadline| self.clock.now_ms() >= deadline) {
            self.fail_first_save("first-save observer connection deadline expired");
            return None;
        }
        let source = connect_observer_peer(
            &self.config.source_socket(),
            &source_token,
            epoch,
            self.clock,
            source_id,
            timeout(self.clock.now_ms()),
        );
        let Ok((source_peer, source_ready, source_reader)) = source else {
            self.fail_first_save("new first-save Source unavailable");
            return None;
        };
        if source_ready.role != PeerRole::Source
            || deadline_ms.is_some_and(|deadline| self.clock.now_ms() >= deadline)
        {
            self.fail_first_save("first-save handoff peer is not Source");
            return None;
        }
        self.bridge.forget_all();
        if let Some(session) = self.first_save.as_mut() {
            session.receipt_identities.clear();
        }
        self.source_refresh.clear();
        self.source_capture.clear();
        self.device = Some(device_peer);
        self.source = Some(source_peer);
        self.next_conn = source_id;
        self.config.device_epoch = epoch;
        self.config.device_token = device_token;
        self.config.source_token = source_token;
        self.config.owned_document_registration = Some(registration);
        self.config.owned_untitled_document_registration = None;
        self.config.owned_first_save_bootstrap = None;
        self.config.allow_owned_document_save = false;
        spawn_reader(
            "host-device",
            device_reader,
            self.tx.clone(),
            move |event| Event::Device(device_id, event),
        );
        spawn_reader(
            "host-source",
            source_reader,
            self.tx.clone(),
            move |event| Event::Source(source_id, event),
        );
        Some(manifest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saturated_observer_socket_backlog_cannot_block_the_lifecycle_deadline() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("peer");
        let address = socket2::SockAddr::unix(&path).unwrap();
        let listener =
            socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None).unwrap();
        listener.bind(&address).unwrap();
        listener.listen(1).unwrap();
        let mut pending = Vec::new();
        for _ in 0..64 {
            let client =
                socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None).unwrap();
            client.set_nonblocking(true).unwrap();
            let _ = client.connect(&address);
            pending.push(client);
        }
        let began = Instant::now();
        let result = connect_observer_peer(
            &path,
            &"a".repeat(64),
            3,
            SharedClock::starting_now(),
            1,
            Duration::from_millis(100),
        );
        assert!(result.is_err());
        assert!(began.elapsed() < Duration::from_secs(1));
        drop(pending);
    }

    #[test]
    fn whole_observer_handshake_deadline_interrupts_hello_ready_and_partial_frames() {
        for phase in 0..3 {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("peer");
            let listener = socket::listen(&path).unwrap();
            let clock = SharedClock::starting_now();
            let (release, hold) = mpsc::channel::<()>();
            let peer = std::thread::spawn(move || {
                let (stream, _) = listener.accept().unwrap();
                let mut conn = Connection::new(stream, "device", clock).unwrap();
                if phase > 0 {
                    let Some(hello) = conn.reader.read_next().unwrap() else {
                        return;
                    };
                    conn.link
                        .reply(
                            &hello.message_id,
                            Message::HelloAck(
                                interaction_contracts::desktop::handshake::HelloAck {
                                    negotiated_version:
                                        interaction_contracts::desktop::PROTOCOL_VERSION,
                                    role: PeerRole::Host,
                                    session_epoch: 3,
                                },
                            ),
                        )
                        .unwrap();
                    if phase == 2 {
                        let mut raw = conn.link.get_ref().try_clone().unwrap();
                        raw.write_all(&[0, 0]).unwrap();
                    }
                }
                let _ = hold.recv_timeout(Duration::from_secs(2));
            });
            let began = Instant::now();
            let result = connect_observer_peer(
                &path,
                &"a".repeat(64),
                3,
                clock,
                1,
                Duration::from_millis(100),
            );
            let duration = began.elapsed();
            let _ = release.send(());
            peer.join().unwrap();
            assert!(
                result.is_err(),
                "phase {phase} must not become an admitted peer"
            );
            assert!(
                duration < Duration::from_secs(1),
                "phase {phase} exceeded the bounded handshake: {duration:?}"
            );
        }
    }

    fn shell_with_control() -> (Shell<Vec<u8>>, UnixStream) {
        let (mut shell, _) = super::super::model_tests::shell(false);
        let (host, main) = UnixStream::pair().unwrap();
        shell.first_save = Some(Session::new(host, shell.tx.clone()).unwrap());
        (shell, main)
    }

    fn expect_reply(shell: &mut Shell<Vec<u8>>, id: &str, kind: PendingKind) {
        shell.first_save.as_mut().unwrap().pending = Some(Pending {
            request_id: id.into(),
            deadline_ms: shell.clock.now_ms().saturating_add(1000),
            kind,
        });
    }

    #[test]
    fn mismatched_or_out_of_order_main_reply_permanently_fails_without_dispatch() {
        for mismatched in [true, false] {
            let (mut shell, _main) = shell_with_control();
            expect_reply(&mut shell, "expected", PendingKind::Promote);
            shell.first_save_main(Ok(MainMessage::Authorized {
                version: 1,
                request_id: if mismatched { "other" } else { "expected" }.into(),
                accepted: true,
            }));
            assert!(shell.first_save.as_ref().unwrap().failed);
            assert!(matches!(
                shell.queue.front(),
                Some(Input::OwnedFirstSaveControlFailed { .. })
            ));
            assert_eq!(shell.bridge.pending(), 0);
            let failures = shell.queue.iter().count();
            shell.first_save_main(Ok(MainMessage::WatchReady {
                version: 1,
                request_id: "expected".into(),
                accepted: true,
            }));
            assert_eq!(shell.queue.iter().count(), failures);
        }
    }

    #[test]
    fn timeout_and_stop_remove_pending_authority_and_never_accept_late_reply() {
        for timeout in [true, false] {
            let (mut shell, _main) = shell_with_control();
            expect_reply(&mut shell, "expected", PendingKind::Promote);
            if timeout {
                shell
                    .first_save
                    .as_mut()
                    .unwrap()
                    .pending
                    .as_mut()
                    .unwrap()
                    .deadline_ms = 0;
                shell.check_first_save_timeout();
            } else {
                shell.fail_first_save("operator stopped first-save");
            }
            assert!(shell.first_save.as_ref().unwrap().failed);
            assert!(shell.first_save.as_ref().unwrap().pending.is_none());
            shell.first_save_main(Ok(MainMessage::WatchReady {
                version: 1,
                request_id: "expected".into(),
                accepted: true,
            }));
            assert_eq!(shell.queue.iter().count(), 1);
            assert!(!shell.first_save_expected_disconnect());
        }
    }

    #[test]
    fn reopen_timeout_retires_expected_disconnect_and_late_main_cannot_restore_it() {
        let (mut shell, _main) = shell_with_control();
        let challenge = Box::new(OwnedRevisitChallenge {
            version: 1,
            transition_id: "11111111-1111-4111-8111-111111111111".into(),
            root_task_id: interaction_contracts::desktop::ids::RootTaskId::new("root-1").unwrap(),
            task_revision: 1,
            root_epoch: 1,
            old_registration_id: "22222222-2222-4222-8222-222222222222".into(),
            save_attempt_id: interaction_contracts::desktop::ids::AttemptId::new("att-1").unwrap(),
            save_intent_id: "intent-1".into(),
            save_span: interaction_contracts::desktop::verification::TimeSpan {
                from_ms: 10,
                to_ms: 11,
            },
            expected_sha256: "a".repeat(64),
            expected_byte_length: 3,
            old_device_session_epoch: 2,
            expected_device_session_epoch: 3,
            old_source_namespace: "saved-source".into(),
            clock_domain: "macos/1/monotonic".into(),
            deadline_ms: 1000,
        });
        expect_reply(&mut shell, "revisit", PendingKind::Revisit(challenge));
        assert!(shell.first_save_expected_disconnect());
        shell
            .first_save
            .as_mut()
            .unwrap()
            .pending
            .as_mut()
            .unwrap()
            .deadline_ms = 0;
        shell.check_first_save_timeout();
        assert!(!shell.first_save_expected_disconnect());
        assert!(shell.first_save.as_ref().unwrap().failed);
        let queued = shell.queue.iter().count();
        shell.first_save_main(Ok(MainMessage::WatchReady {
            version: 1,
            request_id: "revisit".into(),
            accepted: true,
        }));
        assert_eq!(shell.queue.iter().count(), queued);
        assert!(
            !shell
                .queue
                .iter()
                .any(|item| matches!(item, Input::OwnedFirstSaveRevisitReady { .. }))
        );
    }

    #[test]
    fn real_final_receipt_reaches_engine_only_after_matching_main_ack() {
        let (mut shell, _main) = shell_with_control();
        let receipt = Box::new(Receipt {
            intent_id: "real-intent".into(),
            attempt_id: Some("attempt".into()),
            session_epoch: 1,
            status: ReceiptStatus::Completed,
            reason_code: None,
            reason: None,
            submitted: vec![],
            release_status: interaction_contracts::desktop::device::ReleaseStatus::NotNeeded,
            command_end_ms: Some(12),
            input_end_ms: Some(11),
            at_ms: 13,
        });
        expect_reply(
            &mut shell,
            "receipt",
            PendingKind::Receipt {
                corr: 72,
                receipt: receipt.clone(),
            },
        );
        assert!(shell.queue.is_empty());
        shell.first_save_main(Ok(MainMessage::ReceiptAccepted {
            version: 1,
            request_id: "receipt".into(),
            accepted: true,
        }));
        assert!(matches!(shell.queue.front(), Some(Input::Device {
            corr: 72, reply: DeviceReply::Receipt(Some(actual))
        }) if actual == &receipt));
        shell.first_save_main(Ok(MainMessage::ReceiptAccepted {
            version: 1,
            request_id: "receipt".into(),
            accepted: true,
        }));
        assert!(shell.first_save.as_ref().unwrap().failed);
        assert_eq!(
            shell
                .queue
                .iter()
                .filter(|input| matches!(input, Input::Device { .. }))
                .count(),
            1
        );
    }

    #[test]
    fn handoff_never_swallows_operator_human_or_unconfirmed_stop() {
        use interaction_contracts::desktop::device::{
            DeviceEvent, DeviceEventKind, ReleaseStatus, StopAck, StopDisposition, StopScope,
            StopSource,
        };
        let (mut shell, _main) = shell_with_control();
        let stop = |source, cleanup| {
            Message::DeviceEvent(DeviceEvent {
                seq: 1,
                at_ms: 10,
                event: DeviceEventKind::Stopped {
                    ack: StopAck {
                        stop_seq: 1,
                        stop_floor: 1,
                        scope: StopScope::All,
                        disposition: StopDisposition::Cancel,
                        source,
                        revoked_permits: 0,
                        cleanup,
                        at_ms: 10,
                    },
                },
            })
        };
        assert!(
            !shell.first_save_handoff_stop(&stop(StopSource::Supervisor, ReleaseStatus::Released))
        );
        expect_reply(&mut shell, "handoff", PendingKind::Handoff);
        assert!(
            shell.first_save_handoff_stop(&stop(StopSource::Supervisor, ReleaseStatus::Released))
        );
        for source in [
            StopSource::OperatorButton,
            StopSource::HumanInput,
            StopSource::HostLeaseLost,
            StopSource::GlobalHotkey,
        ] {
            assert!(!shell.first_save_handoff_stop(&stop(source, ReleaseStatus::Released)));
        }
        for cleanup in [
            ReleaseStatus::Unknown,
            ReleaseStatus::Failed,
            ReleaseStatus::Held,
        ] {
            assert!(!shell.first_save_handoff_stop(&stop(StopSource::Supervisor, cleanup)));
        }
        shell.fail_first_save("operator stopped handoff");
        assert!(
            !shell.first_save_handoff_stop(&stop(StopSource::Supervisor, ReleaseStatus::Released))
        );
    }

    #[test]
    fn synchronous_control_failure_keeps_receipt_audit_before_terminal_failure() {
        let (mut shell, _main) = shell_with_control();
        let receipt = Box::new(Receipt {
            intent_id: "committed".into(),
            attempt_id: Some("attempt".into()),
            session_epoch: 1,
            status: ReceiptStatus::Unknown,
            reason_code: None,
            reason: None,
            submitted: vec![],
            release_status: interaction_contracts::desktop::device::ReleaseStatus::NotNeeded,
            command_end_ms: Some(12),
            input_end_ms: None,
            at_ms: 13,
        });
        shell.queue.push_back(Input::Tick);
        shell.queue.push_back(Input::OwnedFirstSaveReceiptAudit {
            root_task_id: interaction_contracts::desktop::ids::RootTaskId::new("root").unwrap(),
            receipt: receipt.clone(),
        });
        shell.fail_first_save("private write failed");
        assert!(
            matches!(shell.queue.pop_front(), Some(ShellQueueItem::Input(
            Input::OwnedFirstSaveReceiptAudit { receipt: actual, .. }
        )) if actual == receipt)
        );
        assert!(matches!(
            shell.queue.pop_front(),
            Some(ShellQueueItem::Input(
                Input::OwnedFirstSaveControlFailed { .. }
            ))
        ));
        assert!(matches!(
            shell.queue.pop_front(),
            Some(ShellQueueItem::Input(Input::Tick))
        ));
    }

    #[test]
    fn late_final_receipt_after_stop_is_audit_only_and_keeps_no_private_flight() {
        let (mut shell, _main) = shell_with_control();
        shell
            .first_save
            .as_mut()
            .unwrap()
            .receipt_identities
            .insert(
                "late".into(),
                ReceiptIdentity {
                    root: interaction_contracts::desktop::ids::RootTaskId::new("root").unwrap(),
                    attempt: "attempt".into(),
                    epoch: 7,
                },
            );
        shell.fail_first_save("operator stopped");
        let receipt = Receipt {
            intent_id: "late".into(),
            attempt_id: Some("attempt".into()),
            session_epoch: 7,
            status: ReceiptStatus::Unknown,
            reason_code: None,
            reason: None,
            submitted: vec![],
            release_status: interaction_contracts::desktop::device::ReleaseStatus::NotNeeded,
            command_end_ms: Some(12),
            input_end_ms: None,
            at_ms: 13,
        };
        assert!(shell.first_save_receipt(&receipt));
        let session = shell.first_save.as_ref().unwrap();
        assert!(session.failed && session.pending.is_none() && session.flights.is_empty());
        assert_eq!(shell.queue.iter().filter(|input| matches!(input,
            Input::OwnedFirstSaveReceiptAudit { receipt: actual, .. } if actual.as_ref() == &receipt)).count(), 1);
        assert!(
            !shell
                .queue
                .iter()
                .any(|input| matches!(input, Input::Device { .. }))
        );
        let mut wrong = receipt;
        wrong.session_epoch = 8;
        assert!(shell.first_save_receipt(&wrong));
        assert_eq!(
            shell
                .queue
                .iter()
                .filter(|input| matches!(input, Input::OwnedFirstSaveReceiptAudit { .. }))
                .count(),
            1
        );
    }

    #[test]
    fn only_a_live_pending_handoff_suppresses_expected_peer_disconnects() {
        let (mut shell, _main) = shell_with_control();
        assert!(!shell.first_save_expected_disconnect());
        expect_reply(&mut shell, "handoff", PendingKind::Handoff);
        assert!(shell.first_save_expected_disconnect());
        shell.fail_first_save("handoff stopped");
        assert!(!shell.first_save_expected_disconnect());
    }
}
