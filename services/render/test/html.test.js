import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSelfContained,
  externalReferences,
  GotenbergClient,
  gotenbergFields,
  HtmlEngine,
  pdfPreviews,
  pngSize,
} from '../src/html.js';
import { assertSvgSafe } from '../src/svgsafe.js';
import { htmlRequest } from '../src/validate.js';

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const dataPng = `data:image/png;base64,${PNG_1x1.toString('base64')}`;

test('a self-contained invoice passes: data: images and fonts, fragments, navigational links', () => {
  const html = `<!doctype html><html><head><style>@font-face{font-family:X;src:url(${dataPng})} .logo{background:url('${dataPng}')}</style></head>
    <body><img src="${dataPng}" alt="logo"><svg><use href="#icon"/></svg><a href="https://example.test/pay">Pay online</a>
    <img srcset="${dataPng} 1x, ${dataPng} 2x"></body></html>`;
  assert.deepEqual(externalReferences(html), []);
  assert.doesNotThrow(() => assertSelfContained(html));
});

test('every fetchable reference that is not data: or #fragment is refused, never fetched', () => {
  const cases = [
    '<img src="https://tracker.example/x.png">',
    '<img src="//cdn.example/x.png">',
    '<img src="logo.png">',
    '<img src="file:///etc/passwd">',
    '<img src=&#104;ttps://obfuscated.example/x.png>',
    '<link rel="stylesheet" href="https://cdn.example/a.css">',
    '<base href="https://example.test/">',
    '<svg><image href="https://example.test/a.png"/></svg>',
    '<svg><use xlink:href="sprite.svg#a"/></svg>',
    '<object data="https://example.test/a.pdf"></object>',
    '<iframe srcdoc="<img src=x>"></iframe>',
    '<video poster="https://example.test/p.jpg"></video>',
    '<meta http-equiv="refresh" content="0;url=https://example.test">',
    '<style>@import "https://example.test/a.css";</style>',
    '<div style="background:url(https://example.test/bg.png)"></div>',
    '<style>.x{background:url(\\68ttps://example.test)}</style>',
    '<img srcset="https://example.test/a.png 1x">',
    '<form action="https://example.test/post"></form>',
  ];
  for (const html of cases) {
    assert.ok(externalReferences(html).length > 0, html);
    assert.throws(
      () => assertSelfContained(html),
      (err) =>
        err.status === 422 &&
        err.code === 'external_reference' &&
        err.details.references.length > 0,
      html,
    );
  }
});

test('Gotenberg fields carry paper, margins and print options; page JS stays the container flag', () => {
  const f = gotenbergFields(
    htmlRequest({ html: '<p/>', paper: 'Letter', landscape: true, marginsIn: { top: 1 } }),
  );
  assert.equal(f.paperWidth, '8.5');
  assert.equal(f.paperHeight, '11');
  assert.equal(f.marginTop, '1');
  assert.equal(f.landscape, 'true');
  assert.equal(f.printBackground, 'true');
  assert.equal(f.emulatedMediaType, 'print');
  assert.equal(f.skipNetworkIdleEvent, 'true');
  for (const renamed of [
    'generateTaggedPdf',
    'generateDocumentOutline',
    'nativePageRanges',
    'pdfa',
    'pdfua',
  ]) {
    assert.equal(
      Object.hasOwn(f, renamed),
      false,
      `Gotenberg 9 rejects renamed or staged field ${renamed}`,
    );
  }
});

test('Gotenberg client: multipart index.html, typed failures, PDF magic checked', async () => {
  let seen;
  const ok = new GotenbergClient({
    url: 'http://g:3000/',
    fetch: async (url, init) => {
      seen = { url, init };
      return new Response(Buffer.from('%PDF-1.7 fake'));
    },
  });
  const pdf = await ok.convert(htmlRequest({ html: '<p>x</p>' }), { traceId: 't1' });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(seen.url, 'http://g:3000/forms/chromium/convert/html');
  assert.equal(seen.init.headers['Gotenberg-Trace'], 't1');
  const file = seen.init.body.get('files');
  assert.equal(file.name, 'index.html');
  assert.equal(await file.text(), '<p>x</p>');

  const busy = new GotenbergClient({ fetch: async () => new Response('', { status: 503 }) });
  await assert.rejects(busy.convert(htmlRequest({ html: '<p/>' })), (e) => e.code === 'busy');
  const down = new GotenbergClient({
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(
    down.convert(htmlRequest({ html: '<p/>' })),
    (e) => e.code === 'engine_unavailable' && e.status === 503,
  );
  const junk = new GotenbergClient({ fetch: async () => new Response('<html>') });
  await assert.rejects(
    junk.convert(htmlRequest({ html: '<p/>' })),
    (e) => e.code === 'engine_unavailable',
  );
});

test('previews: page count from pdfinfo, PNG strips from pdftoppm at <= 1200 px, scratch removed', async () => {
  const calls = [];
  let workDir = '';
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'pdfinfo') return { stdout: 'Title: x\nPages:          12\n' };
    const prefix = args[args.length - 1];
    workDir = prefix.replace(/\/p$/, '');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(`${prefix}-01.png`, PNG_1x1);
    await writeFile(`${prefix}-02.png`, PNG_1x1);
    return { stdout: '' };
  };
  const out = await pdfPreviews(Buffer.from('%PDF-'), { pages: 2, exec });
  assert.equal(out.pages, 12);
  assert.deepEqual(
    out.previews.map((p) => [p.page, p.width, p.height]),
    [
      [1, 1, 1],
      [2, 1, 1],
    ],
  );
  assert.deepEqual(calls[1].slice(0, 7), ['pdftoppm', '-png', '-f', '1', '-l', '2', '-scale-to']);
  assert.equal(calls[1][7], '1200');
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(workDir), false);
  assert.deepEqual(pngSize(PNG_1x1), { width: 1, height: 1 });
});

test('HtmlEngine refuses an external reference before calling Gotenberg', async () => {
  let called = false;
  const engine = new HtmlEngine({
    gotenberg: {
      convert: async () => {
        called = true;
        return Buffer.from('%PDF-');
      },
      version: async () => '8',
    },
    previews: async () => ({ pages: 1, previews: [] }),
  });
  await assert.rejects(
    engine.render(htmlRequest({ html: '<img src="https://x.example/a.png">' })),
    (e) => e.code === 'external_reference',
  );
  assert.equal(called, false, 'zero network attempts: the engine never saw the document');
  const out = await engine.render(htmlRequest({ html: '<p>ok</p>' }));
  assert.equal(out.artifact.pages, 1);
});

test('SVG safety net fails closed on anything active or external', () => {
  assert.doesNotThrow(() =>
    assertSvgSafe(
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@font-face{src:url(data:font/woff2;base64,AA)} .m{marker-end:url(#arrow)}</style><use href="#a"/><image href="data:image/png;base64,AA"/></svg>',
    ),
  );
  for (const bad of [
    '<svg><script>1</script></svg>',
    '<svg onload="x()"></svg>',
    '<svg><image href="https://x/a.png"/></svg>',
    '<svg><style>@import "x.css";</style></svg>',
    '<svg><a href="javascript:alert(1)"/></svg>',
    '<svg><g style="fill:url(https://x/p)"/></svg>',
  ]) {
    assert.throws(
      () => assertSvgSafe(bad),
      (e) => e.code === 'engine_unavailable',
      bad,
    );
  }
});
