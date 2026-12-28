import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkDocxSavePreflight,
  DEFAULT_NEUTRAL_INSTRUCTION,
  decideChannelReply,
  normalizeWordPreflightPolicy,
  SAVE_FIELDS,
} from '../src/word-request-preflight.js';

// Fictional test data only.
const SUPPLIER = 'Halvern Fasteners';
const PERCENTAGE = '12.5%';
const CANDIDATE = `Draft: ${SUPPLIER} agreed to a ${PERCENTAGE} discount.`;
const CONTEXT = 'ctx-a';

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function guardPolicy(extra = {}) {
  return { enabled: true, channelAudienceGuard: true, ...extra };
}

function reply(overrides = {}) {
  return decideChannelReply({
    policy: guardPolicy(),
    surface: 'channel',
    directedMention: false,
    audienceVerified: false,
    confirmedPrivate: false,
    candidateReply: CANDIDATE,
    ...overrides,
  });
}

const FIELD_VALUES = {
  workReference: 'WR-0042 secret reference',
  reviewer: 'Rowan Example',
  requester: 'Avery Sample',
  purpose: 'Quarterly supplier summary',
  audience: 'Procurement leads',
  destination: 'Shared drafts folder',
};

function freshFields(overrides = {}) {
  const fields = {};
  for (const name of SAVE_FIELDS) {
    fields[name] = { value: FIELD_VALUES[name], checked: true, stale: false, contextId: CONTEXT };
  }
  for (const [name, patch] of Object.entries(overrides)) {
    if (patch === undefined) delete fields[name];
    else fields[name] = { ...fields[name], ...patch };
  }
  return fields;
}

function save(overrides = {}) {
  return checkDocxSavePreflight({
    policy: { enabled: true, requiredSaveFields: [...SAVE_FIELDS] },
    format: 'docx',
    fields: freshFields(),
    currentContextId: CONTEXT,
    personVerified: true,
    ...overrides,
  });
}

test('exports the save fields in order and a clean default instruction', () => {
  assert.deepEqual(SAVE_FIELDS, [
    'workReference',
    'reviewer',
    'requester',
    'purpose',
    'audience',
    'destination',
  ]);
  assert.ok(Object.isFrozen(SAVE_FIELDS));
  assert.equal(
    DEFAULT_NEUTRAL_INSTRUCTION,
    'Please continue this request in a private chat with the assistant.',
  );
});

test('policy off: normalizes to disabled', () => {
  for (const raw of [null, undefined, {}, { enabled: false }, 'on', 1, [], { enabled: 'true' }]) {
    assert.deepEqual(normalizeWordPreflightPolicy(raw), {
      enabled: false,
      channelAudienceGuard: false,
      requiredSaveFields: [],
      neutralInstruction: DEFAULT_NEUTRAL_INSTRUCTION,
      invalid: [],
    });
  }
  // Guard and required fields are ignored while disabled.
  const off = normalizeWordPreflightPolicy({
    enabled: false,
    channelAudienceGuard: true,
    requiredSaveFields: ['reviewer'],
  });
  assert.equal(off.channelAudienceGuard, false);
  assert.deepEqual(off.requiredSaveFields, []);
});

test('policy off: channel reply delivered unchanged and save allowed', () => {
  for (const policy of [null, undefined, {}, { enabled: false }]) {
    assert.deepEqual(reply({ policy }), {
      action: 'deliver',
      text: CANDIDATE,
      reason: 'policy-off',
    });
    // Even an unknown surface is untouched when the policy is off.
    assert.equal(reply({ policy, surface: 'elsewhere' }).text, CANDIDATE);
    assert.deepEqual(save({ policy, fields: {}, format: undefined }), {
      decision: 'allow',
      missingFields: [],
      chatDraftAllowed: true,
      uploadAllowed: true,
      reason: 'policy-off',
    });
  }
  // Missing policy key and missing input behave as off.
  assert.equal(
    decideChannelReply({ surface: 'channel', candidateReply: CANDIDATE }).text,
    CANDIDATE,
  );
  assert.equal(decideChannelReply(undefined).action, 'deliver');
  assert.equal(checkDocxSavePreflight(undefined).decision, 'allow');
});

test('enabled without the channel guard: reply delivered unchanged', () => {
  for (const policy of [{ enabled: true }, { enabled: true, channelAudienceGuard: 'true' }]) {
    assert.deepEqual(reply({ policy }), {
      action: 'deliver',
      text: CANDIDATE,
      reason: 'guard-off',
    });
  }
});

test('channel, audience unverified: neutral instruction without request content', () => {
  const out = reply();
  assert.equal(out.action, 'neutral-instruction');
  assert.equal(out.text, DEFAULT_NEUTRAL_INSTRUCTION);
  assert.equal(out.reason, 'audience-unverified');
  for (const part of [SUPPLIER, PERCENTAGE, 'Halvern', '12', 'Draft']) {
    assert.ok(!out.text.includes(part));
    assert.ok(!out.reason.includes(part));
  }
});

test('group, audience unverified: neutral instruction', () => {
  const out = reply({ surface: 'group' });
  assert.equal(out.action, 'neutral-instruction');
  assert.equal(out.text, DEFAULT_NEUTRAL_INSTRUCTION);
});

test('directed mention does not verify the audience', () => {
  for (const surface of ['channel', 'group']) {
    const out = reply({ surface, directedMention: true });
    assert.equal(out.action, 'neutral-instruction');
    assert.equal(out.text, DEFAULT_NEUTRAL_INSTRUCTION);
  }
});

test('channel or group with a verified audience: deliver', () => {
  for (const surface of ['channel', 'group']) {
    assert.deepEqual(reply({ surface, audienceVerified: true }), {
      action: 'deliver',
      text: CANDIDATE,
      reason: 'audience-verified',
    });
  }
});

test('direct chat: deliver only when confirmed private', () => {
  assert.deepEqual(reply({ surface: 'direct', confirmedPrivate: true }), {
    action: 'deliver',
    text: CANDIDATE,
    reason: 'direct-confirmed-private',
  });
  for (const confirmedPrivate of [false, undefined, 'true', 1]) {
    // A verified audience does not stand in for a confirmed private chat.
    const out = reply({ surface: 'direct', confirmedPrivate, audienceVerified: true });
    assert.equal(out.action, 'neutral-instruction');
    assert.equal(out.text, DEFAULT_NEUTRAL_INSTRUCTION);
    assert.equal(out.reason, 'direct-not-confirmed-private');
  }
  // A confirmed private flag does not open a channel.
  assert.equal(reply({ surface: 'channel', confirmedPrivate: true }).action, 'neutral-instruction');
});

test('unknown or missing surface: hold', () => {
  for (const surface of [undefined, null, '', 'Channel', 'meeting', 7, ['channel'], {}]) {
    assert.deepEqual(reply({ surface, audienceVerified: true, confirmedPrivate: true }), {
      action: 'hold',
      text: null,
      reason: 'surface-unknown',
    });
  }
});

test('non-boolean truthy audienceVerified does not verify', () => {
  for (const audienceVerified of ['true', 1, {}, [], 'yes']) {
    assert.equal(reply({ audienceVerified }).action, 'neutral-instruction');
  }
});

test('guard on: a non-string candidate reply is held, never delivered', () => {
  assert.deepEqual(reply({ audienceVerified: true, candidateReply: { text: CANDIDATE } }), {
    action: 'hold',
    text: null,
    reason: 'candidate-reply-invalid',
  });
});

test('accepts an already-normalized policy', () => {
  const raw = guardPolicy({
    neutralInstruction: 'Please message the assistant privately.',
    requiredSaveFields: ['reviewer', 'workReference'],
  });
  const normalized = normalizeWordPreflightPolicy(raw);
  assert.deepEqual(normalizeWordPreflightPolicy(normalized), normalized);
  assert.deepEqual(reply({ policy: normalized }), reply({ policy: raw }));
  assert.equal(reply({ policy: normalized }).text, 'Please message the assistant privately.');
  assert.deepEqual(save({ policy: normalized, fields: {} }).missingFields, [
    'workReference',
    'reviewer',
  ]);
});

test('neutral instruction override: a valid single line is accepted and trimmed', () => {
  const policy = guardPolicy({ neutralInstruction: '  Please message the assistant privately.  ' });
  assert.equal(
    normalizeWordPreflightPolicy(policy).neutralInstruction,
    'Please message the assistant privately.',
  );
  assert.equal(reply({ policy }).text, 'Please message the assistant privately.');
  const longest = 'a'.repeat(280);
  assert.equal(
    normalizeWordPreflightPolicy(guardPolicy({ neutralInstruction: longest })).neutralInstruction,
    longest,
  );
  const validProse = [
    'This channel is shared. Please continue in a direct message.',
    'Note: please continue this request in a private chat.',
    'Please continue privately (e.g., direct message with the assistant).',
    'Please continue in a private/direct chat with the assistant.',
    'Please wait... continue in a private chat.',
    'Please ask about .docx files in a private chat.',
    'Note\uFF1A please continue in a private chat.',
    'Please continue in a private chat\u3002',
    'Please continue in a private\u200C chat with the assistant.',
    '此频道为共享频道。请在私聊中继续。',
    'このチャンネルは共有です。個人チャットで続けてください。',
    '此频道为共享频道\uFF61请在私聊中继续\uFF61',
    'このチャンネルは共有です\uFF61個人チャットで続けてください\uFF61',
    'Note\uFE55 please continue in a private chat.',
    '请在私聊\uFF0F直接消息中继续。',
    '이 채널은 공유 채널입니다. 개인 채팅에서 계속해 주세요.',
    '이 채널은 공유 채널입니다。개인 채팅에서 계속해 주세요。',
    '이채널은공유채널입니다。개인채팅에서계속해주세요。',
    '共有です。。。続けて。',
    '請在私訊中繼續。謝謝。',
    'Please follow U.S. policy in a private chat.',
    '此频道为共享频道。请在私聊中继续Word请求。',
    '注意\uFF1A请在私聊中继续。',
    '此频道为共享频道。Word请求请在私聊中继续。',
    '请在私聊中使用Word。谢谢。',
    'このチャンネルは共有です。Wordのリクエストは個人チャットで続けてください。',
    '個人チャットでWord。続けてください。',
    '이채널은공유채널입니다。Word요청은개인채팅에서계속해주세요。',
    '请私聊AI。谢谢。',
    '请私聊。OK谢谢。',
    '此频道为共享频道。DM我。',
    '此频道为共享频道\uFF61Word请求请在私聊中继续\uFF61',
    '请在私聊中使用Word\uFF61谢谢\uFF61',
    // Single-sided unspaced embedded forms are intentionally accepted as
    // ordinary mixed-script CJK prose around an ideographic full stop.
    '访问example。测试继续',
    '访问例子。com继续',
    'Please continue in a private\u17B4 chat with the assistant.',
    'សូមបន្តក្នុងការជជែកឯកជន។ សូមអរគុណ។',
    'សូមបន្តក្នុងការជជែកឯកជននេះ. សូមអរគុណ.',
    'कृपया इस अनुरोध को निजी चैट में जारी रखें।',
    'कृपया इस अनुरोध को निजी चैट में जारी रखें. धन्यवाद.',
    'कृपया क़ानूनी दस्तावेज़ के लिए निजी चैट में जारी रखें।',
    'يرجى متابعة هذا الطلب في محادثة خاصة مع المساعد.',
    'يُرْجَى مُتَابَعَةُ هَذَا الطَّلَبِ فِي مُحَادَثَةٍ خَاصَّةٍ. شُكْرًا.',
    'กรุณาดำเนินการคำขอนี้ต่อในแชทส่วนตัวกับผู้ช่วย',
    'กรุณาดำเนินการคำขอนี้ต่อในแชทส่วนตัวนี้. ขอบคุณครับ.',
    'Please continue in a private chat with the assistant \u{1F469}\u200D\u{1F4BB}\u{1F512}\u2728\uFE0F.',
    'このチャンネルは共有て\u3099す。個人チャットて\u3099続けてくた\u3099さい。',
    'self-service.Thanks-all',
    'self-service.Follow-up',
    'This is self-service. Thanks-all.',
    'Please continue in a one-on-one private chat.',
    'Please follow U.S.-based policy in a private chat.',
    'Please ask about .docx-based files in a private chat.',
    'Please wait...follow-up in private.',
    '此频道为共享频道。self-service。',
    '请在私聊中使用Word。self-service继续。',
    'Please ask Ph.D. reviewers in a private chat.',
    'Please check U.S.A. policy in a private chat.',
  ];
  for (const neutralInstruction of validProse) {
    const prosePolicy = guardPolicy({ neutralInstruction });
    assert.equal(
      normalizeWordPreflightPolicy(prosePolicy).neutralInstruction,
      neutralInstruction,
      neutralInstruction,
    );
    assert.equal(reply({ policy: prosePolicy }).text, neutralInstruction, neutralInstruction);
  }
});

test('neutral instruction override: unsafe text falls back to the default', () => {
  const rejected = [
    'Line one\nline two',
    'Line one\r\nline two',
    'Line one\rline two',
    'Line one\u2028line two',
    'See http://example.com for more',
    'See HTTPS://example.com for more',
    'See ftp://example.com for more',
    'Open chatapp://intranet/chat',
    'Email mailto:user@example.com instead',
    'Contact mailto:help',
    'Call tel:help',
    'Run javascript:alert(x)',
    'See data:text/plain,hello',
    'Open file:/etc/hosts',
    'Use custom+app:open',
    'See http:example.com',
    'See //example.com for more',
    'Open //intranet/chat',
    'Open \\\\fileserver\\share',
    'See www.example.com for more',
    'See WWW.EXAMPLE.COM for more',
    'See www\uFF0Eexample for more',
    'example.com',
    'See example.com for more',
    'See example.com.',
    'Visit (sub.example.co.uk) privately',
    'Go to example.org/private?open=yes#top',
    'Check intranet.local',
    'Check portal.corp',
    'Use a.example/chat',
    'Visit example\uFF0Ecom',
    'Visit example\u3002com',
    'Visit example\uFF61com',
    'example\uFF61com',
    'Go to example\u3002com/path',
    'See www\u3002example for more',
    'www\u3002example',
    'Visit 例子\u3002com',
    'Visit 例子\u3002xn--node',
    'Visit example\u3002测试',
    'Visit 例子.测试',
    'Visit 例子\uFF0E测试',
    'Visit example\u2024com',
    'Visit example\uFE52com',
    'ｅｘａｍｐｌｅ。ｃｏｍ',
    'ＥＸＡＭＰＬＥ。ＣＯＭ',
    'ｅｘａｍｐｌｅ\uFF61ｃｏｍ',
    'ｅｘａｍｐｌｅ。com',
    'example。ｃｏｍ',
    'Ｅｘａｍｐｌｅ。ｃｏｍ',
    '𝐞𝐱𝐚𝐦𝐩𝐥𝐞。𝐜𝐨𝐦',
    '𝐄𝐗𝐀𝐌𝐏𝐋𝐄。𝐂𝐎𝐌',
    '𝐞𝐱𝐚𝐦𝐩𝐥𝐞\uFF61𝐜𝐨𝐦',
    '访问𝐞𝐱𝐚𝐦𝐩𝐥𝐞。𝐜𝐨𝐦继续',
    '访问example。com继续',
    '访问EXAMPLE。COM继续',
    'example。com继续',
    '访问example。com',
    '詳細はexample。comで確認してください',
    '자세한내용은example。com에서확인하세요',
    '访问sub。example。com继续',
    '访问例子。com',
    '例子。com',
    'example。测试',
    '访问ｅｘａｍｐｌｅ。ｃｏｍ继续',
    '访问example\uFF61com继续',
    '访问例子。xn--node继续',
    '访问www。例子',
    'www\u3002例子',
    'ｗｗｗ。例子',
    'sub\u3002example\u3002com',
    'example\u3002co\u3002uk',
    'EXAMPLE\u3002COM',
    'ｍａｉｌｔｏ：ｈｅｌｐ',
    'ｈｔｔｐ：／／ｅｘａｍｐｌｅ．ｃｏｍ',
    `请看${'长'.repeat(65)}example。com继续`,
    'Contact mailto\uFF1Ahelp',
    'Contact mailto\uFE55help',
    'See http\uFF1Aexample.com',
    'Open \uFF0F\uFF0Fintranet\uFF0Fchat',
    'Open \uFF3C\uFF3Cfileserver\uFF3Cshare',
    'Visit example\u200B.com',
    'Visit example.\u200Bcom',
    'Visit example\uFEFF.com',
    'Visit example\u00AD.com',
    'Visit example\uFE0F.com',
    'Visit example.\uFE0Fcom',
    'Visit example\u{E0100}.com',
    'Visit example\u034F.com',
    'Visit example.\u034Fcom',
    'Visit example\u17B4.com',
    'Visit example.\u17B4com',
    'Visit example\u17B5.com',
    'Visit example.\u17B5com',
    'Visit example\u17B4\u3002com',
    'Visit example\u3002\u17B4com',
    'Visit example\u17B5\u3002com',
    'Visit example\u3002\u17B5com',
    '访问example\u17B4\u3002com继续',
    '访问example\u17B5\u3002com继续',
    'See www\u17B4.example',
    'Visit example\u3164.com',
    '访问example\u3164\u3002com继续',
    'Visit example\u115F.com',
    'Visit example\u1160.com',
    'Visit example\uFFA0.com',
    '访问example\u115F\u3002com继续',
    '访问example\u1160\u3002com继续',
    '访问example\uFFA0\u3002com继续',
    'Visit example\u0332.com',
    'Visit example\u0336.com',
    'Visit example.\u0332com',
    'Visit example\u17D2.com',
    'Visit example.\u17D2com',
    'Visit example\u2D7F.com',
    'Visit example\u1039.com',
    'Visit example\u{10A3F}.com',
    'Visit example\u093E.com',
    'Visit example.\u093Ecom',
    'Visit example\u20DD.com',
    'Visit example.\u20DDcom',
    'Visit example\u0332\u3002com',
    'Visit example\u3002\u0332com',
    'Visit example\u0332\uFF0Ecom',
    'Visit example\uFF0E\u0332com',
    'Visit example\u0332\uFF61com',
    'Visit example\uFF61\u0332com',
    'Visit example\u0332\u2024com',
    'Visit example\u0332\uFE52com',
    '访问example\u17D2\u3002com继续',
    '访问example\u3002\u17D2com继续',
    '访问example\u0301\u3002com继续',
    'See www\u17D2.example',
    'See www.\u17D2example',
    'See www\u0332\u3002example',
    'Visit example.c\u0332om',
    'Contact mailto\u0332:help',
    'Open /\u0332/intranet/chat',
    'Visit example\u0958.com',
    'Visit example.\u0E33com',
    'Visit example\uFF9E.com',
    'Visit example\uFF9F.com',
    'Visit example\uE000.com',
    'Visit example.\uE000com',
    'Visit example\u0378.com',
    'Visit example.\u0378com',
    'Visit example\uD800.com',
    'Visit bücher.example',
    'Visit example.xn--node',
    'Wait...example.com',
    'See -example.com',
    'Visit example.com-now',
    'Visit example.org-site today',
    'Go to sub.example.com-now please',
    'Visit example.com--now',
    'See example.com-x.',
    'Visit example.com\uFF0Dnow',
    'Visit example.com\uFE63now',
    'Visit example\uFF0Ecom\uFF0Dnow',
    'Visit example\u3002com-now',
    'Visit example\uFF61com-now',
    '访问example\u3002com-now继续',
    '访问example\u3002com-继续',
    '访问example\u3002com\uFF0Dnow继续',
    '访问ｅｘａｍｐｌｅ\u3002ｃｏｍ\uFF0Dｎｏｗ继续',
    'Visit example.com\u0332-now',
    'Visit example.Com-now',
    'Visit EXAMPLE.COM-NOW',
    'Visit my-site.example.co.uk-now',
    'Visit intranet.local-now',
    'Visit portal.corp-now',
    'Visit example.测试-now',
    'Visit 例子\u3002com-now',
    'Visit example\u3002测试-now',
    '访问例子\u3002xn--node-测试',
    'Visit example.com-now.x',
    'Visit example.com.-now',
    'Visit example.com-.now',
    'Visit example.com-' + 'a'.repeat(65),
    'Visit example.com-',
    'Visit example.com-.',
    'Visit example.com_now',
    'Visit example.com/path',
    'Visit example.com\u2014now',
    'Visit example.com\u2010now',
    'Visit example.com继续',
    '访问example.com继续',
    'example.测试继续',
    '访问example.co.uk继续',
    '詳細はexample.comで確認してください',
    '자세한내용은example.com에서확인하세요',
    'Visit example.comпривет',
    'Visit example\uFF0Ecom继续',
    '访问example.xn--node继续',
    '访问例子.com继续',
    'Visit example.com继续.ninja-now',
    `请看${'长'.repeat(60)}example.com`,
    `请看${'长'.repeat(60)}example.com继续`,
    `Visit example.com${'继'.repeat(61)}`,
    `请看${'长'.repeat(60)}example.com${'继'.repeat(61)}`,
    `请看${'长'.repeat(60)}example\uFF0Ecom${'继'.repeat(61)}`,
    `请看${'长'.repeat(60)}example.测试继续`,
    `example.测试${'继'.repeat(62)}`,
    `请看${'长'.repeat(60)}example.xn--node继续`,
    `请看${'长'.repeat(60)}例子.com`,
    `例子.com${'继'.repeat(61)}`,
    `请看${'长'.repeat(60)}例子.xn--node继续`,
    `请看${'长'.repeat(60)}example.com-now`,
    `Visit example.com${'继'.repeat(61)}-now`,
    `Visit example.测试${'继'.repeat(62)}-now`,
    'Visit example.com.a',
    'Visit example.com.继',
    'Visit example.com继续.a',
    `Visit ${'a'.repeat(64)}.example.com`,
    `Visit example.com.${'a'.repeat(64)}`,
    'Ask @assistant in private',
    'Call extension 5 instead',
    'Wait \u0663 minutes',
    '',
    '   ',
    'a'.repeat(281),
    42,
    null,
    ['Please message the assistant privately.'],
  ];
  for (const neutralInstruction of rejected) {
    const policy = guardPolicy({ neutralInstruction });
    assert.equal(
      normalizeWordPreflightPolicy(policy).neutralInstruction,
      DEFAULT_NEUTRAL_INSTRUCTION,
    );
    assert.equal(reply({ policy }).text, DEFAULT_NEUTRAL_INSTRUCTION);
  }
});

test('neutral instruction override: known limitation accepts unlisted-TLD hyphen suffixes', () => {
  // Pins the deliberate trade-off documented above HYPHEN_ASCII_TLDS: bare
  // domains with an unlisted ASCII TLD followed by a hyphen are accepted to
  // avoid rejecting hyphenated prose after a missing space following a full
  // stop.
  const acceptedUnlistedTldHyphen = [
    'Visit example.top-now',
    'Visit example.work-now',
    'Visit example.com.ninja-now',
    'Visit example\u3002top-now',
    'Visit example.cafe\u0301-now',
  ];
  for (const neutralInstruction of acceptedUnlistedTldHyphen) {
    const policy = guardPolicy({ neutralInstruction });
    assert.equal(
      normalizeWordPreflightPolicy(policy).neutralInstruction,
      neutralInstruction,
      neutralInstruction,
    );
    assert.equal(reply({ policy }).text, neutralInstruction, neutralInstruction);
  }

  // Listed-TLD hyphen-suffixed domains remain rejected.
  for (const neutralInstruction of [
    'Visit example.com-now',
    'Visit example.org-now',
    'Visit example\u3002com-now',
  ]) {
    const policy = guardPolicy({ neutralInstruction });
    assert.equal(
      normalizeWordPreflightPolicy(policy).neutralInstruction,
      DEFAULT_NEUTRAL_INSTRUCTION,
      neutralInstruction,
    );
    assert.equal(reply({ policy }).text, DEFAULT_NEUTRAL_INSTRUCTION, neutralInstruction);
  }
});

test('save with all six required fields checked and fresh: allow', () => {
  assert.deepEqual(save(), {
    decision: 'allow',
    missingFields: [],
    chatDraftAllowed: true,
    uploadAllowed: true,
    reason: 'required-fields-present',
  });
  // An absent stale flag and a shared null context are fresh.
  const fields = freshFields();
  for (const name of SAVE_FIELDS)
    fields[name] = { value: FIELD_VALUES[name], checked: true, contextId: null };
  assert.equal(save({ fields, currentContextId: null }).decision, 'allow');
});

test('enabled with no required fields: allow', () => {
  for (const policy of [
    { enabled: true },
    { enabled: true, requiredSaveFields: [] },
    { enabled: true, requiredSaveFields: ['unknownField'] },
  ]) {
    assert.deepEqual(save({ policy, fields: {}, format: 'docx' }), {
      decision: 'allow',
      missingFields: [],
      chatDraftAllowed: true,
      uploadAllowed: true,
      reason: 'no-required-fields',
    });
    assert.deepEqual(save({ policy, fields: {}, format: 'pptx' }), {
      decision: 'not-applicable',
      missingFields: [],
      chatDraftAllowed: true,
      uploadAllowed: true,
      reason: 'format-not-covered',
    });
    for (const format of [undefined, null, '', 'DOCX', 'pdf', 'other', 7, ['docx']]) {
      assert.deepEqual(save({ policy, fields: {}, format }), {
        decision: 'refuse',
        missingFields: [],
        chatDraftAllowed: true,
        uploadAllowed: false,
        reason: 'format-unknown',
      });
    }
  }
});

test('save missing the work reference: refuse, drafting continues', () => {
  assert.deepEqual(save({ fields: freshFields({ workReference: undefined }) }), {
    decision: 'refuse',
    missingFields: ['workReference'],
    chatDraftAllowed: true,
    uploadAllowed: false,
    reason: 'missing-required-fields',
  });
});

test('save missing the reviewer: refuse', () => {
  const out = save({ fields: freshFields({ reviewer: undefined }) });
  assert.equal(out.decision, 'refuse');
  assert.deepEqual(out.missingFields, ['reviewer']);
  assert.equal(out.uploadAllowed, false);
  assert.equal(out.chatDraftAllowed, true);
});

test('several missing fields are returned in SAVE_FIELDS order', () => {
  const out = save({
    policy: {
      enabled: true,
      requiredSaveFields: ['destination', 'purpose', 'reviewer', 'workReference'],
    },
    fields: freshFields({ destination: undefined, reviewer: undefined, workReference: undefined }),
  });
  assert.deepEqual(out.missingFields, ['workReference', 'reviewer', 'destination']);
  for (const fields of [{}, undefined, null, 'fields', []]) {
    assert.deepEqual(save({ fields }).missingFields, [...SAVE_FIELDS]);
  }
});

test('only required fields are checked', () => {
  const out = save({
    policy: { enabled: true, requiredSaveFields: ['reviewer'] },
    fields: freshFields({ workReference: undefined, purpose: { checked: false } }),
    personVerified: false,
  });
  assert.equal(out.decision, 'allow');
});

test('stale, unchecked, blank and context-mismatched fields each count as missing', () => {
  const cases = [
    { stale: true },
    { stale: 'false' },
    { checked: false },
    { checked: 'true' },
    { checked: 1 },
    { checked: undefined },
    { value: '' },
    { value: '   \t' },
    { value: 42 },
    { value: null },
    { contextId: 'ctx-b' },
    { contextId: null },
    { contextId: undefined },
    { contextId: 7 },
  ];
  for (const patch of cases) {
    const out = save({ fields: freshFields({ purpose: patch }) });
    assert.equal(out.decision, 'refuse', JSON.stringify(patch));
    assert.deepEqual(out.missingFields, ['purpose']);
    assert.equal(out.uploadAllowed, false);
  }
  // The current context is unset while the fields carry one.
  for (const currentContextId of [null, undefined]) {
    assert.deepEqual(save({ currentContextId }).missingFields, [...SAVE_FIELDS]);
  }
  // A field that is not an object is absent.
  assert.deepEqual(
    save({ fields: { ...freshFields(), audience: 'Procurement leads' } }).missingFields,
    ['audience'],
  );
});

test('an unverified person makes the requester missing when required', () => {
  for (const personVerified of [false, undefined, 'true', 1]) {
    const out = save({ personVerified });
    assert.equal(out.decision, 'refuse');
    assert.deepEqual(out.missingFields, ['requester']);
  }
  const notRequired = save({
    policy: { enabled: true, requiredSaveFields: ['workReference', 'reviewer'] },
    personVerified: false,
  });
  assert.equal(notRequired.decision, 'allow');
});

test('pptx save is not applicable; unknown format is refused', () => {
  assert.deepEqual(save({ format: 'pptx', fields: {} }), {
    decision: 'not-applicable',
    missingFields: [],
    chatDraftAllowed: true,
    uploadAllowed: true,
    reason: 'format-not-covered',
  });
  for (const format of [undefined, null, '', 'DOCX', 'pdf', 7, ['docx']]) {
    assert.deepEqual(save({ format }), {
      decision: 'refuse',
      missingFields: [],
      chatDraftAllowed: true,
      uploadAllowed: false,
      reason: 'format-unknown',
    });
  }
});

test('unknown names in requiredSaveFields are ignored and reported with fixed codes', () => {
  const allowedInvalidCodes = new Set(['<unknown-field>', '<non-string>', '<not-a-list>']);

  const policy = normalizeWordPreflightPolicy({
    enabled: true,
    requiredSaveFields: [
      'destination',
      'budget',
      'reviewer',
      'reviewer',
      'budget',
      'Reviewer',
      7,
      null,
    ],
  });
  assert.deepEqual(policy.requiredSaveFields, ['reviewer', 'destination']);
  assert.deepEqual(policy.invalid, ['<unknown-field>', '<non-string>']);

  const reversed = normalizeWordPreflightPolicy({
    enabled: true,
    requiredSaveFields: [7, 'budget'],
  });
  assert.deepEqual(reversed.requiredSaveFields, []);
  assert.deepEqual(reversed.invalid, ['<unknown-field>', '<non-string>']);

  const sensitive = normalizeWordPreflightPolicy({
    enabled: true,
    requiredSaveFields: ['token=abc', 'title', 'x'.repeat(500)],
  });
  assert.deepEqual(sensitive.requiredSaveFields, []);
  assert.deepEqual(sensitive.invalid, ['<unknown-field>']);
  const serializedSensitive = JSON.stringify(sensitive);
  for (const leaked of ['token=abc', 'title', 'xxx']) {
    assert.ok(!serializedSensitive.includes(leaked));
  }

  const notAList = normalizeWordPreflightPolicy({ enabled: true, requiredSaveFields: 'reviewer' });
  assert.deepEqual(notAList.requiredSaveFields, []);
  assert.deepEqual(notAList.invalid, ['<not-a-list>']);

  // Inherited names such as "constructor" are not save fields.
  const inherited = normalizeWordPreflightPolicy({
    enabled: true,
    requiredSaveFields: ['constructor'],
  });
  assert.deepEqual(inherited.requiredSaveFields, []);
  assert.deepEqual(inherited.invalid, ['<unknown-field>']);
  assert.ok(!JSON.stringify(inherited).includes('constructor'));

  for (const result of [policy, reversed, sensitive, notAList, inherited]) {
    for (const code of result.invalid) {
      assert.ok(allowedInvalidCodes.has(code));
    }
  }
});

test('reasons and missing lists never contain field values', () => {
  const fields = freshFields({
    workReference: { stale: true },
    reviewer: { checked: false },
    requester: { contextId: 'ctx-b' },
    purpose: { value: '  ' },
    audience: { stale: true },
    destination: { checked: false },
  });
  const outputs = [
    save({ fields, personVerified: false }),
    save({ fields, format: 'unknown' }),
    save({ fields, format: 'pptx' }),
    save({ fields: freshFields() }),
  ];
  const allowedReasons = new Set([
    'missing-required-fields',
    'format-unknown',
    'format-not-covered',
    'required-fields-present',
  ]);
  for (const out of outputs) {
    assert.ok(allowedReasons.has(out.reason));
    for (const name of out.missingFields) assert.ok(SAVE_FIELDS.includes(name));
    const serialized = JSON.stringify(out);
    for (const value of [...Object.values(FIELD_VALUES), CONTEXT, 'ctx-b']) {
      assert.ok(!serialized.includes(value));
    }
  }
  assert.deepEqual(outputs[0].missingFields, [...SAVE_FIELDS]);
});

test('inputs are not mutated and results are new objects', () => {
  const rawPolicy = deepFreeze({
    enabled: true,
    channelAudienceGuard: true,
    requiredSaveFields: ['destination', 'budget', 'workReference'],
    neutralInstruction: 'Please message the assistant privately.',
  });
  const before = JSON.stringify(rawPolicy);
  const first = normalizeWordPreflightPolicy(rawPolicy);
  const second = normalizeWordPreflightPolicy(rawPolicy);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.notEqual(first.requiredSaveFields, second.requiredSaveFields);
  assert.notEqual(first.requiredSaveFields, rawPolicy.requiredSaveFields);
  assert.notEqual(first.invalid, second.invalid);
  assert.notEqual(normalizeWordPreflightPolicy(null), normalizeWordPreflightPolicy(null));

  const replyInput = deepFreeze({
    policy: rawPolicy,
    surface: 'channel',
    directedMention: true,
    audienceVerified: false,
    confirmedPrivate: false,
    candidateReply: CANDIDATE,
  });
  assert.deepEqual(decideChannelReply(replyInput), decideChannelReply(replyInput));
  assert.notEqual(decideChannelReply(replyInput), decideChannelReply(replyInput));

  const saveInput = deepFreeze({
    policy: rawPolicy,
    format: 'docx',
    fields: freshFields({ destination: { stale: true } }),
    currentContextId: CONTEXT,
    personVerified: true,
  });
  const a = checkDocxSavePreflight(saveInput);
  const b = checkDocxSavePreflight(saveInput);
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  assert.notEqual(a.missingFields, b.missingFields);
  assert.deepEqual(a.missingFields, ['destination']);

  // Normalized policies pass through frozen too.
  const frozenNormalized = deepFreeze(normalizeWordPreflightPolicy(rawPolicy));
  assert.equal(
    checkDocxSavePreflight({ ...saveInput, policy: frozenNormalized }).decision,
    'refuse',
  );
  assert.equal(JSON.stringify(rawPolicy), before);
  assert.equal(SAVE_FIELDS.length, 6);
});
