import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('D173 Reporter app versions use existing authenticated realtime', () => {
  const ticket = read('service/src/read-api.ts');
  const core = read('service/src/read-model-core.ts');
  const client = read('relay-agent/D173ReporterPresence.cs');
  const agent = read('relay-agent/D119AgentFeatures.cs');
  assert.match(ticket, /INVALID_APP_VERSION/);
  assert.match(core, /android_version:/);
  assert.match(core, /web_version:/);
  assert.match(client, /internal string AppVersion/);
  assert.match(agent, /reporter.AppVersion/);
  // E053 preserves the strongly typed Reporter model through the incremental row helper.
  assert.match(agent, /UpsertD173RosterRow\(nextRowIndex\+\+,\s*"SESSION\|"/);
  assert.match(agent, /row.Tag = model/);
  assert.match(agent, /cell.ReadOnly = true/);
});
test('Reporter count badges use existing counters and delta', () => {
  const source = read('android/app/src/main/java/cd/cc/supra/inventory/beta/ReporterController.kt');
  const ui = read('android/app/src/main/res/layout/view_invent.xml');
  for (const key of ['Pending','Overdue','HasStock','Skip']) {
    assert.ok(source.includes('R.id.badgeReporter' + key), key);
    assert.ok(ui.includes('@+id/badgeReporter' + key), key);
  }
  assert.match(source, /recentCounts\.hasStock/);
  assert.match(source, /recentCounts\.skipAllowed/);
  assert.match(ui, /bg_d173_badge_yellow/);
  assert.match(ui, /bg_d173_badge_red/);
  assert.doesNotMatch(source, /Timer\s*\(/);
});
test('Picker result card stays manual with local DISPLAYED and ACK semantics', () => {
  const service=read('android/app/src/main/java/cd/cc/supra/inventory/beta/CriticalOverlayService.kt');
  const layout=read('android/app/src/main/res/layout/overlay_alert.xml');
  assert.match(layout, /overlayCard/);
  assert.match(layout, /layout_gravity="center"/);
  assert.match(layout, /overlayMessageScroll/);
  assert.match(layout, /btnOverlayAck/);
  assert.match(service, /finishActive\(userAcknowledged = true\)/);
  assert.match(service, /recordDisplayedAfterDraw/);
});
test('Agent resources are local and protected PickList persists', () => {
  const monitor=read('relay-agent/D173DesktopResources.cs');
  const program=read('relay-agent/Program.cs');
  const project=read('relay-agent/SupraInventoryRelayAgent.csproj');
  assert.match(project, /PackageReference Include="AntdUI" Version="2\.4\.16"/);
  // E047 deliberately uses the exact shared card primitive for border parity.
  assert.match(monitor, /var panel = NewCard\(0, 0, 400, 320\)/);
  assert.match(monitor, /ApplyD173DesktopMetrics\(SystemMetrics value\)/);
  assert.doesNotMatch(monitor,/HttpClient|Firestore|WebRequest|Sqlite|WmsConfirm/);
  assert.match(program, /CreateD173DesktopCard\(\)/);
  assert.ok(
    /directCard.MinimumSize = new Size\\(0, 180\\)/.test(program) ||
    (program.includes('directCard.MinimumSize = Size.Empty;') &&
      program.includes('InstallD173E179NoScrollTop(')),
    'D137 legacy or E179 Owner no-scroll PickList layout'
  );
  assert.ok(monitor.includes('ApplyD173CompactAgentAuthLayout(Control host, bool authenticated)'));
  assert.ok(monitor.includes('_pair.SetBounds(12, 108, 92, 30)'));
  assert.ok(read('relay-agent/D119AgentFeatures.cs').includes('ApplyD173CompactAgentAuthLayout(host, authenticated)'));
});
test('Tabler role-preserving collapsible sidebar restored after E043 Web UI rollback', () => {
  const pkg=JSON.parse(read('web/package.json'));
  const ui=read('web/src/operational-app.ts');
  const css=read('web/src/d173-tabler.css');
  assert.equal(pkg.dependencies['@tabler/core'],'1.6.1');
  // E123 explicitly advances the official Web version while preserving Tabler/RBAC.
  const grant=JSON.parse(read('ops/d173-e165-agent174-release-authorization.json'));
  const e175=JSON.parse(read('ops/d173-e175-release-authorization.json'));
  const authorizedE175=e175.owner_approved_code === true && e175.web_target_version === '3.3.5' && e175.no_stable && e175.d172_pending_hold;
  const e185=JSON.parse(read('ops/d173-e185-release-authorization.json'));
  const authorizedE185=e185.owner_code_approved === true && e185.owner_protected_release_approved === true &&
    e185.web_target_version === '3.3.6' && e185.android_mutation === false && e185.stable_mutation === false;
  const e209=JSON.parse(read('ops/d173-e209-web-release-authorization.json'));
  const authorizedE209=e209.owner_code_approved === true && e209.owner_production_release_approved === true &&
    e209.web_target_version === '3.3.7' && e209.d172_pending_hold === true && e209.stable_mutation === false;
  const e210=JSON.parse(read('ops/d173-e210-web-release-authorization.json'));
  const authorizedE210=e210.owner_code_approved === true && e210.owner_production_release_approved === true &&
    e210.web_target_version === '3.3.8' && e210.d172_pending_hold === true && e210.stable_mutation === false;
  const e214=JSON.parse(read('ops/d173-e214-web-release-authorization.json'));
  const authorizedE214=e214.owner_code_approved === true && e214.owner_production_release_approved === true &&
    e214.web_target_version === '3.3.9' && e214.d172_pending_hold === true && e214.stable_mutation === false;
  const e294=JSON.parse(read('ops/d173-e294-web3323-rollback-authorization.json'));
  const authorizedE294=e294.owner_code_approved === true && e294.owner_production_release_approved === true &&
    e294.web_target_version === '3.3.23' && e294.d172_pending_hold === true && e294.stable_mutation === false;
  assert.equal(pkg.version, authorizedE294 ? '3.3.23' : authorizedE214 ? '3.3.9' : authorizedE210 ? '3.3.8' : authorizedE209 ? '3.3.7' : authorizedE185 ? '3.3.6' : authorizedE175 ? '3.3.5' : grant.log_protocol_approved && grant.web_mutation ? '3.3.4' : '3.3.3');
  assert.match(ui,/d173-tabler-sidebar/);
  assert.match(ui,/canAccessSection/);
  assert.match(ui, authorizedE294 ? /data-shell-generation="legacy-direct-transplant"/ : /localStorage\.setItem\("d173:sidebar-compact"/);
  assert.match(ui,/import "@tabler\/core\/dist\/css\/tabler\.min\.css"/);
  assert.match(css,/@media \(max-width: 780px\)/);
});
