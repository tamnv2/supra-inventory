import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('R2 Beta release remains protected, private, and source-pinned', () => {
  const authorization = JSON.parse(read('ops/r2-log-beta-release-authorization.json'));
  const scope = JSON.parse(read('ops/project-scope.json'));
  const gate = read('tools/r2_log_beta_release_gate.py');
  const workflow = read('.github/workflows/deploy-r2-log-beta.yml');
  assert.equal(authorization.owner_release_approved, true);
  assert.equal(authorization.binding, 'R2_LOG_ARCHIVE');
  assert.equal(authorization.bucket_visibility, 'PRIVATE_ONLY');
  assert.equal(authorization.public_domain_allowed, false);
  assert.equal(authorization.r2_dev_allowed, false);
  assert.equal(authorization.bucket_listing_allowed, false);
  assert.ok(scope.resources.some(item => item.key === authorization.resource_key && item.name === authorization.bucket_name && item.binding === authorization.binding));
  assert.match(gate, /exact Owner marker and SHA/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /r2\/buckets\/\$bucket/);
  assert.match(workflow, /-X PUT/);
  assert.doesNotMatch(workflow, /r2.dev|public domain|list buckets/i);
});
