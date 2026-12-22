import { planMergeAliases } from './plan-merge-aliases.mjs';

const CAP = 25_000;
const legacyRoles = new Map([['USER', 'USER'], ['PREVIEW', 'USER'], ['ADMIN', 'ADMIN'], ['DEV', 'ADMIN'], ['OWNER', 'ADMIN']]);
const targetRoles = new Set(['USER', 'ADMIN', 'OWNER', 'SYSTEM']);
const positiveId = n => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
const telegram = v => typeof v === 'string' && /^[1-9][0-9]{0,18}$/u.test(v) && BigInt(v) <= 9223372036854775807n;

// Matches pinned upstream rules on printable ASCII addresses. Other encodings
// require explicit review rather than silently relying on different case folding.
function emailKey(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 255 || !/^[\x20-\x7e]+$/u.test(value)) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/u.test(normalized)) return undefined;
  const [unfolded, domain] = normalized.split('@');
  const local = unfolded.split('+', 1)[0] || unfolded;
  if (['gmail.com', 'googlemail.com'].includes(domain)) return local.replaceAll('.', '') + '@gmail.com';
  if (['yandex.ru', 'ya.ru', 'yandex.com', 'yandex.by', 'yandex.kz', 'yandex.ua'].includes(domain)) {
    return local.replaceAll('-', '.') + '@yandex.ru';
  }
  if (['icloud.com', 'me.com', 'mac.com'].includes(domain)) return local + '@icloud.com';
  return local + '@' + domain;
}

// Synthetic/privileged offline model only. Callers must never persist input
// email, login/provider identifiers, password hashes, or this model's maps.
export function compareIdentityPolicy({ sourceUsers, targetUsers, sourceOAuth, targetOAuth, approvedOwnerId = null } = {}) {
  const block = (stage, blockers) => ({ result: 'blocked', stage, blockers });
  if (![sourceUsers, targetUsers, sourceOAuth, targetOAuth].every(rows => Array.isArray(rows) && rows.length <= CAP)) {
    return block('inputs', { 'missing-or-over-cap': 1 });
  }
  const { report, canonicalFor } = planMergeAliases(sourceUsers, { maxRows: CAP });
  if (!canonicalFor) return block('source', report.blockers);
  const blockers = {};
  const note = name => { blockers[name] = (blockers[name] ?? 0) + 1; };
  const failed = () => Object.keys(blockers).length > 0;
  const source = new Map(sourceUsers.map(row => [row.id, row]));
  const sourceEmails = new Map();
  const sourceTelegram = new Map();
  const register = (seen, value, owner, error) => {
    if (value === null || value === undefined) return;
    if (seen.has(value) && seen.get(value) !== owner) note(error);
    else seen.set(value, owner);
  };
  if (approvedOwnerId !== null && (!positiveId(approvedOwnerId) || canonicalFor(approvedOwnerId) !== approvedOwnerId
    || source.get(approvedOwnerId)?.is_blocked !== false || source.get(approvedOwnerId)?.role !== 'OWNER')) {
    note('approved-owner-is-not-unblocked-source-owner');
  }
  for (const row of sourceUsers) {
    const key = emailKey(row.email);
    if (!legacyRoles.has(row.role) || typeof row.is_blocked !== 'boolean'
      || key === undefined || (row.telegram_id !== null && !telegram(row.telegram_id))) {
      note('unsupported-source-identity'); continue;
    }
    const root = canonicalFor(row.id);
    register(sourceEmails, key, root, 'source-email-collision-across-families');
    register(sourceTelegram, row.telegram_id, root, 'source-telegram-collision-across-families');
    if (row.id === root && row.role === 'OWNER' && approvedOwnerId === null) note('owner-review-required');
  }

  const sourceTokens = new Map();
  const tokenKey = r => r.provider + ':' + r.externalId;
  function validOAuth(r) {
    return r && positiveId(r.user_id) && typeof r.provider === 'string' && /^[A-Z0-9_]{1,24}$/u.test(r.provider)
      && typeof r.externalId === 'string' && r.externalId.length > 0 && r.externalId.length <= 255;
  }
  for (const row of sourceOAuth) {
    if (!validOAuth(row) || !source.has(row.user_id)) { note('invalid-source-oauth'); continue; }
    const key = tokenKey(row);
    if (sourceTokens.has(key)) note('duplicate-source-oauth');
    else sourceTokens.set(key, row.user_id);
    if (canonicalFor(row.user_id) !== row.user_id || !['GOOGLE', 'YANDEX'].includes(row.provider)) note('source-oauth-identity-needs-explicit-disposition');
  }
  if (failed()) return block('source', blockers);

  const target = new Map();
  const targetEmail = new Map(), targetTelegram = new Map();
  for (const row of targetUsers) {
    if (!row || !positiveId(row.id) || target.has(row.id)) { note('invalid-target-user'); continue; }
    target.set(row.id, row);
    const original = source.get(row.id);
    if (!original) { note('unexpected-target-user'); continue; }
    const key = emailKey(row.email);
    if (key === undefined || (row.telegram_id !== null && !telegram(row.telegram_id))
      || row.email_canonical !== key || !targetRoles.has(row.role)
      || [row.is_blocked, row.has_password, row.has_login, row.has_explicit_permissions, row.is_review_account]
        .some(value => typeof value !== 'boolean')) {
      note('invalid-target-identity'); continue;
    }
    register(targetEmail, key, row.id, 'duplicate-target-email');
    register(targetTelegram, row.telegram_id, row.id, 'duplicate-target-telegram');
    if (canonicalFor(row.id) !== row.id) {
      if (row.role !== 'USER' || !row.is_blocked || key !== null || row.telegram_id !== null || row.has_login
        || row.has_password || row.has_explicit_permissions || row.is_review_account) note('historical-alias-has-access');
      continue;
    }
    const expectedRole = row.id === approvedOwnerId ? 'OWNER' : legacyRoles.get(original.role);
    if (row.role !== expectedRole || row.has_explicit_permissions || row.is_review_account) note('target-role-policy-mismatch');
    if (row.is_blocked !== original.is_blocked) note('target-block-state-mismatch');
    if (key !== emailKey(original.email) || row.telegram_id !== original.telegram_id) note('target-identity-owner-mismatch');
    // The pinned importer deliberately does not hydrate legacy local passwords.
    if (row.has_password || row.has_login) note('target-local-credentials-present');
  }
  for (const row of sourceUsers) {
    if (canonicalFor(row.id) === row.id && !target.has(row.id)) note('canonical-target-user-missing');
  }
  const targetTokens = new Set();
  for (const row of targetOAuth) {
    if (!validOAuth(row) || !target.has(row.user_id)) { note('invalid-target-oauth'); continue; }
    const key = tokenKey(row);
    if (targetTokens.has(key)) note('duplicate-target-oauth');
    targetTokens.add(key);
    if (canonicalFor(row.user_id) !== row.user_id || sourceTokens.get(key) !== row.user_id) note('target-oauth-owner-mismatch');
  }
  for (const key of sourceTokens.keys()) if (!targetTokens.has(key)) note('target-oauth-missing');
  return failed() ? block('target', blockers) : {
    result: 'identity-policy-only', counts: { sourceAccounts: source.size, targetAccounts: target.size, oauthLinks: targetTokens.size },
    blockers: {},
  };
}
