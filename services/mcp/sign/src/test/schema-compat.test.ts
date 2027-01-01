import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schemas } from '../sign.js';

const recipient = { email: 'signer@example.test', name: 'Signer', role: 'SIGNER' };

test('sign schemas keep email, strict, default, and error-issue behavior', () => {
  const listed = schemas.sign_list_documents.parse({});
  assert.deepEqual(listed, { page: 1, perPage: 20 });

  const distributed = schemas.sign_distribute.parse({ documentId: 42, confirmed: true });
  assert.equal(distributed.distributionMethod, 'NONE');
  assert.equal(distributed.emailRequested, false);

  assert.equal(
    schemas.sign_add_recipient.safeParse({
      documentId: 42,
      recipient,
      confirmed: true,
    }).success,
    true,
  );

  const badEmail = schemas.sign_add_recipient.safeParse({
    documentId: 42,
    recipient: { ...recipient, email: 'not-an-email' },
    confirmed: true,
  });
  assert.equal(badEmail.success, false);
  assert.ok(badEmail.error.issues.some((issue) => issue.path.includes('email')));
  assert.equal(typeof badEmail.error.issues[0]?.message, 'string');

  const extra = schemas.sign_add_recipient.safeParse({
    documentId: 42,
    recipient: { ...recipient, nickname: 'Ada' },
    confirmed: true,
  });
  assert.equal(extra.success, false);

  const unsafe = schemas.sign_get_document.safeParse({ documentId: 2 ** 53 });
  assert.equal(unsafe.success, false);
});
