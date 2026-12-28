const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const b = require('../plugins/office-documents/dist/brand.js');
const office = require('../plugins/office-documents/dist/index.js');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==',
  'base64',
);
const profile = {
  schemaVersion: 1,
  company: 'Example Firm',
  revision: 1,
  status: 'DRAFT',
  colors: { primary: '#112233', secondary: '#334455', accent: '#DDAA33', muted: '#666666' },
  fonts: { heading: 'Georgia', body: 'Arial' },
  logo: null,
  approval: null,
};
async function workspace(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brand-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
async function write(root, p = profile) {
  await fs.writeFile(
    path.join(root, 'BRAND.md'),
    `# Brand\n\n\`\`\`axle-brand-v1\n${JSON.stringify(p)}\n\`\`\`\n`,
  );
}
function locked(p = profile) {
  return {
    ...p,
    status: 'LOCKED',
    approval: { by: 'owner', at: '2026-09-27T12:00:00Z', evidence: 'Approved revision 1' },
  };
}
test('canonical missing, draft, locked and preview behavior', async (t) => {
  const root = await workspace(t);
  assert.equal((await b.branding('approved', root)).profile, null);
  await write(root);
  assert.equal((await b.branding('approved', root)).profile, null);
  assert.equal((await b.branding('preview', root)).profile.status, 'DRAFT');
  await write(root, locked());
  assert.equal((await b.branding('approved', root)).profile.status, 'LOCKED');
  assert.equal((await b.branding('none', root)).profile, null);
});
test('rejects invalid approval, fields and legacy prose without silently claiming branding', async (t) => {
  for (const p of [
    { ...profile, status: 'LOCKED' },
    { ...profile, command: 'x' },
    { ...profile, colors: { ...profile.colors, primary: 'red' } },
    { ...profile, fonts: { heading: 'Bad\nfont', body: 'Arial' } },
  ])
    assert.throws(() => b.validateProfile(p));
  const root = await workspace(t);
  await fs.writeFile(path.join(root, 'BRAND.md'), '# Legacy\n## Colors\n|primary|#112233|');
  await assert.rejects(() => b.branding('approved', root), /migrate legacy/);
});
test('reader is separately authorized; logo staging refuses locked profile and verifies digest', async (t) => {
  const root = await workspace(t);
  await write(root);
  assert.equal(b.createReader({ agentId: 'reviewer' }, ['main'], root), null);
  assert.equal(b.createLogoTool({ agentId: 'reviewer' }, ['main'], root), null);
  assert.ok(b.createReader({ agentId: 'reviewer' }, ['reviewer'], root));
  const tool = b.createLogoTool({ agentId: 'main' }, ['main'], root);
  const r = await tool.execute('id', { png_base64: png.toString('base64') });
  assert.ok(!r.isError);
  const sha = JSON.parse(r.content[0].text).sha256;
  const p = locked({ ...profile, logo: { sha256: sha } });
  await write(root, p);
  assert.deepEqual((await b.branding('approved', root)).logo, png);
  assert.equal((await tool.execute('id', { png_base64: png.toString('base64') })).isError, true);
  await fs.writeFile(
    path.join(root, 'brand-logo.png'),
    Buffer.concat([png, Buffer.from('changed')]),
  );
  await assert.rejects(() => b.branding('approved', root), /checksum/);
});
test('fixed files refuse symlinks and unbounded logos', async (t) => {
  const root = await workspace(t);
  await fs.symlink('/etc/passwd', path.join(root, 'BRAND.md'));
  await assert.rejects(() => b.readProfile(root));
  assert.throws(() => b.validatePng(Buffer.alloc(600000)));
  const huge = Buffer.from(png);
  huge.writeUInt32BE(4000001, 16);
  assert.throws(() => b.validatePng(huge));
});
for (const format of ['docx', 'pptx'])
  test(`branded ${format} embeds exact PNG and distinct heading/body fonts and colors`, async () => {
    const p = locked({
      ...profile,
      logo: { sha256: b.validatePng(png) },
      footerText: 'Example footer',
    });
    const bytes = await office.render(
      {
        format,
        name: `Brand.${format}`,
        site_id: 'site',
        drive_id: 'drive',
        content: '# Brand Heading\nBody text\n- List item',
      },
      path.resolve(__dirname, '../groups/office/skills'),
      { profile: p, logo: png },
    );
    execFileSync(
      '/usr/bin/python3',
      [
        '-c',
        `import sys,io,zipfile,xml.etree.ElementTree as E
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None
xml=''.join(z.read(n).decode() for n in z.namelist() if n.endswith('.xml'))
assert 'Georgia' in xml and 'Arial' in xml
assert '112233' in xml and '334455' in xml
assert any(z.read(n).hex() == '${png.toString('hex')}' for n in z.namelist() if '/media/' in n)
for n in z.namelist():
 if n.endswith('.xml') or n.endswith('.rels'): E.fromstring(z.read(n))
${format === 'docx' ? "assert 'Example footer' in xml; assert 'word/header1.xml' in z.namelist()" : ''}`,
      ],
      { input: bytes },
    );
  });
test('draft preview names are conspicuous; tool reports standard-style fallback', async () => {
  const a = {
    format: 'docx',
    name: 'Memo.docx',
    content: '# Memo',
    site_id: 'site',
    drive_id: 'drive',
  };
  assert.throws(() => office.validate({ ...a, brand_mode: 'preview' }), /DRAFT-/);
  const tool = office.createTool({ agentId: 'main' }, ['main'], {
    branding: async () => ({
      profile: null,
      notice: 'Branding: standard styles; awaiting owner approval.',
    }),
    render: async () => Buffer.from('PK'),
    upload: async () => ({ content: [{ type: 'text', text: 'saved' }] }),
  });
  assert.match((await tool.execute('id', a)).content[1].text, /awaiting owner/);
});

test('registration supports migrated main workspace without arbitrary file roots or write grants', () => {
  const registered = [];
  office.register({
    pluginConfig: {
      brandWorkspace: '/home/node/.openclaw/workspace',
      allowedAgents: [],
      brandReaders: ['main', 'sophia-marketing'],
    },
    registerTool: (f, o) => registered.push([f, o]),
  });
  assert.equal(
    registered.find(([, o]) => o.name === 'brand_profile_get')[0]({ agentId: 'sophia-marketing' })
      .name,
    'brand_profile_get',
  );
  assert.equal(
    registered.find(([, o]) => o.name === 'office_document_save')[0]({ agentId: 'main' }),
    null,
  );
  assert.equal(
    registered.find(([, o]) => o.name === 'brand_logo_import')[0]({ agentId: 'main' }),
    null,
  );
  assert.throws(
    () => office.register({ pluginConfig: { brandWorkspace: '/etc' }, registerTool() {} }),
    /Unsupported/,
  );
});
