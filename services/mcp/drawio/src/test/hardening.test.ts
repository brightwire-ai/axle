import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { validateAndRepairDrawioXml } from '../hardening.js';

function compressDiagram(inner: string): string {
  return deflateRawSync(Buffer.from(encodeURIComponent(inner), 'utf8')).toString('base64');
}

function mxfileWithCompressed(inner: string): string {
  return `<mxfile><diagram id="d1" name="Page-1">${compressDiagram(inner)}</diagram></mxfile>`;
}

const HTML_LABEL_MODEL =
  '<mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="&lt;b&gt;Intake&lt;/b&gt;&lt;br&gt;&lt;i&gt;queue&lt;/i&gt;" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="40" y="40" width="140" height="70" as="geometry"/></mxCell><mxCell id="3" value="&lt;font style=&quot;font-size:12px&quot;&gt;Process&lt;/font&gt;" style="shape=image;image=img/lib/clip_art/computers/Server_128x128.png;html=1;imageAspect=0;" vertex="1" parent="1"><mxGeometry x="240" y="40" width="80" height="80" as="geometry"/></mxCell><mxCell id="4" style="edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;" edge="1" parent="1" source="2" target="3"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';

test('valid compressed diagram with HTML labels is accepted', () => {
  const res = validateAndRepairDrawioXml(mxfileWithCompressed(HTML_LABEL_MODEL));
  assert.equal(res.ok, true);
  assert.ok(res.xml.includes('<diagram'));
});

test('refuses an entity-encoded script in an html=1 label', () => {
  assert.throws(
    () =>
      validateAndRepairDrawioXml(
        '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="&lt;script&gt;void(0)&lt;/script&gt;" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"/></root></mxGraphModel></diagram></mxfile>',
      ),
    /script/i,
  );
});

test('refuses a numeric-entity scheme in a link attribute', () => {
  assert.throws(
    () =>
      validateAndRepairDrawioXml(
        '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><UserObject label="Docs" link="javascript&#58;void(0)" id="a"><mxCell style="rounded=1;" vertex="1" parent="1"/></UserObject></root></mxGraphModel></diagram></mxfile>',
      ),
    /script URI/i,
  );
});

test('refuses a compressed diagram that contains a script element', () => {
  assert.throws(
    () =>
      validateAndRepairDrawioXml(
        mxfileWithCompressed(
          '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><script>void(0)</script></root></mxGraphModel>',
        ),
      ),
    /script/i,
  );
});

test('refuses a compressed diagram that contains a DTD declaration', () => {
  assert.throws(
    () =>
      validateAndRepairDrawioXml(
        mxfileWithCompressed(
          '<!DOCTYPE foo [<!ENTITY x "y">]><mxGraphModel><root/></mxGraphModel>',
        ),
      ),
    /DTD|ENTITY/i,
  );
});

test('refuses an external URL in a style image= entry', () => {
  assert.throws(
    () =>
      validateAndRepairDrawioXml(
        '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="" style="shape=image;image=https://example.com/icon.png;html=1;" vertex="1" parent="1"/></root></mxGraphModel></diagram></mxfile>',
      ),
    /external/i,
  );
});

test('refuses an external URL in a link attribute', () => {
  assert.throws(
    () =>
      validateAndRepairDrawioXml(
        '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><UserObject label="Docs" link="https://example.com/docs" id="a"><mxCell style="rounded=1;" vertex="1" parent="1"/></UserObject></root></mxGraphModel></diagram></mxfile>',
      ),
    /external/i,
  );
});
