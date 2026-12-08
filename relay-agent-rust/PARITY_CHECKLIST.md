# D173 Agent v195 → Rust 2.0.0 — parity checklist

**PR #1006 only; temporary tracker; remove before release merge as directed by Owner.**

- Source pin: `relay-agent-v195` release SHA `1ad55bb30f65d2e4e374692401f9ae102e0769d8`; 85 files verified via both GitHub source directories (77 Agent C# + 6 Agent support/build files + 2 Host files). The former 92-item list was not found on the current GitHub tree/journal; this is a transparent reconstruction, not an assertion of identical original IDs. 85 file obligations + 7 separately tracked high-risk subflows = 92. Subflows do not imply completion of their parent file.
- Progress: **12/92** source-scoped items with recorded implementation and exact E453/E455 native CI evidence; 80 unchecked means not yet reconciled, not necessarily unimplemented. Whole M1/M2, operational parity, mixed-version live workflows, legacy required-gate applicability, protected signing and release remain unverified. No Owner/FIELD PASS inferred.
- Exact E453 source `def6ebab73e868aa50bcc90852c570fb53bc0fdf`; [native run 47977856860](https://github.com/tamnv2/supra-inventory/actions/runs/47977856860) five jobs PASS, Authority/State/D172 guards PASS. E454 native run 47979084544 cancelled by superseding E455; exact E455 `113a1380f2bde42489abe984fe6b167018c1727e` [native run 47979638772](https://github.com/tamnv2/supra-inventory/actions/runs/47979638772) 5/5 PASS, Authority/State/D172 PASS. E456 exact native run [47981444809](https://github.com/tamnv2/supra-inventory/actions/runs/47981444809) FAIL: 245 core tests passed, 1 failed, 1 ignored; host/DOM PASS, package/evidence skipped; Authority/State/D172 PASS. E457 fixes the diagnostic classifier collision; exact retest pending. Checked items describe the stated subflow only, not full runtime parity.
- Stable IDs: do not renumber/delete/add rows to inflate progress. Read this file at current PR HEAD before each cluster; update evidence, source SHA, test run and count in the same atomic cluster checkpoint. Check only source-backed, integrated and tested obligations. Preserve stronger Rust safety fences and independent local paths. Unchecked mappings are review targets, not proof of implementation. No changes to legacy C#, D172, Stable, main or shared provider.

## M1 — Foundation, quota and diagnostics (8/18)

- [ ] P01 — relay-agent/AgentConfig.cs → windows_http.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [x] P02 — relay-agent/AgentBusinessSchedule.cs → schedule.rs. E456 full business-schedule source comparison: 05:45/22:15, 21:45 prompt, hourly extension, 05:00 cutoff, day key and statuses; fixed VN civil time, shared schedule integration; E455 shift_selftest and exact-second tests PASS. Private unused legacy helper not required in runtime.
- [x] P03 — relay-agent/D167SkuSchedule.cs → schedule.rs; shared_schedule.rs. E456 full seven-slot helper source comparison: exact windows, target bounds and decision precedence; E455 all-seven-window and selftest coverage, VN date conversion and active six-slot service coordinator tests. Preserve active Worker-owned E140_6; no resurrection of historical seventh runtime slot.
- [ ] P04 — relay-agent/AgentConnectionDiagnostics.cs → connection_diagnostics.rs. E456 test exposed RELEASE substring collision with LEASE; E457 restricts lease lane to the two actual PRIMARY_LEASE_READ/WRITE labels and retains session regression assertions; exact CI pending. Full legacy coordinator/component-specific error attribution, numeric HTTP statuses and SESSION_REQUIRED semantics still require review.
- [ ] P05 — relay-agent/FirestoreQuotaGuard.cs → usage_guard.rs. E456 compared full guard: thresholds, Pacific day/DST, document extras, 320+overflow audit maps, resilience and warning bands present; fixed label policy, HA cause coverage and deferred warning rollover still require reconciliation. E455 deterministic tests PASS.
- [ ] P06 — relay-agent/FirestoreHttpTransport.cs → windows_http.rs; usage_guard.rs. E456 full transport comparison: bounded 350/900 ms safe-read retries, no mutation retry, HTTPS and fixed paths retained; Windows default/fresh proxy and 20s transition equivalence, canonical error attribution and Office field behavior not established.
- [ ] P07 — relay-agent/AgentLogUploadBridge.cs → windows_log_delivery.rs; windows_logs.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P08 — relay-agent/D160DiagnosticTelemetry.cs → connection_diagnostics.rs; windows_logs.rs. E456 full source comparison found gaps: WMS page epoch, dirty-after-confirm, reload ages/reason and bounded page/target count diagnostic snapshots. E457 additionally compared active v195 browser/confirm call sites and native typed logs: search fingerprint changes, step selected/baseline counts, terminal samples/exceptions/first signal/maxima remain missing. Review browser_dom.rs, confirm runtime, DOM scripts and typed logs together; no unsafe extra CDP probes or provider polling.
- [ ] P09 — relay-agent/D160Usage.cs → usage_guard.rs; usage_view.rs. Full file parity and runtime evidence not yet reconciled.
- [x] P10 — relay-agent/D166UsageExport.cs → usage_export.rs; windows_http.rs. E456 full D166 export comparison: three modes, gateway scope/90s timeout, identity, 13 ZIP entries, CSV 16 columns, SHA256, desktop partial/no overwrite, single-flight and same actor recheck. E455 existing ZIP checksum/invalid payload and UI smoke tests PASS; stricter redirect, bounds and CSV safety retained. Actual authorized gateway export/field desktop not asserted.
- [ ] P11 — relay-agent/SystemMonitor.cs → desktop_resources.rs; agent_window.rs. E456 full source comparison: CPU/RAM/GPU/disk/MHz/network/process counters and single-flight sampling present; process uptime, tray summary presentation and unknown/zero semantics need reconciliation; do not infer whole-file parity.
- [ ] P12 — relay-agent/D173DesktopResources.cs → desktop_resources.rs. E456 source inventory and chart/cadence review: bounded 60-point history, dual network traces and selector present. Complete legacy compact auth/toolbars, chart rendering and theme comparison pending; mapping additionally includes desktop_chart.rs and agent_window.rs.
- [ ] P13 — relay-agent/D173PerformanceDetails.cs → desktop_resources.rs; agent_window.rs. E456 full details-page comparison: 5 rows, 24/76 split, 60-point title and visible-only sample lane present. Unknown network total behavior differs, native visual/cadence evidence not fully reconciled.
- [x] P14 — relay-agent/FirestoreHttpTransport.cs / REST component, outcomes, per-query rows → windows_http.rs; usage_guard.rs. E447/E451, E453 native 5/5; conservative estimates retained
- [x] P15 — relay-agent/AgentLogUploadBridge.cs / sealed usage audit attachment and exact prune receipt → windows_log_delivery.rs; usage_guard.rs. E448–E449, E453 native 5/5; bounded original bundle capacity
- [x] P16 — relay-agent/FirestoreD157Realtime.cs / PENDING callback audit → windows_realtime.rs; usage_guard.rs. E450, E453 native 5/5; conservative malformed/delete estimates retained
- [x] P17 — relay-agent/FirestoreAgentSync.cs + FirestoreAgentLeaderCoordinator.cs / combined listener and HA audit labels → windows_realtime.rs; windows_runtime.rs; usage_guard.rs. E451, E453 native 5/5; exact C# label spelling not universal
- [x] P18 — relay-agent/FirestoreQuotaGuard.cs + AgentConnectionDiagnostics.cs / rising quota warning integration → usage_guard.rs; connection_diagnostics.rs; windows_logs.rs. E452, E453 native 5/5; numeric typed envelope

## M2 — Auth, session and local runtime (4/9)

- [ ] P19 — relay-agent/D165PrivilegedAuth.cs → auth.rs; windows_http.rs; windows_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P20 — relay-agent/ExitAuthorization.cs → windows_session.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [x] P21 — relay-agent/FirestoreAgentSessionGate.cs → session_gate.rs; firestore_session.rs; session_lifecycle.rs. E455 source comparison; E453 native CI includes actual v195/Rust shared CAS loopback; missing revision fails closed; live fleet unverified.
- [ ] P22 — relay-agent/AgentRuntimeGuard.cs → windows_watchdog.rs. Full file parity and runtime evidence not yet reconciled.
- [x] P23 — relay-agent/UserStartupRegistration.cs → windows_startup.rs. E455 source comparison; E453 native registry roundtrip; integrated initialize/set/read, separate v2 Run value and install admission; field startup unverified.
- [ ] P24 — relay-agent/Program.cs → main.rs; agent_window.rs; windows_runtime.rs; auth.rs; windows_session.rs. E455 candidate: isolated v195 role-hint probe order, validated claims, local fingerprint and atomic best-effort persistence; exact CI and remaining whole-file comparison pending.
- [ ] P25 — relay-agent/D161AdminControl.cs → picker_admin.rs; windows_http.rs; windows_runtime.rs; agent_window.rs. Corrected mapping to bulk Picker revoke/confirmation; full parity pending.
- [x] P26 — relay-agent/D165PrivilegedAuth.cs / privileged reauth receipt fence → auth.rs; windows_runtime.rs. E453, E453 native 5/5; HTTP success AND verified receipt AND optional boolean ok
- [x] P27 — relay-agent/Program.cs / refresh definitive revocation vs transient failure → auth.rs; windows_runtime.rs; agent_window.rs. E454 implementation carried into exact E455 native 5/5 PASS: six definitive 400/401/403 revocation markers, transient denial distinction and native existing IdentityChanged expiration path; no provider/raw detail log. Real revoked-session field test not asserted.

## M3 — HA, shared authority and presence (0/16)

- [ ] P28 — relay-agent/AgentLeaderCoordinator.cs → ha_election.rs; ha_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P29 — relay-agent/FirestoreAgentLeaderCoordinator.cs → ha_election.rs; ha_wire.rs; ha_runtime.rs; ha_lease.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P30 — relay-agent/FirestoreAgentSync.cs → handoff.rs; windows_realtime.rs; windows_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P31 — relay-agent/FirestoreD157Realtime.cs → windows_realtime.rs; confirm_queue.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P32 — relay-agent/RtdbHaLiveness.cs → ha_lease.rs; windows_http.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P33 — relay-agent/FirestoreFleetMetrics.cs → daily_summary.rs; presence.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P34 — relay-agent/FirestoreVpsReclaim.cs → vps_reclaim.rs; vps_wire.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P35 — relay-agent/D157AgentFeatures.cs → ha_runtime.rs; confirm_runtime.rs; schedule.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P36 — relay-agent/D173ReporterPresence.cs → presence.rs; picker_admin.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P37 — relay-agent/FirestorePickerPresence.cs → presence.rs; picker_admin.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P38 — relay-agent/D173E148ManualRosterRefresh.cs → windows_runtime.rs; roster_view.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P39 — relay-agent/D173E199RosterNotices.cs → roster_view.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P40 — relay-agent/D173E103Activity.cs → activity.rs; windows_activity.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P41 — relay-agent/D173E150ActivityOutbox.cs → activity.rs; windows_activity.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P42 — relay-agent/D173E141VpsWebMonitor.cs → windows_web_monitor.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P43 — relay-agent/D173VpsUsage.cs → usage_view.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.

## M4 — Confirm pipeline and WMS browser (0/15)

- [ ] P44 — relay-agent/D160ConfirmPipeline.cs → confirm_pipeline.rs; confirm_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P45 — relay-agent/D160Resilience.cs → confirm_policy.rs; confirm_queue.rs; confirm_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P46 — relay-agent/FirestoreConfirmationGuard.cs → confirm_authority.rs; confirm_policy.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P47 — relay-agent/FirestoreConfirmationTransport.cs → confirm_wire.rs; confirm_runtime.rs; confirm_queue.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P48 — relay-agent/FirestoreRelayTestTransport.cs → windows_http.rs; confirm_wire.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P49 — relay-agent/SupraConfirmBrowser.cs → windows_browser_runtime.rs; windows_cdp.rs; browser_dom.rs; confirm_search.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P50 — relay-agent/SupraConfirmBrowserD160.cs → browser_dom.rs; confirm_pipeline.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P51 — relay-agent/SupraConfirmBrowserD167.cs → windows_browser_runtime.rs; sku_export.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P52 — relay-agent/AgentBrowserBundle.cs → host_launch.rs; windows_host_process.rs; distribution.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P53 — relay-agent/AgentBrowserStorage.cs → windows_browser_storage.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P54 — relay-agent/D173E196BrowserSession.cs → windows_browser_runtime.rs; windows_browser_storage.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P55 — relay-agent/D173E196WebVisualProbe.cs → browser_dom.rs; windows_cdp.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P56 — relay-agent/D173E123WindowAudit.cs → windows_host_window.rs; windows_host_owner.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P57 — relay-agent/D173E278ConfirmIncident.cs → confirm_incident.rs; windows_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P58 — relay-agent/D160UiHistory.cs → history.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.

## M5 — SKU export, coordination and publication (0/8)

- [ ] P59 — relay-agent/D167SkuBrowserExport.cs → sku_export.rs; browser_dom.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P60 — relay-agent/D167SkuCoordinator.cs → sku_coordinator.rs; windows_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P61 — relay-agent/D167SkuDirectExport.cs → sku_export.rs; windows_http.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P62 — relay-agent/D167SkuServiceClient.cs → sku_worker.rs; sku_publish.rs; runtime_proof.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P63 — relay-agent/D167SkuUi.cs → agent_window.rs; sku_coordinator.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P64 — relay-agent/D167SkuWorkbook.cs → sku_workbook.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P65 — relay-agent/D168SkuNetworkUi.cs → agent_window.rs; windows_network.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P66 — relay-agent/D168SkuSharedState.cs → shared_schedule.rs; sku_coordinator.rs. Full file parity and runtime evidence not yet reconciled.

## M6 — Picker controls, contact and networking (0/9)

- [ ] P67 — relay-agent/D168GroupPickerContact.cs → picker_admin.rs; roster_view.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P68 — relay-agent/FirestorePickerContact.cs → picker_admin.rs; windows_runtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P69 — relay-agent/FirestorePickerRateLimiter.cs → rate_wire.rs; rate_limit.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P70 — relay-agent/PickerRateLimiter.cs → rate_limit.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P71 — relay-agent/FirestoreD173E140PickerLocks.cs → picker_admin.rs; windows_realtime.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P72 — relay-agent/D173E140PickerUnlockUi.cs → agent_window.rs; picker_admin.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P73 — relay-agent/D168NetworkRoute.cs → windows_network.rs; windows_http.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P74 — relay-agent/D173E175NetworkCapability.cs → windows_network.rs; windows_http.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P75 — relay-agent/D161SupportLogControl.cs → handoff.rs; windows_log_delivery.rs. Full file parity and runtime evidence not yet reconciled.

## M7 — Native presentation (0/8)

- [ ] P76 — relay-agent/D119AgentFeatures.cs → agent_window.rs; roster_view.rs; shared_schedule.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P77 — relay-agent/D173E036Theme.cs → agent_theme.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P78 — relay-agent/D173E038Sidebar.cs → agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P79 — relay-agent/D173E069ApprovedUsageUi.cs → usage_view.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P80 — relay-agent/D173E075UsageScroll.cs → agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P81 — relay-agent/D173E079UsageDashboard.cs → usage_view.rs; desktop_chart.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P82 — relay-agent/D173E089UsageCards.cs → agent_usage_cards.rs; agent_window.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P83 — relay-agent/D173E179OverviewNoScroll.cs → agent_window.rs; desktop_chart.rs. Full file parity and runtime evidence not yet reconciled.

## M8 — Host, build and independent distribution (0/9)

- [ ] P84 — relay-agent/AgentUpdater.cs → update_channel.rs; windows_update.rs; distribution.rs; release_signing.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P85 — relay-agent/FodyWeavers.xml → Cargo.toml; packaging tools (equivalent deployment; not literal Fody). Full file parity and runtime evidence not yet reconciled.
- [ ] P86 — relay-agent/GenerateIcon.ps1 → distribution tools; icon resource. Full file parity and runtime evidence not yet reconciled.
- [ ] P87 — relay-agent/README.md → candidate docs and install instructions. Full file parity and runtime evidence not yet reconciled.
- [ ] P88 — relay-agent/SupraInventoryRelayAgent.csproj → Cargo.toml; Cargo.lock; rust-toolchain.toml. Full file parity and runtime evidence not yet reconciled.
- [ ] P89 — relay-agent/VERSION → Cargo.toml; independent release version. Full file parity and runtime evidence not yet reconciled.
- [ ] P90 — relay-agent/app-icon.png → native icon resource. Full file parity and runtime evidence not yet reconciled.
- [ ] P91 — relay-agent-webview2-host/Program.cs → host/src; host_launch.rs; windows_host_process.rs; windows_host_owner.rs. Full file parity and runtime evidence not yet reconciled.
- [ ] P92 — relay-agent-webview2-host/SupraInventoryWebView2Host.csproj → host/Cargo.toml; native host build. Full file parity and runtime evidence not yet reconciled.

