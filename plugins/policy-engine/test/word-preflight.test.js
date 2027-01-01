'use strict';
/**
 * Word request preflight enforcement tests.
 * Run: node --test test/word-preflight.test.js
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));
const toolCap = require(path.join(__dirname, '..', 'dist', 'builtins', 'tool_cap.js'));

const SUPPLIER = 'Halvern Fasteners';
const PERCENTAGE = '12.5%';
const CANDIDATE = `Draft: ${SUPPLIER} agreed to a ${PERCENTAGE} discount.`;
const DEFAULT_NEUTRAL = 'Please continue this request in a private chat with the assistant.';
const CHANNEL_SESSION = 'agent:main:msteams:channel:19:room@thread.tacv2';
const GROUP_SESSION = 'agent:main:msteams:group:19:groupchat001@thread.v2';
const DIRECT_OID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const DIRECT_SESSION = `agent:main:msteams:direct:${DIRECT_OID}`;
const UNKNOWN_SESSION = 'agent:main:main';

function mockPluginApi(pluginConfig) {
  const hooks = [];
  return {
    api: {
      pluginConfig,
      runtime: {},
      registerTool() {},
      on(event, handler, opts) {
        hooks.push({ event, handler, opts });
      },
    },
    hooks,
  };
}

function enabledPolicy(extra = {}) {
  return {
    enabled: true,
    adminPolicies: [],
    wordRequestPreflight: {
      enabled: true,
      channelAudienceGuard: true,
      requiredSaveFields: ['workReference', 'reviewer'],
      ...extra,
    },
  };
}

function handlerFor(pluginConfig) {
  const { api, hooks } = mockPluginApi(pluginConfig);
  mod.register(api);
  const hits = hooks.filter((h) => h.event === 'before_tool_call');
  assert.ok(hits.length >= 1, 'before_tool_call registered');
  return {
    hooks: hits,
    run(event, context) {
      let params = event.params;
      let last;
      for (const hit of hits) {
        last = hit.handler({ ...event, params }, context);
        if (last?.block) return last;
        if (last?.params) params = last.params;
      }
      return last;
    },
  };
}

function messageEvent(text, extraParams = {}) {
  return {
    toolName: 'message',
    params: { action: 'send', channel: 'msteams', message: text, ...extraParams },
  };
}

function saveEvent(extra = {}) {
  return {
    toolName: 'office_document_save',
    params: {
      format: 'docx',
      name: 'Memo.docx',
      content: '# Memo',
      site_id: 'site-1',
      drive_id: 'drive-1',
      ...extra,
    },
  };
}

function checkedField(value) {
  return { value, checked: true, stale: false, contextId: CHANNEL_SESSION };
}

describe('word request preflight hook', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('policy off: message and save calls pass unchanged', () => {
    const h = handlerFor({ enabled: true, adminPolicies: [] });
    const message = messageEvent(CANDIDATE);
    const save = saveEvent({
      preflight: { fields: { workReference: checkedField('WR-0042 secret reference') } },
    });
    assert.equal(h.run(message, { sessionKey: CHANNEL_SESSION, agentId: 'main' }), undefined);
    assert.equal(h.run(save, { sessionKey: CHANNEL_SESSION, agentId: 'main' }), undefined);
    assert.equal(message.params.message, CANDIDATE);
    assert.equal(save.params.preflight.fields.workReference.value, 'WR-0042 secret reference');
  });

  it('unverified channel reply is replaced by the neutral instruction', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(messageEvent(CANDIDATE), {
      sessionKey: CHANNEL_SESSION,
      agentId: 'main',
    });
    assert.ok(result?.params, 'reply params rewritten');
    assert.equal(result.params.message, DEFAULT_NEUTRAL);
    for (const part of [SUPPLIER, PERCENTAGE, 'Halvern', '12', 'Draft']) {
      assert.equal(String(result.params.message).includes(part), false);
    }
    assert.equal(JSON.stringify(result).includes(SUPPLIER), false);
  });

  it('directed mention in a channel still gets the neutral instruction', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(messageEvent(CANDIDATE, { mention: true }), {
      sessionKey: CHANNEL_SESSION,
      agentId: 'main',
      directedMention: true,
    });
    assert.ok(result?.params);
    assert.equal(result.params.message, DEFAULT_NEUTRAL);
  });

  it('confirmed private request is delivered unchanged', () => {
    const h = handlerFor(enabledPolicy());
    const event = messageEvent(CANDIDATE);
    const result = h.run(event, { sessionKey: DIRECT_SESSION, agentId: 'main' });
    assert.equal(result, undefined);
    assert.equal(event.params.message, CANDIDATE);
  });

  it('unknown surface is held', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(messageEvent(CANDIDATE), {
      sessionKey: UNKNOWN_SESSION,
      agentId: 'main',
    });
    assert.ok(result && result.block === true);
    assert.equal(String(result.blockReason || '').includes(SUPPLIER), false);
    assert.equal(String(result.blockReason || '').includes(CANDIDATE), false);
  });

  it('unverified group reply is replaced by the neutral instruction', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(messageEvent(CANDIDATE), {
      sessionKey: GROUP_SESSION,
      agentId: 'main',
    });
    assert.ok(result?.params);
    assert.equal(result.params.message, DEFAULT_NEUTRAL);
  });

  it('save missing work reference and reviewer is blocked with names only', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(
      saveEvent({
        preflight: {
          fields: {
            workReference: { value: 'WR-0042 secret reference', checked: false },
            reviewer: { value: 'Rowan Example', checked: true, stale: false },
          },
        },
      }),
      { sessionKey: DIRECT_SESSION, agentId: 'main' },
    );
    assert.ok(result && result.block === true);
    const reason = String(result.blockReason || '');
    assert.match(reason, /workReference/);
    assert.match(reason, /reviewer/);
    assert.equal(reason.includes('WR-0042'), false);
    assert.equal(reason.includes('Rowan'), false);
    assert.equal(reason.includes('secret'), false);
  });

  it('pptx save is not affected', () => {
    const h = handlerFor(enabledPolicy());
    const event = saveEvent({ format: 'pptx', name: 'Deck.pptx' });
    assert.equal(h.run(event, { sessionKey: CHANNEL_SESSION, agentId: 'main' }), undefined);
  });

  it('complete docx preflight is allowed and the preflight object is stripped', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(
      saveEvent({
        preflight: {
          currentContextId: DIRECT_SESSION,
          personVerified: true,
          fields: {
            workReference: {
              value: 'WR-0042 secret reference',
              checked: true,
              stale: false,
              contextId: DIRECT_SESSION,
            },
            reviewer: {
              value: 'Rowan Example',
              checked: true,
              stale: false,
              contextId: DIRECT_SESSION,
            },
          },
        },
      }),
      { sessionKey: DIRECT_SESSION, agentId: 'main' },
    );
    assert.ok(result?.params);
    assert.equal(Object.hasOwn(result.params, 'preflight'), false);
    assert.equal(result.params.format, 'docx');
    assert.equal(result.params.name, 'Memo.docx');
  });

  it('passing save strips preflight when content includes an artifact handle', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(
      saveEvent({
        content: '# Memo\n\n!image axle-artifact:0123456789abcdef0123456789abcdef\n',
        preflight: {
          fields: {
            workReference: {
              value: 'WR-0042 secret reference',
              checked: true,
              stale: false,
              contextId: DIRECT_SESSION,
            },
            reviewer: {
              value: 'Rowan Example',
              checked: true,
              stale: false,
              contextId: DIRECT_SESSION,
            },
          },
        },
      }),
      { sessionKey: DIRECT_SESSION, agentId: 'main' },
    );
    assert.ok(result?.params);
    assert.equal(Object.hasOwn(result.params, 'preflight'), false);
    assert.equal(result.params.content.includes('axle-artifact:'), true);
  });

  it('channel session ignores supplied person verification', () => {
    const h = handlerFor(enabledPolicy({ requiredSaveFields: ['requester'] }));
    const result = h.run(
      saveEvent({
        preflight: {
          personVerified: true,
          fields: {
            requester: {
              value: 'Avery Sample',
              checked: true,
              stale: false,
              contextId: CHANNEL_SESSION,
            },
          },
        },
      }),
      { sessionKey: CHANNEL_SESSION, agentId: 'main' },
    );
    assert.ok(result && result.block === true);
    const reason = String(result.blockReason || '');
    assert.match(reason, /requester/);
    assert.equal(reason.includes('Avery'), false);
  });

  it('save rejects fields whose context does not match the session', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(
      saveEvent({
        preflight: {
          currentContextId: 'ctx-old',
          fields: {
            workReference: {
              value: 'WR-0042 secret reference',
              checked: true,
              stale: false,
              contextId: 'ctx-old',
            },
            reviewer: {
              value: 'Rowan Example',
              checked: true,
              stale: false,
              contextId: 'ctx-old',
            },
          },
        },
      }),
      { sessionKey: DIRECT_SESSION, agentId: 'main' },
    );
    assert.ok(result && result.block === true);
    const reason = String(result.blockReason || '');
    assert.match(reason, /workReference/);
    assert.match(reason, /reviewer/);
    assert.equal(reason.includes('ctx-old'), false);
    assert.equal(reason.includes('WR-0042'), false);
  });

  it('neutral instruction containing a URL is replaced by the default', () => {
    const h = handlerFor(
      enabledPolicy({
        neutralInstruction: 'Continue at mailto:help',
      }),
    );
    const result = h.run(messageEvent(CANDIDATE), {
      sessionKey: CHANNEL_SESSION,
      agentId: 'main',
    });
    assert.ok(result?.params);
    assert.equal(result.params.message, DEFAULT_NEUTRAL);
    assert.equal(String(result.params.message).includes('http'), false);
    assert.equal(String(result.params.message).includes('example'), false);
  });

  it('channel delivery actions are rewritten or held', () => {
    const h = handlerFor(enabledPolicy());
    const actions = ['broadcast', 'sendAttachment', 'sendWithEffect', 'edit', 'upload-file'];
    for (const action of actions) {
      const result = h.run(
        {
          toolName: 'message',
          params: { action, channel: 'msteams', message: CANDIDATE },
        },
        { sessionKey: CHANNEL_SESSION, agentId: 'main' },
      );
      assert.ok(result, `${action} should be rewritten or held`);
      if (result.block === true) {
        assert.equal(String(result.blockReason || '').includes(SUPPLIER), false);
        assert.equal(String(result.blockReason || '').includes(CANDIDATE), false);
        continue;
      }
      assert.ok(result.params, `${action} rewrite returns params`);
      const serialized = JSON.stringify(result.params);
      assert.equal(serialized.includes(SUPPLIER), false);
      assert.equal(serialized.includes(PERCENTAGE), false);
      assert.equal(serialized.includes('Draft'), false);
      assert.equal(
        result.params.message === DEFAULT_NEUTRAL ||
          result.params.text === DEFAULT_NEUTRAL ||
          result.params.content === DEFAULT_NEUTRAL,
        true,
      );
    }
  });

  it('unknown message actions that are not read-only are held', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(
      {
        toolName: 'message',
        params: { action: 'announce', channel: 'msteams', message: CANDIDATE },
      },
      { sessionKey: CHANNEL_SESSION, agentId: 'main' },
    );
    assert.ok(result && result.block === true);
    assert.equal(String(result.blockReason || '').includes(SUPPLIER), false);
  });

  it('read-only message actions pass unchanged', () => {
    const h = handlerFor(enabledPolicy());
    const event = {
      toolName: 'message',
      params: { action: 'read', channel: 'msteams', target: 'conversation:19:room@thread.tacv2' },
    };
    assert.equal(h.run(event, { sessionKey: CHANNEL_SESSION, agentId: 'main' }), undefined);
  });

  it('caption and presentation do not survive a channel rewrite', () => {
    const h = handlerFor(enabledPolicy());
    const result = h.run(
      messageEvent(CANDIDATE, {
        caption: CANDIDATE,
        presentation: { title: SUPPLIER, body: CANDIDATE },
        interactive: { text: CANDIDATE },
      }),
      { sessionKey: CHANNEL_SESSION, agentId: 'main' },
    );
    assert.ok(result?.params, 'reply params rewritten');
    const serialized = JSON.stringify(result.params);
    assert.equal(serialized.includes(SUPPLIER), false);
    assert.equal(serialized.includes(PERCENTAGE), false);
    assert.equal(serialized.includes(CANDIDATE), false);
    assert.equal(Object.hasOwn(result.params, 'caption'), false);
    assert.equal(Object.hasOwn(result.params, 'presentation'), false);
    assert.equal(Object.hasOwn(result.params, 'interactive'), false);
    assert.equal(result.params.message, DEFAULT_NEUTRAL);
  });

  it('private session sending to a channel destination is rewritten', () => {
    const h = handlerFor(enabledPolicy());
    const destinations = [
      { target: 'conversation:19:room@thread.tacv2' },
      { to: 'channel:19:room@thread.tacv2' },
      { channelId: '19:room@thread.tacv2' },
    ];
    for (const dest of destinations) {
      const result = h.run(messageEvent(CANDIDATE, dest), {
        sessionKey: DIRECT_SESSION,
        agentId: 'main',
      });
      assert.ok(result?.params, `destination ${JSON.stringify(dest)} rewritten`);
      assert.equal(result.params.message, DEFAULT_NEUTRAL);
      assert.equal(JSON.stringify(result.params).includes(SUPPLIER), false);
    }
  });

  it('string true enables the reply guard', () => {
    const h = handlerFor(
      enabledPolicy({
        enabled: 'true',
        channelAudienceGuard: 'true',
      }),
    );
    const result = h.run(messageEvent(CANDIDATE), {
      sessionKey: CHANNEL_SESSION,
      agentId: 'main',
    });
    assert.ok(result?.params, 'string enabled still rewrites');
    assert.equal(result.params.message, DEFAULT_NEUTRAL);
  });

  it('enabled policy with no known save fields refuses saves', () => {
    for (const requiredSaveFields of [[], ['unknownField'], 'reviewer']) {
      const h = handlerFor(enabledPolicy({ requiredSaveFields }));
      const result = h.run(saveEvent(), { sessionKey: DIRECT_SESSION, agentId: 'main' });
      assert.ok(result && result.block === true);
      const reason = String(result.blockReason || '');
      assert.equal(reason.includes('unknownField'), false);
      assert.equal(reason.includes(SUPPLIER), false);
    }
  });
});

describe('word preflight parity with the sidecar module', () => {
  it('plugin copy and sidecar module return identical decisions', async () => {
    const plugin = require(path.join(__dirname, '..', 'dist', 'word-preflight.js'));
    const sidecar = await import(
      pathToFileURL(
        path.join(
          __dirname,
          '..',
          '..',
          '..',
          'services',
          'sidecar',
          'src',
          'word-request-preflight.js',
        ),
      ).href
    );

    const policies = [
      null,
      { enabled: false },
      { enabled: true, channelAudienceGuard: true },
      {
        enabled: true,
        channelAudienceGuard: true,
        neutralInstruction: 'Please message the assistant privately.',
        requiredSaveFields: ['reviewer', 'workReference'],
      },
      {
        enabled: true,
        channelAudienceGuard: true,
        neutralInstruction: 'See mailto:help',
      },
    ];
    const replies = [
      { surface: 'channel', candidateReply: CANDIDATE },
      { surface: 'channel', directedMention: true, candidateReply: CANDIDATE },
      { surface: 'group', audienceVerified: true, candidateReply: CANDIDATE },
      { surface: 'direct', confirmedPrivate: true, candidateReply: CANDIDATE },
      { surface: 'direct', confirmedPrivate: false, candidateReply: CANDIDATE },
      { surface: 'elsewhere', candidateReply: CANDIDATE },
    ];
    for (const policy of policies) {
      assert.deepEqual(
        plugin.normalizeWordPreflightPolicy(policy),
        sidecar.normalizeWordPreflightPolicy(policy),
      );
      for (const reply of replies) {
        assert.deepEqual(
          plugin.decideChannelReply({ policy, ...reply }),
          sidecar.decideChannelReply({ policy, ...reply }),
        );
      }
      const saveInput = {
        policy,
        format: 'docx',
        fields: {},
        currentContextId: 'ctx-a',
        personVerified: true,
      };
      assert.deepEqual(
        plugin.checkDocxSavePreflight(saveInput),
        sidecar.checkDocxSavePreflight(saveInput),
      );
      assert.deepEqual(
        plugin.checkDocxSavePreflight({ ...saveInput, format: 'pptx' }),
        sidecar.checkDocxSavePreflight({ ...saveInput, format: 'pptx' }),
      );
    }
  });
});
