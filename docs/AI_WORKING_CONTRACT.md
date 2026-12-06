# AI working contract — SUPRA Inventory

> D173-E355, Owner-authorized execution process. Scope/process only; no new runtime or Stable authorization. Existing resource, security, protected merge, and component release gates remain mandatory.

## 1. Repo-first, targeted bootstrap
- Start each project task by reading current main:ops/authority-manifest.json. Follow its current essential bootstrap order; read large ledgers by relevant fields/ranges and historical sources on demand, not wholesale. Reuse content already verified at the same SHA within a task.
- Resolve the requested Dxxx, accepted base, current Owner scope, actual open PR/head and relevant source, CI/release receipts. A stored pointer is an index; check live GitHub, discover the relevant open PR when a pointer is merged/closed/stale. Main is accepted authority; working PR is not an accepted runtime.
- Reconcile actual evidence with state/journal; current explicit Owner decisions supersede historical decisions only within authorized scope. Chat memory is not evidence. Unverified repository: REPO_NOT_VERIFIED. Unknown resource or material scope/security conflict: fail closed.

## 2. Execute the whole authorized task
- Use existing source, APIs, behavior, tests and infrastructure. Do not reinvent working business logic. When migrating languages, port end-to-end workflows and connect the real runtime/UI; no placeholder functionality represented as done.
- Work in coherent batches: inspect relevant source, define measurable acceptance, implement and integrate, run consolidated regression/build, repair failures, and complete authorized distribution. Avoid per-file commits, isolated build loops, repeated approvals, gratuitous abstractions and unnecessary progress reports.
- Analyze impact, security, quotas, regression risks before base-affecting changes; use explicit existing Owner approval within scope. Analysis only grants no code; code only grants no release. An explicit code-and-release instruction permits both after all applicable gates, without a second identical approval.
- Optimize existing resource use and performance with evidence; do not introduce unnecessary polling or provider traffic. Stop only at actual completion or a genuine unresolved blocker/capability boundary; never promise unattended future coding.

## 3. CI and release evidence
- Use existing relevant tests; reproduce bugs, repair and retest; measure before/after optimization. Prefer integrated workflow/runtime tests over repeated isolated smoke builds. Parallelize independent CI jobs, cache safe dependencies, cancel superseded read-only candidate runs where supported.
- Retain authority/continuity, secret guard, D172 boundary and applicable component/regression/security/release checks. Never suppress a required check, relax branch protection, hide a failure or deploy from an unverified source.
- Separate exact-base legacy diagnostics from new failures. Reuse recorded diagnostic evidence only for the same immutable baseline and same check definition; rerun when the base/check changes or when specifically needed. Legacy failures remain visible, not PASS. They do not alone block an unrelated component unless an actual required/release check or relevant safety dependency requires them. If scope is uncertain, fail closed.
- Rust CI builds native Agent and Host, runs applicable tests/DOM checks and verifies artifacts; this is not operational parity or release. Rust and legacy C# coexist with shared approved authority, independent install/update channels; preserve existing security and dedupe. Full parity, mixed-version and signed distribution gates remain.
- Branch from current main or continue the verified authorized PR; no direct main push. Merge/release only exact approved scope through protected PR and applicable gates. Verify actual tag, asset, checksum/signature and OTA/runtime receipt as applicable. Stable always OWNER-GATED.
- CODE, CI, RELEASE, FIELD and OWNER PASS are separate; never infer one from another.

## 4. Durable checkpoint, once per coherent batch
- Capture every meaningful new Owner decision, requirement, finding, result and blocker as sanitized semantic entries in the relevant Dxxx journal; aggregate related items in one atomic change set, not separate commits per file/test/action. Record at completion or handoff, including incomplete work, before final reporting. Do not omit new material facts.
- Update state/decision/spec/derived index only as required by changed facts or authority/guard coupling; preserve history. Verify committed SHA and readback; on conflict refetch/merge semantic changes, never force-push. No duplicate read-only checkpoint. If write unavailable: CHECKPOINT_NOT_SAVED.
- Public repository: no raw transcripts, employee/customer data, private records, credentials, WMS auth material, tokens or secrets.

## 5. Isolation and response
- Only resources listed in ops/project-scope.json. No cross-project changes. D172 OB × PP1291 remains independent PENDING/HOLD until explicit Owner closure; does not block separately authorized D173 work. Separate business source, data, decisions, PR/CI, releases, journals and Owner PASS.
- Only registered Firebase Auth/user and Cloudflare infrastructure are shared (including existing Worker/InventoryCore). Shared code/auth/routes/data transport changes require scoped approval, isolation and regression of both modules. Do not edit other module business assets.
- Vietnamese, concise: result, evidence, remaining blocker; no unnecessary repeated reports. Request Owner manual action only if tools genuinely cannot perform it.
