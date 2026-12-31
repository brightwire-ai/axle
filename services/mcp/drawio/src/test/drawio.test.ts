import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  getOfflineReference,
  MAX_XML_BYTES,
  searchOfflineShapes,
  validateAndRepairDrawioXml,
} from '../hardening.js';

const VALID_XML =
  '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="Client" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="120" height="60" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';

test('valid draw.io XML passes N6 checks and returns ok=true', () => {
  const res = validateAndRepairDrawioXml(VALID_XML);
  assert.equal(res.ok, true);
  assert.ok(res.xml.includes('<mxGraphModel>'));
});

test('refuses DTD/XXE, script, event handlers, javascript URIs, external URLs, depth cap, oversized, and bombs', () => {
  assert.throws(
    () => validateAndRepairDrawioXml('<!DOCTYPE foo [<!ENTITY x "y">]><mxfile/>'),
    /DTD|ENTITY/i,
  );
  assert.throws(
    () => validateAndRepairDrawioXml('<mxfile><script>alert(1)</script></mxfile>'),
    /script/i,
  );
  assert.throws(
    () => validateAndRepairDrawioXml('<mxfile><mxCell onclick="alert(1)"/></mxfile>'),
    /event handler/i,
  );
  assert.throws(
    () => validateAndRepairDrawioXml('<mxfile><UserObject link="javascript:alert(1)"/></mxfile>'),
    /script URI/i,
  );
  assert.throws(
    () =>
      validateAndRepairDrawioXml(
        '<mxfile><mxCell value="<img src=https://evil.test/x>"/></mxfile>',
      ),
    /external/i,
  );
  assert.throws(() => validateAndRepairDrawioXml('a'.repeat(MAX_XML_BYTES + 1)), /limit/i);
  let deep = '';
  for (let i = 0; i < 40; i += 1) deep += '<a>';
  for (let i = 0; i < 40; i += 1) deep += '</a>';
  assert.throws(() => validateAndRepairDrawioXml(deep), /depth/i);
  const bomb = deflateRawSync(Buffer.from('X'.repeat(200_000))).toString('base64');
  assert.throws(
    () => validateAndRepairDrawioXml(`<mxfile><diagram id="b">${bomb}</diagram></mxfile>`),
    /expansion|bounds/i,
  );
});

test('offline references and shape search work without network', () => {
  assert.ok(getOfflineReference('xml-essentials').length > 100);
  assert.ok(getOfflineReference('xml-reference').length > 100);
  assert.ok(getOfflineReference('mermaid-reference').length > 100);
  const hits = searchOfflineShapes('database');
  assert.ok(hits.length >= 1);
  assert.ok(hits[0].style.includes('cylinder'));
});

test('unterminated comments, CDATA, tags, and processing instructions fail closed or parse safely', () => {
  assert.throws(() => validateAndRepairDrawioXml('<mxfile><!-- open'), /unterminated XML comment/);
  assert.throws(() => validateAndRepairDrawioXml('<mxfile><![CDATA[ open'), /unterminated CDATA/);
  assert.throws(() => validateAndRepairDrawioXml('<mxfile'), /unterminated XML tag/);
  const withPi = validateAndRepairDrawioXml(
    '<?xml version="1.0"?><mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>',
  );
  assert.equal(withPi.ok, true);
});
