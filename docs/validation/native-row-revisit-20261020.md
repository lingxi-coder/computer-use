# Native LIST-01 and local integration checkpoint

This is implementation evidence, not an MVP or business-suite acceptance receipt.
The original 100 fixture + 20 TextEdit denominator and design §26/§28 gates remain open.
The user deferred further native desktop tests after diagnostic 08; local implementation continues.

## LIST-01

The dedicated Home/Away navigation path now carries a bounded same-read direct-child census from native Source through the binding compiler, Engine, Core and Device. Away does not require the Home table to exist. Generic partial observations do not gain input authority.

Return requires this Attempt's known submitted Completed Away receipt, a strictly later Source read after actual input end, and unchanged process, AX session, window and identity boundary. Unknown receipts are not replayed. Completion still requires a fresh Home selected-row binding. The compiler deliberately issues a read-scoped proof even when Source independently reports notification-covered object continuity. Device independently reads the current AX children before AXPress.

Related local evidence in `artifacts/task-platform-mvp-20261017/`:

- `row-modal-contract-full-tests01`: 254 passed, 2 export tests ignored, 14.786 seconds.
- `row-contract-device-tests05`: dedicated contract/Device tests passed, 19.314 seconds. The separate full contract run includes the notification-covered compiler regression.
- `row-modal-core-full-tests02`: 163 tests across unit/integration segments passed, 19.249 seconds; includes the seven row-revisit tests and reconnect replay regression.
- `source-row-full-tests01`: 112 Source tests passed, 29.272 seconds.
- `source-row-baseline-selftest01`: 316 native Source checks passed, 0.651 seconds.
- `native-device-row-modal-build18` and `native-device-row-modal-selftest03`: native build passed; 1,542 checks passed in 1.760 seconds.
- `row-main-tests02`: 93 desktop tests passed, 8.058 seconds; `row-main-typecheck02` and `row-main-build02` passed.

Failures and their original logs are retained. Earlier focused runs exposed a compiler/Device continuity mismatch, omitted strict compact-proof decoder branches, English witness-label normalization mismatch and outdated test fixtures; they were fixed without relaxing production checks.

The frozen LIST-01 Revisit step can now enter from its exact fresh partial Home census. Read-only Source recovery and the execution gate are separate, so invalidation can revoke old bindings/permits before current scoped evidence reopens the wait. This does not grant a generic partial-tree input path. Scope, active Root revision/epoch, cancellation, Stop, freshness and native frame lease remain checked.

- `row-revisit-engine-lifecycle-tests10`: both Engine lifecycle regressions passed in 13.058 seconds. The roundtrip uses one Attempt and two different typed navigation intents, then binds the selected row from a strictly newer Home read. An Unknown Away receipt produces no replay or Home navigation.
- `row-modal-engine-full-tests03`: all 590 Engine library tests passed, 15.501 seconds. Final Source/Device/Host/Engine all-target strict Clippy passed (`row-untitled-visual-final-clippy02`, 17.109 seconds). The first final Clippy run identified the Host queue’s large inline admission command; boxing that internal field preserves ordering and command contents.
- Independent review of the final scoped entry/recovery gate found no actionable authority bypass. Actual dispatch still rederives same-read proof; expiry is checked before dispatch, and boundary changes invalidate cached bindings and permits before restoration.
- Failed lifecycle runs 01–09 remain available. They exposed the entry-gate liveness issue and test-fixture problems: a mismatched native frame requirement, replayed warm-frame identity, an omitted Host decision Tick, and an assertion that accidentally counted the initial submitted intent as a replay. Production deadlines and replay checks were retained.

## Actual desktop diagnostic

`native-list01-baseline-activation08` used pinned prebuilt binaries. Cancel/Allow consent and authorized input availability were observed. The prior `prepared stream AX privacy baseline unavailable` error did not recur in this run. This does not establish general startup reliability.

The task did not start: native mouse movement/click events triggered human takeover and the Run task button remained disabled. There is no activation receipt, row input success or business success from this diagnostic. The fixture exit was independently confirmed; Stop was requested but its terminal projection timed out. The full result and raw Source records remain referenced by `native-list01-baseline-activation-result08.json`.

## Other local work and remaining boundaries

The visual history contract/history/context-pack modules are registered. The corrected strict-decoding contract has 16 passing tests; the final Engine visual modules have 67 passing tests (`visual-context-projection-green-tests01`, 10.134 seconds), including eight regressions for projected image sets and stale/quota-limited history deduplication. Strict Engine test-target Clippy passed (`visual-context-projection-clippy01`, 9.735 seconds). The separate visual review checkpoint is `artifacts/visual-memory-codex-review-20261020/checkpoint.json`. These are pure-module checks; Host storage/media IO, permission revocation propagation and actual model image attachments are not established by them.

TextEdit has a separate Main-issued untitled process/path registration and strict native launcher command. Its private bootstrap carries no invented file hash or file inode. `owned-untitled-launcher-build01` passed and `owned-untitled-launcher-selftest01` passed 18 offline checks.

The untitled observation bridge now spans Main, the private Source bootstrap, Native AX collection and the Rust Source snapshot. Main sends the registration only to Source and rejects existing task/input/save scopes; no image client or capture token is created for this mode. Source still receives its required private `native-observations` working directory for capture-free diagnostics; omitting the existing `native_assets_dir` configuration key would prevent Rust Source from starting. Native requires the same process, private directory identity and absent target before and after a bounded read, one focused receiver, explicit AXDocument absence, stable unmarked range and continuous observer coverage. The public evidence is separate from file-backed evidence and carries no document contents or invented file identity. Snapshot association checks cover app/process, optional window context, sequence, clock and private identity boundary.

Local evidence for this bridge and its direct consumers:

- `row-untitled-visual-contract-full-tests03`: 280 passed, 2 export tests ignored, 19.314 seconds. Includes the 16 visual contracts and untitled snapshot/registration association counterexamples.
- `untitled-visual-contract-clippy-tests02`: contracts and test targets passed strict Clippy, 13.013 seconds.
- `visual-memory-engine-tests03`: 59 visual Engine tests passed after the boxed result change, 27.638 seconds.
- `row-visual-engine-clippy-tests05`: Engine and test targets passed strict Clippy, 7.747 seconds. This precedes the subsequent LIST-01 lifecycle gate fix.
- `source-untitled-producer-build03` and `source-untitled-producer-selftest03`: Native Source build passed in 33.905 seconds; 324 offline checks passed in 0.642 seconds. The checks include nested status-only AXDocument encoding and contradictory returned-type rejection.
- `untitled-main-bridge-tests02`: 4 focused Main tests passed, 1.815 seconds, including the required private Source work-directory configuration without an image token. `untitled-main-typecheck02` (6.543 seconds), `untitled-main-build02` (3.259 seconds) and `untitled-types-check01` passed.
- `row-modal-host-lib-tests02`: all 95 Host library tests passed, 17.827 seconds, after the final internal admission-queue boxing; covers correlated task admission and the boxed Engine operator/cancellation consumers.
- `untitled-source-device-tests01`: 117 Source and 113 Device library tests passed, 70.711 seconds. Independent review then identified additional Source payload/capture rejection cases and a conservative clock-mapping fix; this is the pre-review Source checkpoint, not final evidence for those later fixes.

Independent review found and corrected two Source privacy gaps: generic UI payloads could accompany a valid untitled witness, and unsolicited frame/capture-result records could bypass command-level capture disabling. Untitled ingestion now rejects generic objects, windows, contexts, focus claims, observer coverage, arbitrary app names/OCR reasons and capture payloads. Native emits a clean partial structure and skips generic global-focus reconciliation for this lane. The snapshot uses the verified pre-read scope timestamp, retaining the original expiry, so bounded millisecond wall/uptime rounding does not falsely reject a fresh read.

- `untitled-source-review-tests01`: 8 focused tests passed in 17.188 seconds, including privacy counterexamples and the 1 ms rounding regression.
- `untitled-source-full-tests02`: all 120 Source library tests passed, 28.837 seconds.
- `untitled-source-clippy03`: all Source targets passed strict Clippy, 4.880 seconds.
- `source-untitled-typecheck03`, `source-untitled-producer-build04`, and `source-untitled-producer-selftest04`: final Native output alignment passed typecheck and build; 325 offline checks passed in 0.720 seconds. These checks do not exercise TextEdit's real AX tree.
- `row-modal-core-full-tests03`: 163 Core tests passed after the transparent boxed-payload consumer updates, 44.541 seconds.

The row-selection receipt regression exposed a real Rust Device lane omission: a correctly tagged RowSelection request previously fell through to the generic receipt gate. The dedicated lane now requires the exact purpose, no coordinate/execution-domain claim and the existing strict compact proof serializer. The 113-test Device run includes the valid receipt and downgrade/cross-lane/timing counterexamples.

Final local runtime binaries built successfully (`row-untitled-runtime-build01`, 9.335 seconds). The source/binary hashes and result references are sealed in `artifacts/task-platform-mvp-20261017/local-integration-20261021-checkpoint.json`; this is an offline integration checkpoint, not a release or environment freeze.

A focused read-only TextEdit trace confirmed that `launchFrozenUntitled()` still has no normal product caller: the session transaction invokes `runner.launch('')`, while frozen launch needs the exact catalog/task configuration. The next slice should route only a catalog-resolved task ID to that launcher, deliver the existing private untitled registration separately to Host, and install a distinct read-only Engine tracker. That tracker must consume the complete typed receiver census in the sanitized partial snapshot; requiring generic whole-tree completeness would deadlock this privacy-preserving lane. It must not issue generic bindings, edits, save permits or file-backed registration. The existing registration/evidence schema can be reused; first-save input and promotion need separate authority contracts before implementation.

First-save dialog execution, post-save registration promotion, overwrite confirmation and final close/reopen acceptance remain incomplete. In particular, the observation bridge does not yet route frozen TextEdit tasks into Host/Engine or authorize edits. The next complete slice needs a separate untitled binding and one-shot edit/Save As authority, fresh per-step sheet evidence, and receipt-gated promotion verified independently by Main. The current untitled watch checks target absence on every read, so it cannot be silently reused once the file appears. Existing file-backed Save authority does not cover this transition.

The first refreshed environment candidate was rejected because the old builder requires macOS build `24G824` while the current observation reports `26A434`. No accepted current release/environment freeze was produced. The diagnostic cannot be counted as formal business acceptance. Further environment assembly should follow the final stable build rather than repeatedly copy changing runtime artifacts.

No commit or push was requested or performed. Existing unrelated working-tree changes and external SDK/Harness pins are preserved.
