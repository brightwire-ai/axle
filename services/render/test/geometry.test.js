import assert from 'node:assert/strict';
import test from 'node:test';
import {
  diagramChecks,
  edgeCrossings,
  intersectArea,
  overflow,
  segmentIntersection,
  summarize,
} from '../src/geometry.js';

const box = (x, y, w, h) => ({ x, y, w, h });
const node = (id, b, extra = {}) => ({
  id,
  box: b,
  shape: b,
  label: box(b.x + 4, b.y + 4, b.w - 8, b.h - 8),
  clipped: false,
  ...extra,
});
const ids = (checks) => checks.map((c) => c.id).sort();

test('rectangle and segment primitives', () => {
  assert.equal(intersectArea(box(0, 0, 10, 10), box(5, 5, 10, 10)), 25);
  assert.equal(
    intersectArea(box(0, 0, 10, 10), box(10, 0, 10, 10)),
    0,
    'touching is not overlapping',
  );
  assert.equal(overflow(box(0, 0, 12, 5), box(0, 0, 10, 10)), 2);
  assert.equal(overflow(box(1, 1, 5, 5), box(0, 0, 10, 10)), 0);
  assert.deepEqual(segmentIntersection([0, 0], [10, 10], [0, 10], [10, 0]), [5, 5]);
  assert.equal(segmentIntersection([0, 0], [10, 0], [0, 1], [10, 1]), null, 'parallel');
  assert.equal(segmentIntersection([0, 0], [4, 4], [6, 0], [10, -4]), null, 'disjoint');
});

test('a clean diagram has no checks', () => {
  const m = {
    canvas: { w: 400, h: 200 },
    nodes: [node('a', box(0, 0, 100, 40)), node('b', box(200, 0, 100, 40))],
    edgeLabels: [{ id: 'l1', box: box(120, 5, 40, 20) }],
    edges: [
      {
        id: 'e1',
        points: [
          [100, 20],
          [200, 20],
        ],
      },
    ],
  };
  assert.deepEqual(diagramChecks(m), []);
});

test('each seeded geometric defect class is flagged (PRD F3 / Q6)', () => {
  const m = {
    canvas: { w: 5000, h: 300 },
    nodes: [
      node('overlapA', box(0, 0, 100, 40)),
      node('overlapB', box(50, 10, 100, 40)),
      node('spill', box(300, 0, 60, 40), { label: box(300, 0, 90, 20) }),
      node('cut', box(500, 0, 60, 40), { clipped: true }),
      ...Array.from({ length: 20 }, (_, i) => node(`n${i}`, box(700 + i * 120, 200, 100, 40))),
    ],
    edgeLabels: [{ id: 'onNode', box: box(310, 10, 30, 10) }],
    edges: [
      {
        id: 'x1',
        points: [
          [0, 100],
          [100, 200],
        ],
      },
      {
        id: 'x2',
        points: [
          [0, 200],
          [100, 100],
        ],
      },
    ],
  };
  const checks = diagramChecks(m, { maxEdge: 4096, maxNodes: 20 });
  assert.deepEqual(
    [...new Set(ids(checks))],
    [
      'canvas_too_large',
      'edge_crossing',
      'edge_label_overlap',
      'label_clipped',
      'label_overflow',
      'node_overlap',
      'too_many_nodes',
    ],
  );
  assert.deepEqual(summarize(checks), { errors: 4, warnings: 3 });
  for (const c of checks) assert.ok(['error', 'warn'].includes(c.severity) && c.message);
});

test('edges that meet at a shared node are not crossings; a real crossing is counted once', () => {
  const fanOut = [
    {
      id: 'e1',
      points: [
        [0, 0],
        [50, 50],
        [100, 100],
      ],
    },
    {
      id: 'e2',
      points: [
        [0, 0],
        [50, -50],
        [100, -100],
      ],
    },
  ];
  assert.equal(edgeCrossings(fanOut).length, 0);
  const cross = [
    {
      id: 'e1',
      points: [
        [0, 0],
        [50, 50],
        [100, 100],
      ],
    },
    {
      id: 'e2',
      points: [
        [0, 100],
        [50, 50.5],
        [100, 0],
      ],
    },
  ];
  assert.equal(edgeCrossings(cross).length, 1);
});
