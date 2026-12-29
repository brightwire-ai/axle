import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { OIDC_HUMAN_ROLES } from '../src/config.js';
import { HUMAN_ROLES } from '../src/scopes.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
const openapi = YAML.parse(readFileSync(resolve(root, 'openapi.yaml'), 'utf8'));
const configSrc = readFileSync(resolve(root, 'src/config.js'), 'utf8');
const scopesSrc = readFileSync(resolve(root, 'src/scopes.js'), 'utf8');

test('README auth table documents hub-admin and spoke-admin without retired operator role', () => {
  const humanRow = readme.split('\n').find((line) => line.startsWith('| human |'));
  assert.ok(humanRow, 'human row present in Authentication table');
  assert.doesNotMatch(humanRow, /role:\s*operator\\?\|hub-admin/);
  assert.match(humanRow, /role:\s*hub-admin\\?\|spoke-admin/);
});

test('README human role paragraph documents Role hub-admin and every HUMAN_ROLES["hub-admin"] scope', () => {
  assert.doesNotMatch(readme, /\bRole `operator`/);
  const start = readme.indexOf('Role `hub-admin` (`HUMAN_ROLES` in `src/scopes.js`');
  assert.notEqual(start, -1, 'Role `hub-admin` paragraph must exist');
  const end = readme.indexOf('### Token kinds and scopes', start);
  assert.notEqual(end, -1, 'Token kinds and scopes heading must follow');
  const section = readme.slice(start, end);

  for (const scope of HUMAN_ROLES['hub-admin']) {
    assert.ok(section.includes(scope), `human role section in README.md is missing scope ${scope}`);
  }
});

test('README OIDC_GROUP_ROLES row matches config.js default hub-admins=hub-admin', () => {
  const oidcRow = readme.split('\n').find((line) => line.startsWith('| `OIDC_GROUP_ROLES` |'));
  assert.ok(oidcRow, 'OIDC_GROUP_ROLES row present');
  assert.doesNotMatch(oidcRow, /operators=hub-admin/);
  assert.doesNotMatch(oidcRow, /operator\\?\|hub-admin/);
  assert.match(oidcRow, /default `hub-admins=hub-admin`/);
});

test('scopes.js HUB_ADMIN_SCOPES doc comment does not refer to active operator role', () => {
  assert.doesNotMatch(scopesSrc, /`operator` is narrower than `admin`/);
});

test('openapi.yaml operator security scheme documents hub-admins -> hub-admin and retired operators/operator', () => {
  const description = openapi?.components?.securitySchemes?.operator?.description || '';
  assert.ok(description, 'components.securitySchemes.operator.description must exist');
  assert.doesNotMatch(description, /operators and hub-admins both/i);
  assert.doesNotMatch(description, /chart value of operator is the same role/i);
  assert.match(description, /hub-admins=hub-admin/);
  assert.match(description, /`hub-admins`\s*->\s*`hub-admin`/);
  assert.match(description, /`operators` group and `operator` role name are retired/);
  assert.match(description, /no group maps to admin/);
});

test('config.js OIDC human role comments match code rejecting retired operator role', () => {
  assert.deepEqual(OIDC_HUMAN_ROLES, ['hub-admin']);
  assert.doesNotMatch(configSrc, /`operator` is the retired name and is treated as `hub-admin`/);
  assert.doesNotMatch(configSrc, /`operator` is accepted so an older chart value still starts/);
  assert.match(configSrc, /The retired `operator` role name is rejected/);
});
