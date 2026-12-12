import assert from 'node:assert/strict';
import test from 'node:test';
import { compareIdentityPolicy } from './compare-identity-policy.mjs';

const sourceRow = (id, opts = {}) => ({ id, merged_into_user_id: null, role: 'USER', is_blocked: false,
  email: null, telegram_id: null, ...opts });
const targetRow = (id, opts = {}) => ({ id, role: 'USER', is_blocked: false, email: null, email_canonical: null,
  telegram_id: null, has_password: false, has_login: false, has_explicit_permissions: false,
  is_review_account: false, ...opts });

function fixture() {
  const credential = { user_id: 81101, provider: 'GOOGLE', externalId: 'private-provider-key' };
  return {
    approvedOwnerId: 81101,
    sourceUsers: [
      sourceRow(81101, { role: 'OWNER', email: 'Ex.Ample+tag@googlemail.com', telegram_id: '9007199254740993' }),
      sourceRow(81102, { role: 'ADMIN', merged_into_user_id: 81101 }),
      sourceRow(81103, { role: 'PREVIEW', is_blocked: true }),
    ],
    targetUsers: [
      targetRow(81101, { role: 'OWNER', email: 'example@gmail.com', email_canonical: 'example@gmail.com',
        telegram_id: '9007199254740993' }),
      targetRow(81102, { is_blocked: true }),
      targetRow(81103, { is_blocked: true }),
    ],
    sourceOAuth: [{ ...credential }],
    targetOAuth: [{ ...credential }],
  };
}

test('allows an explicit approved source owner and a dormant historical alias only', () => {
  const outcome = compareIdentityPolicy(fixture());
  assert.deepEqual(outcome, { result: 'identity-policy-only',
    counts: { sourceAccounts: 3, targetAccounts: 3, oauthLinks: 1 }, blockers: {} });
  assert.doesNotMatch(JSON.stringify(outcome), /8110|9007199|example|provider-key/);
});

test('rejects source canonical mailbox and Telegram collisions across families', () => {
  const input = fixture();
  input.sourceUsers[2].email = 'example@gmail.com';
  input.sourceUsers[2].telegram_id = '9007199254740993';
  assert.deepEqual(compareIdentityPolicy(input).blockers, {
    'source-email-collision-across-families': 1, 'source-telegram-collision-across-families': 1,
  });
});

test('does not silently elect an owner and cannot approve an alias', () => {
  const input = fixture();
  input.approvedOwnerId = null;
  assert.equal(compareIdentityPolicy(input).blockers['owner-review-required'], 1);
  input.approvedOwnerId = 81102;
  assert.equal(compareIdentityPolicy(input).blockers['approved-owner-is-not-unblocked-source-owner'], 1);
});

test('fails closed on alias logins, role escalation, unblocking and copied credentials', () => {
  const input = fixture();
  Object.assign(input.targetUsers[1], { is_blocked: false, has_login: true });
  Object.assign(input.targetUsers[2], { role: 'ADMIN', is_blocked: false, has_password: true });
  assert.deepEqual(compareIdentityPolicy(input).blockers, {
    'historical-alias-has-access': 1, 'target-role-policy-mismatch': 1,
    'target-block-state-mismatch': 1, 'target-local-credentials-present': 1,
  });
});

test('requires explicit disposition of source alias OAuth and rejects reassigned target OAuth', () => {
  const input = fixture();
  input.targetOAuth[0].user_id = 81102;
  assert.equal(compareIdentityPolicy(input).blockers['target-oauth-owner-mismatch'], 1);
  input.sourceOAuth[0].user_id = 81102;
  const outcome = compareIdentityPolicy(input);
  assert.equal(outcome.stage, 'source');
  assert.equal(outcome.blockers['source-oauth-identity-needs-explicit-disposition'], 1);
  assert.doesNotMatch(JSON.stringify(outcome), /private-provider-key/);
});

test('refuses ambiguous non-ASCII and checks the actual target canonical email column', () => {
  const input = fixture();
  input.targetUsers[0].email_canonical = 'wrong@gmail.com';
  assert.equal(compareIdentityPolicy(input).blockers['invalid-target-identity'], 1);
  input.sourceUsers[0].email = 'тест@example.com';
  assert.equal(compareIdentityPolicy(input).blockers['unsupported-source-identity'], 1);
});
