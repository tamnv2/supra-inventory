# D173 E518 — initial Rust 2.0.0 hosted-runner acceptance

## Active Owner decision

E518 supersedes the earlier E508/E511/E512/E515/E516/E517 *pre-release*
manual/full-client evidence condition for the initial Rust Agent + Host
2.0.0 only. The mandatory technical policy is `D173_E518_HOSTED_RUNNER_INITIAL_RELEASE_V1`.
No physical workstation, 100/125/150% DPI sweep, company Office proxy,
live WMS, or full C#/Rust authenticated HA test is a prerequisite for the
initial hosted-runner gate. They remain field-validation observations,
not evidence already obtained. Keep all unexecuted observations NOT RUN.

The compile-time runtime flag is enabled in the candidate. PR CI artifacts
have no protected build inputs and must not authenticate to live providers.
C# v195 remains independently available. No D172, Stable, legacy release,
company proxy/firewall, or provider configuration change.

## Required exact-source evidence

1. Native CI: core, host, dom-syntax, package-smoke, candidate-evidence
   all succeed (5/5), including the existing native tests and signed
   ephemeral package smoke.
2. Operational and mixed-fleet regression lanes both succeed on the exact
   PR head using the unchanged v195 session/quota source, Rust tests and
   synthetic isolated fixtures. These are regression evidence, not a
   claim that both full authenticated clients were executed.
3. The native resolver validates the exact source/base and the successful
   five native jobs. Windows evidence downloads the same-run unsigned
   Agent/Host, verifies source tree, checksums and approved fixed runtime,
   then runs startup, native UI/tray-message and actual WebView2 Host
   smoke, WinHTTP explicit PAC and HTTP loopback 200/407 without credentials
   or direct-origin fallback. No provider mutation.
4. The Windows evidence step verifies 92 unique checklist rows all PASS,
   both successful regression dependencies and the real local smoke results.
   The two named summary jobs operational-parity and mixed-fleet require
   this hosted acceptance output. Failure or skipped evidence is not PASS.
5. Authority, continuity, D172 isolation, exact protected two-parent merge,
   scope allowlist, signed distribution, independent installer/OTA and
   release receipt gates remain mandatory. Do not publish from CI artifacts.

The sanitized JSON records the exact source, base, native run, evidence
run, artifact hashes, timings, PAC observations and hosted acceptance
policy. Full-client/physical observations remain separate (false/NOT RUN
unless actually measured). No raw credentials or private logs.

## Receipt and protected release

After exact-source CI succeeds, run
`python relay-agent-rust/tools/prepare-release-receipt.py` from a clean
checkout of the exact open PR head with read-only GitHub CLI access. It
emits the revised policy receipt only after all required jobs pass. Save
that JSON as `ops/d173-rust-v2-release-authorization.json` in a subsequent
receipt-only commit. Do not write it before source CI, and do not change
code/workflows after the source pin. The protected checker independently
rechecks every required job, exact base, merge ancestry, receipt scope and
final guards. Release signing and OTA verification are unchanged.

## FIELD after protected technical release

Use the official signed independent distribution in the approved
environment. Observe real Office/Internet/WMS and P31 network/TLS recovery,
P43 33 Usage metrics/export, P60 SKU, UI/DPI/theme, actual mixed-version
operation with both directions of PRIMARY transfer, session replacement,
generation fencing, Confirm/ACK dedup, SKU grant expiry and independent
update/rollback. Check CPU/RAM/network and provider Usage deltas where
measurable. Keep C# v195 available. Stop on unexpected mutation or duplicate
operation; never retry unsafe requests. Do not infer FIELD or overall D173
Owner PASS from hosted acceptance or signed distribution.

Historical E508-E517 criteria and actual observations remain in the
append-only D173 journal and git history.
