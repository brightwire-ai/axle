// Hub chat off (controlApi.chat.provider none): no hub thread and no notices. hub_conversation refuses before any
// directive is issued (chat_not_connected); notifiers report disabled, so callers skip their posts as they do when
// the Mattermost bot token is unset.

import { HttpError } from '../http.js';

export class NoneHubChat {
  constructor() {
    this.provider = 'none';
    this.assistantToken = '';
  }

  get configured() {
    return false;
  }

  get canRelay() {
    return false;
  }

  secrets() {
    return [];
  }

  personaAccount() {
    return null;
  }

  async briefCredential() {
    throw new HttpError(409, 'hub chat is off on this hub (controlApi.chat.provider none)', {
      code: 'chat_not_connected',
    });
  }

  async postBrief() {
    return { ok: false, reason: 'hub chat is off' };
  }

  async postInThread() {
    return { ok: false, reason: 'hub chat is off' };
  }

  async withdraw() {
    return { ok: false };
  }
}

export class DisabledNotifier {
  constructor() {
    this.provider = 'none';
  }

  get enabled() {
    return false;
  }

  async post() {
    return { ok: false, reason: 'disabled' };
  }
}
