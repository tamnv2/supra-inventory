# D173 E508 — Windows operational / mixed-fleet acceptance

## Boundaries

The checklist 92/92 is source-tracker evidence, not the operational gate. E413
permits isolated tests before release, not live WMS execution of unsigned CI
binaries. Keep RELEASE_PARITY_READY false until actual operational and full
mixed-fleet evidence is available. Do not alter the protected release script,
C# v195, D172, Stable, company proxy/firewall, or provider settings.

## A. Automated isolated regression (Windows x64)

From a clean checkout of the exact PR source, with the pinned Rust toolchain,
PowerShell and the existing .NET Framework 64-bit compiler:

~~~powershell
git rev-parse HEAD
git status --porcelain
./relay-agent-rust/tools/run-parity-regression.ps1 -Lane operational
./relay-agent-rust/tools/run-parity-regression.ps1 -Lane mixed
~~~

Record exit codes and exact SHA; both must be zero. These lanes compile the
unchanged v195 session and quota source, exercise the Rust implementation,
and use only synthetic test data and loopback/in-memory fixtures. Native CI
also exercises the isolated package and real fixed WebView2 runtime.

Remaining pre-release proof: an executing v195 HA/AgentSync/SKU client and
Rust authenticated runtime using the same authorized isolated transport,
including contested CAS, lease renewal, simultaneous takeover, remote
revocation, shared PICKLIST/LOGIN generations, grant expiry, Confirm/ACK
dedup and log ingestion; actual native application command-to-result path
and complete active v195 parameter/UI coverage. E508 does not implement that
complete isolated full-client transport. Do not substitute the synthetic
generation fixture or manual unchecked assertions for it.

## B. Workstation observations (approved isolated environment first)

1. Verify native artifact SHA256 against the same-run SHA256SUMS.txt using
   Get-FileHash -Algorithm SHA256. Keep C# installation/data untouched.
2. For an already staged isolated CI package (not an official installer),
   execute the Agent --startup-smoke and --offline-host-smoke switches in
   a disposable Windows VM with its isolated fixed WebView2 runtime. Capture
   exit codes; no login, live WMS or provider access.
3. Compare startup/tray/restore/close, 100/125/150% DPI and light/dark
   presentation with the approved v195 screenshots/runtime. Confirm no
   C# process/profile/config/data mutation.
4. P31 Office/Internet: on an approved test workstation, observe system
   proxy/PAC selection, successful TLS through the authorized route, 407
   safe-read behavior, network loss/recovery, bounded retries, no direct
   bypass on failed proxy. Do not enter production credentials or change
   company networking to test the unsigned candidate.
5. Full mixed-version tests require isolated authorized identities and a
   shared isolated authority, not the live production account. Observe
   both directions of PRIMARY transfer, same-account session replacement
   and different-account coexistence, stale generation rejection,
   simultaneous Confirm/ACK dedup and SKU grant continuation/expiry.
   Do not claim this test executed until the full-client fixture exists.

## C. Post-technical-release FIELD (E413)

Only after all protected release gates and signature checks pass, use the
official signed independent Rust distribution in the approved environment.
Check real Office/WMS, actual P31, P43 (33 Usage metrics and export), P60
SKU, UI, mixed fleet operation, CPU/RAM/network and provider Usage deltas,
and independent signed update/rollback. Keep C# v195 available. Stop on
unexpected mutation or duplicate operation; do not retry unsafe requests.

## D. Sanitized evidence record

- Source HEAD / base SHA / native run / operational-regression run / artifact SHA256:
- Windows version and DPI (no machine identity):
- Scenario ID, expected result, actual result, exit code / PASS / FAIL / NOT RUN:
- Role/generation transitions (synthetic labels only), duplicate count:
- Elapsed time / retry counts / CPU / RAM / network / usage delta:
- Blockers and exact missing evidence:
- Owner review / date:

Store private detailed logs locally; only sanitized summaries and immutable
run links belong in the public repository. A runbook or a PASS assertion is
not proof of an unexecuted scenario.

## E. E511 evidence preparation (not gate activation)

- `WINDOWS_PARITY_EVIDENCE.example.json` is the sanitized observation record.
  On an approved disposable Windows VM with an exact clean checkout, staged
  same-run Agent/Host artifact directories and the already downloaded approved
  fixed runtime archive, use `tools/collect-windows-parity.ps1` with
  `-SourceSha`, `-BaseSha`, `-NativeRun`, `-OperationalRegressionRun`,
  `-AgentArtifactDirectory`, `-HostArtifactDirectory`, `-RuntimeArchive`
  and `-DisposableVm`. It emits JSON, verifies local checksums/pinned runtime
  and executes only the existing two offline smoke switches in a temporary
  profile. Keep the record local until sanitized and reviewed. Run IDs are
  caller-recorded; this tool does not establish GitHub run provenance or full
  parity. UI/proxy/mixed-fleet observations and post-release FIELD stay NOT RUN
  until actually performed. Do not run an unsigned candidate with live WMS.
- `release-authorization.example.json` has the exact receipt schema, but
  intentionally contains false parity flags and null source/run IDs. It is
  not the protected receipt. There is no Windows manual-observation field in
  `check-protected-release.py`.
- After genuine full isolated coverage exists, the compile-time flag has been
  activated in the verified source, and all five exact PR workflow runs have
  succeeded, run `python relay-agent-rust/tools/prepare-release-receipt.py`
  from the clean exact source checkout with read-only GitHub CLI access.
  It prints JSON only after live CI validation; save the successful output
  to `ops/d173-rust-v2-release-authorization.json` in the subsequent receipt
  commit. Do not redirect into the repository before validation (the clean
  checkout check will reject a newly created untracked file).
  The protected main gate independently checks the final guards, merge
  ancestry, allowed source scope and live CI. The receipt builder is not a
  waiver, and the manual Windows record cannot replace full-client CI.

## F. E512 automated Windows evidence on PR #1006

No Owner workstation commands are required for the offline smoke checks.
The existing operational/mixed regression jobs remain unchanged. An Ubuntu
resolver waits at most 38 minutes for successful exact-head/base Native CI,
checks the five native job conclusions, and passes the immutable run ID to
`windows-evidence` on GitHub-hosted Windows. The Windows job downloads the
two same-run native artifacts (no redundant compilation), verifies their
source-tree metadata and the existing checksums, retrieves the approved
fixed runtime and calls the existing collector against a disposable profile.
The JSON is printed between the evidence markers and uploaded as
`rust-v2-windows-parity-evidence` for seven days. Failure is not waived.
This is offline Windows smoke evidence, not full operational/mixed-fleet
evidence. UI DPI/theme observations, actual Office proxy and live WMS are
not fabricated on a public runner. Full isolated authenticated native and
legacy-client command-to-result integration still requires implementation.
The protected gate and compile-time flag are unchanged.
