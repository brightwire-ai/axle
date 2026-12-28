import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { RenderAuth } from '../src/auth.js';
import { analyzeDrawio, buildDrawioSvg, parseDrawio, parseXml } from '../src/drawio.js';
import { FairScheduler } from '../src/scheduler.js';
import { createRenderServer } from '../src/server.js';
import { assertSvgSafe } from '../src/svgsafe.js';
import { DRAWIO_MAX_BYTES, drawioRequest } from '../src/validate.js';
import { keys, renderToken } from './helpers.js';

const wrap = (cells, attrs = '') =>
  `<mxfile><diagram id="d1" name="Main"><mxGraphModel ${attrs}><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`;

// 6 clean fixtures (multi-shape, swimlane containment, edge label, compressed, UserObject, orthogonal routing)
const CLEAN_FIXTURES = {
  simpleFlow: wrap(
    '<mxCell id="a" value="Start" style="rounded=1;fillColor=#dbeafe;" vertex="1" parent="1"><mxGeometry x="20" y="40" width="120" height="50" as="geometry"/></mxCell>' +
      '<mxCell id="b" value="End" style="ellipse;fillColor=#dcfce7;" vertex="1" parent="1"><mxGeometry x="220" y="40" width="120" height="50" as="geometry"/></mxCell>' +
      '<mxCell id="e1" value="next" style="edgeStyle=orthogonalEdgeStyle;" edge="1" source="a" target="b" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>',
  ),
  swimlaneContainment: wrap(
    '<mxCell id="lane" value="Backend" style="swimlane;startSize=28;fillColor=#f8fafc;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="380" height="180" as="geometry"/></mxCell>' +
      '<mxCell id="api" value="API" style="rounded=1;" vertex="1" parent="lane"><mxGeometry x="20" y="50" width="120" height="60" as="geometry"/></mxCell>' +
      '<mxCell id="db" value="DB" style="shape=cylinder;" vertex="1" parent="lane"><mxGeometry x="220" y="50" width="100" height="70" as="geometry"/></mxCell>' +
      '<mxCell id="e1" edge="1" source="api" target="db" parent="lane"><mxGeometry relative="1" as="geometry"/></mxCell>',
  ),
  edgeLabelNotZeroSize: wrap(
    '<mxCell id="a" value="Client" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="120" height="50" as="geometry"/></mxCell>' +
      '<mxCell id="b" value="Server" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="260" y="20" width="120" height="50" as="geometry"/></mxCell>' +
      '<mxCell id="e1" style="edgeStyle=orthogonalEdgeStyle;" edge="1" source="a" target="b" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>' +
      '<mxCell id="el1" value="HTTPS" style="edgeLabel;html=1;" vertex="1" parent="e1"><mxGeometry relative="1" as="geometry"/></mxCell>',
  ),
  userObjectWrapper: wrap(
    '<UserObject id="u1" label="Gateway" tooltip="Ingress node" link="https://example.com/docs">' +
      '<mxCell style="rounded=1;fillColor=#fef3c7;" vertex="1" parent="1"><mxGeometry x="30" y="30" width="140" height="60" as="geometry"/></mxCell>' +
      '</UserObject>' +
      '<object id="u2" label="Worker">' +
      '<mxCell style="hexagon;" vertex="1" parent="1"><mxGeometry x="250" y="30" width="140" height="60" as="geometry"/></mxCell>' +
      '</object>' +
      '<mxCell id="e1" edge="1" source="u1" target="u2" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>',
  ),
  compressedDiagram: (() => {
    const inner =
      '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
      '<mxCell id="a" value="Compressed A" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="140" height="50" as="geometry"/></mxCell>' +
      '<mxCell id="b" value="Compressed B" style="rhombus;" vertex="1" parent="1"><mxGeometry x="220" y="10" width="120" height="70" as="geometry"/></mxCell>' +
      '<mxCell id="e1" edge="1" source="a" target="b" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>' +
      '</root></mxGraphModel>';
    const compressed = deflateRawSync(Buffer.from(encodeURIComponent(inner))).toString('base64');
    return `<mxfile><diagram id="c1" name="Compressed">${compressed}</diagram></mxfile>`;
  })(),
  routedWaypoints: wrap(
    '<mxCell id="a" value="Producer" style="parallelogram;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="130" height="50" as="geometry"/></mxCell>' +
      '<mxCell id="b" value="Consumer" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="240" y="120" width="130" height="50" as="geometry"/></mxCell>' +
      '<mxCell id="e1" value="events" style="edgeStyle=orthogonalEdgeStyle;" edge="1" source="a" target="b" parent="1">' +
      '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="195" y="45"/><mxPoint x="195" y="145"/></Array></mxGeometry></mxCell>',
  ),
};

// 6 seeded-defect fixtures
const DEFECT_FIXTURES = {
  nodeOverlap: {
    xml: wrap(
      '<mxCell id="a" value="Alpha" vertex="1" parent="1"><mxGeometry x="20" y="20" width="120" height="60" as="geometry"/></mxCell>' +
        '<mxCell id="b" value="Beta" vertex="1" parent="1"><mxGeometry x="80" y="40" width="120" height="60" as="geometry"/></mxCell>',
    ),
    expectCheck: 'node_overlap',
  },
  zeroSizeVertex: {
    xml: wrap(
      '<mxCell id="z" value="Empty" vertex="1" parent="1"><mxGeometry x="20" y="20" width="0" height="40" as="geometry"/></mxCell>',
    ),
    expectCheck: 'zero_size',
  },
  outOfBounds: {
    xml: wrap(
      '<mxCell id="o" value="Outside" vertex="1" parent="1"><mxGeometry x="-30" y="20" width="100" height="50" as="geometry"/></mxCell>',
    ),
    expectCheck: 'out_of_bounds',
  },
  danglingEdge: {
    xml: wrap(
      '<mxCell id="a" value="Only" vertex="1" parent="1"><mxGeometry x="20" y="20" width="100" height="50" as="geometry"/></mxCell>' +
        '<mxCell id="e1" edge="1" source="a" target="missing" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>',
    ),
    expectCheck: 'dangling_connection',
  },
  disconnectedEdge: {
    xml: wrap(
      '<mxCell id="a" value="Node" vertex="1" parent="1"><mxGeometry x="20" y="20" width="100" height="50" as="geometry"/></mxCell>' +
        '<mxCell id="e1" edge="1" source="a" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>',
    ),
    expectCheck: 'disconnected_edge',
  },
  labelOverflow: {
    xml: wrap(
      '<mxCell id="t" value="Supercalifragilisticexpialidocious" vertex="1" parent="1"><mxGeometry x="20" y="20" width="50" height="24" as="geometry"/></mxCell>',
    ),
    expectCheck: 'label_overflow',
  },
};

test('all 6 clean draw.io fixtures pass geometry checks and produce safe SVG with routed edges & labels', () => {
  for (const [name, xml] of Object.entries(CLEAN_FIXTURES)) {
    const parsed = parseDrawio(xml);
    const analysis = analyzeDrawio(parsed);
    assert.equal(analysis.summary.errors, 0, `${name}: ${JSON.stringify(analysis.checks)}`);
    assert.equal(analysis.summary.status, 'pass', name);
    assert.equal(analysis.summary.unmeasuredCount, 0, name);
    const svg = buildDrawioSvg(analysis);
    assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'), name);
    assertSvgSafe(svg);
    assert.match(svg, /<path data-edge-id=/, `${name} should render routed edges`);
  }
  // Verify edge label renders and is not flagged as zero_size
  const elAnalysis = analyzeDrawio(parseDrawio(CLEAN_FIXTURES.edgeLabelNotZeroSize));
  assert.ok(!elAnalysis.checks.some((c) => c.id === 'zero_size'));
  assert.match(buildDrawioSvg(elAnalysis), /HTTPS/);
  // Verify swimlane child does not trigger node_overlap
  const laneAnalysis = analyzeDrawio(parseDrawio(CLEAN_FIXTURES.swimlaneContainment));
  assert.ok(!laneAnalysis.checks.some((c) => c.id === 'node_overlap'));
});

test('all 6 seeded-defect fixtures are detected deterministically', () => {
  for (const [name, { xml, expectCheck }] of Object.entries(DEFECT_FIXTURES)) {
    const analysis = analyzeDrawio(parseDrawio(xml));
    assert.ok(
      analysis.checks.some((c) => c.id === expectCheck),
      `${name}: expected ${expectCheck}, got ${JSON.stringify(analysis.checks)}`,
    );
  }
});

test('custom unmeasured shape reports summary.status = partial', () => {
  const xml = wrap(
    '<mxCell id="c" value="Icon" style="shape=mxgraph.aws4.resourceIcon;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="80" height="80" as="geometry"/></mxCell>',
  );
  const analysis = analyzeDrawio(parseDrawio(xml));
  assert.equal(analysis.summary.unmeasuredCount, 1);
  assert.equal(analysis.summary.status, 'partial');
});

test('refuses DTD/XXE, unsafe labels, script links, depth cap, and expansion bomb', () => {
  assert.throws(
    () => parseXml('<!DOCTYPE foo [<!ENTITY xxe "boom">]><mxfile/>'),
    /DTD|DOCTYPE|ENTITY/i,
  );
  assert.throws(
    () =>
      parseDrawio(
        wrap(
          '<mxCell id="a" value="&lt;script&gt;alert(1)&lt;/script&gt;" vertex="1" parent="1"><mxGeometry x="1" y="1" width="100" height="50" as="geometry"/></mxCell>',
        ),
      ),
    /unsafe/i,
  );
  assert.throws(
    () =>
      parseDrawio(
        wrap(
          '<UserObject id="a" label="Ok" link="javascript:alert(1)"><mxCell vertex="1" parent="1"><mxGeometry x="1" y="1" width="100" height="50" as="geometry"/></mxCell></UserObject>',
        ),
      ),
    /unsafe link/i,
  );
  assert.throws(
    () =>
      parseDrawio(
        wrap(
          '<mxCell id="a" value="&lt;img src=&quot;https://evil.example/x.png&quot;&gt;" vertex="1" parent="1"><mxGeometry x="1" y="1" width="100" height="50" as="geometry"/></mxCell>',
        ),
      ),
    /unsafe/i,
  );
  // Depth cap
  let deep = '';
  for (let i = 0; i < 40; i += 1) deep += '<a>';
  for (let i = 0; i < 40; i += 1) deep += '</a>';
  assert.throws(() => parseXml(deep), /nesting depth/i);
  // Compressed expansion ratio bomb (>10x and >64 KiB)
  const bomb = deflateRawSync(Buffer.from('A'.repeat(200_000))).toString('base64');
  assert.throws(
    () => parseDrawio(`<mxfile><diagram id="b">${bomb}</diagram></mxfile>`),
    /expansion ratio|size limit/i,
  );
});

test('validate.drawioRequest enforces 413 byte limit and rejects unknown keys', () => {
  assert.throws(
    () => drawioRequest({ xml: 'a'.repeat(DRAWIO_MAX_BYTES + 1) }),
    (err) => err.status === 413,
  );
  assert.throws(
    () => drawioRequest({ xml: '<mxfile/>', bogus: true }),
    (err) => err.status === 400,
  );
});

test('POST /v1/drawio enforces tenant isolation, 413, and content-free audit logging', async () => {
  const lines = [];
  const server = createRenderServer({
    auth: new RenderAuth({ keys: [keys.publicKey] }),
    scheduler: new FairScheduler({ concurrency: 1 }),
    mermaid: {
      render: async () => {
        throw new Error('unused');
      },
    },
    html: {
      render: async () => {
        throw new Error('unused');
      },
    },
    drawio: {
      render: async () => ({
        artifact: {
          mimeType: 'image/png',
          data: Buffer.alloc(105 * 1024, 0x41),
          width: 200,
          height: 100,
        },
        preview: { mimeType: 'image/png', data: Buffer.from('prev'), width: 100, height: 50 },
        checks: [],
        summary: {
          status: 'pass',
          errors: 0,
          warnings: 0,
          nodes: 2,
          edges: 1,
          measuredCount: 3,
          unmeasuredCount: 0,
          defectCount: 0,
          byKind: {},
        },
        engine: { drawio: 'axle-native-1' },
      }),
    },
    audit: (event, fields) => lines.push({ event, ...fields }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await fetch(`${base}/v1/drawio`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${renderToken()}`,
      },
      body: JSON.stringify({ tenant: 'acme', xml: CLEAN_FIXTURES.simpleFlow }),
    });
    assert.equal(ok.status, 200);
    const rawText = await ok.text();
    const summaryIdx = rawText.indexOf('"summary"');
    const checksIdx = rawText.indexOf('"checks"');
    const artifactIdx = rawText.indexOf('"artifact"');
    const bytesIdx = rawText.indexOf('"bytes"', artifactIdx);
    const base64Idx = rawText.indexOf('"base64"', artifactIdx);
    assert.ok(summaryIdx !== -1 && summaryIdx < artifactIdx, 'summary must precede artifact');
    assert.ok(checksIdx !== -1 && checksIdx < artifactIdx, 'checks must precede artifact');
    assert.ok(summaryIdx < 2048, `summary offset ${summaryIdx} must be < 2048`);
    assert.ok(
      bytesIdx !== -1 && base64Idx !== -1 && bytesIdx < base64Idx,
      'bytes must precede base64',
    );
    const body = JSON.parse(rawText);
    assert.equal(body.kind, 'drawio');
    assert.equal(body.summary.status, 'pass');
    assert.doesNotMatch(JSON.stringify(lines), /"Start"|"End"|mxfile|mxGraphModel/i);

    const cross = await fetch(`${base}/v1/drawio`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${renderToken()}`,
      },
      body: JSON.stringify({ tenant: 'globex', xml: CLEAN_FIXTURES.simpleFlow }),
    });
    assert.equal(cross.status, 403);
    assert.equal((await cross.json()).code, 'tenant_mismatch');

    const unauth = await fetch(`${base}/v1/drawio`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenant: 'acme', xml: CLEAN_FIXTURES.simpleFlow }),
    });
    assert.equal(unauth.status, 401);

    const big = await fetch(`${base}/v1/drawio`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${renderToken()}`,
      },
      body: JSON.stringify({ tenant: 'acme', xml: 'x'.repeat(DRAWIO_MAX_BYTES + 10) }),
    });
    assert.equal(big.status, 413);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
