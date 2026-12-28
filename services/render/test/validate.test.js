import assert from 'node:assert/strict';
import test from 'node:test';
import { mermaidConfig, mermaidError } from '../src/mermaid.js';
import { htmlRequest, MERMAID_MAX_BYTES, mermaidRequest } from '../src/validate.js';

const code = (fn) => {
  try {
    fn();
  } catch (err) {
    return `${err.status} ${err.code}`;
  }
  return 'ok';
};

test('mermaid defaults: PNG at 2x, platform theme, dagre, white, 4096 px cap, 20 node style cap', () => {
  const r = mermaidRequest({ tenant: 'acme', source: 'flowchart TD\n a --> b' });
  assert.deepEqual(
    { ...r, source: undefined },
    {
      source: undefined,
      format: 'png',
      scale: 2,
      theme: 'default',
      themeVariables: {},
      layout: 'dagre',
      background: 'white',
      maxEdge: 4096,
      maxNodes: 20,
    },
  );
});

test('mermaid refusals: unknown field, closed sets, 64 KB cap, sandbox directives', () => {
  assert.equal(
    code(() => mermaidRequest({ source: 'graph TD;a-->b', url: 'x' })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => mermaidRequest({ source: 'graph TD;a-->b', format: 'jpg' })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => mermaidRequest({ source: 'graph TD;a-->b', scale: 3 })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => mermaidRequest({ source: '' })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => mermaidRequest({ source: 'x'.repeat(MERMAID_MAX_BYTES + 1) })),
    '413 too_large',
  );
  assert.equal(
    code(() =>
      mermaidRequest({ source: '%%{init: {"securityLevel": "loose"}}%%\ngraph TD;a-->b' }),
    ),
    '400 invalid_request',
  );
  assert.equal(
    code(() =>
      mermaidRequest({
        source: "%%{init: {'themeCSS': '@import url(https://x)'}}%%\ngraph TD;a-->b",
      }),
    ),
    '400 invalid_request',
  );
  assert.equal(
    code(() => mermaidRequest({ source: '%%{init: {"theme": "forest"}}%%\ngraph TD;a-->b' })),
    'ok',
  );
});

test('brand theme maps the brand.json diagram block to themeVariables; colours and fonts are closed', () => {
  const r = mermaidRequest({
    source: 'graph TD;a-->b',
    theme: 'brand',
    brand: { primaryColor: '#123456', lineColor: '#abc', fontFamily: 'Inter' },
  });
  assert.equal(r.themeVariables.primaryColor, '#123456');
  assert.match(r.themeVariables.fontFamily, /^"Inter"/);
  assert.equal(mermaidConfig(r).theme, 'base');
  assert.equal(
    code(() =>
      mermaidRequest({ source: 'graph TD;a-->b', theme: 'brand', brand: { primaryColor: 'red' } }),
    ),
    '400 invalid_request',
  );
  assert.equal(
    code(() =>
      mermaidRequest({
        source: 'graph TD;a-->b',
        theme: 'brand',
        brand: { fontFamily: 'Comic Sans MS' },
      }),
    ),
    '400 invalid_request',
  );
  assert.equal(
    code(() =>
      mermaidRequest({
        source: 'graph TD;a-->b',
        theme: 'brand',
        brand: { backgroundImage: '#fff' },
      }),
    ),
    '400 invalid_request',
  );
  assert.equal(
    code(() => mermaidRequest({ source: 'graph TD;a-->b', theme: 'brand' })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => mermaidRequest({ source: 'graph TD;a-->b', brand: { primaryColor: '#fff' } })),
    '400 invalid_request',
  );
});

test('the renderer always runs mermaid strict, whatever the request', () => {
  const cfg = mermaidConfig(mermaidRequest({ source: 'graph TD;a-->b', layout: 'elk' }));
  assert.equal(cfg.securityLevel, 'strict');
  assert.equal(cfg.layout, 'elk');
  assert.equal(cfg.flowchart.useMaxWidth, false);
});

test('mermaid errors become typed parse errors without stack or paths', () => {
  const err = mermaidError(
    new Error(
      "Error: Parse error on line 2:\nflowchart TD a-->>>b(\n-----------------^\nExpecting 'AMP', got 'TAGEND'\nParser.parseError (https://mermaid-cli-intercept.invalid/app/node_modules/x.mjs:1:2)\n    at #evaluate (file:///app/x.js:1:1)",
    ),
  );
  assert.equal(err.status, 422);
  assert.equal(err.code, 'parse_error');
  assert.doesNotMatch(err.message, /intercept|node_modules|file:/);
  assert.match(err.message, /Parse error on line 2/);
  assert.equal(mermaidError(new Error('Protocol error: Target closed')).code, 'engine_unavailable');
});

test('html defaults and bounds', () => {
  const r = htmlRequest({ tenant: 'acme', html: '<p>x</p>' });
  assert.deepEqual(
    { ...r, html: undefined },
    {
      html: undefined,
      paper: 'A4',
      landscape: false,
      margins: { top: 0.4, right: 0.4, bottom: 0.4, left: 0.4 },
      printBackground: true,
      preferCssPageSize: false,
      scale: 1,
      previews: 3,
    },
  );
  assert.equal(
    code(() => htmlRequest({ html: '<p>x</p>', previews: 11 })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => htmlRequest({ html: '<p>x</p>', marginsIn: { gutter: 1 } })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => htmlRequest({ html: '<p>x</p>', paper: 'A0' })),
    '400 invalid_request',
  );
  assert.equal(
    code(() => htmlRequest({ html: '<p>x</p>', previews: 5 }, { maxPreviewPages: 4 })),
    '400 invalid_request',
  );
  assert.equal(htmlRequest({ html: '<p>x</p>', marginsIn: { top: 1 } }).margins.top, 1);
});
