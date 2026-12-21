'use strict';

const crypto = require('node:crypto');

const DEFAULT_SECRET = crypto.randomBytes(32).toString('hex');
const usedNonces = new Map();

function getSecret() {
  const envSecret = process.env.MP_TICKET_SECRET;
  if (typeof envSecret === 'string' && envSecret.trim().length >= 16) {
    return envSecret.trim();
  }
  return DEFAULT_SECRET;
}

function pruneNonces(now = Date.now()) {
  for (const [nonce, exp] of usedNonces.entries()) {
    if (exp <= now) usedNonces.delete(nonce);
  }
}

function issueMpTicket({ username, kind = 'account', ttlMs = 60_000, now = Date.now() }) {
  const cleanUser = String(username || '').trim();
  if (!cleanUser) throw new Error('username is required');
  const exp = now + Math.max(5_000, Math.min(Number(ttlMs) || 60_000, 300_000));
  const jti = crypto.randomBytes(12).toString('hex');
  const payload = Buffer.from(
    JSON.stringify({ u: cleanUser, k: kind === 'account' ? 'account' : 'guest', jti, exp }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSecret())
    .update(payload)
    .digest('base64url');
  return { ticket: `${payload}.${sig}`, exp, kind: kind === 'account' ? 'account' : 'guest' };
}

function verifyAndConsumeMpTicket(ticket, { now = Date.now(), consume = true } = {}) {
  if (typeof ticket !== 'string' || !ticket.includes('.')) {
    return { ok: false, reason: 'malformed_ticket' };
  }
  const [payload, sig] = ticket.split('.');
  if (!payload || !sig) return { ok: false, reason: 'malformed_ticket' };

  const expectedSig = crypto
    .createHmac('sha256', getSecret())
    .update(payload)
    .digest('base64url');

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'bad_signature' };
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (_) {
    return { ok: false, reason: 'invalid_payload' };
  }

  if (!claims || typeof claims.u !== 'string' || !claims.jti || typeof claims.exp !== 'number') {
    return { ok: false, reason: 'missing_claims' };
  }

  pruneNonces(now);
  if (claims.exp <= now) {
    return { ok: false, reason: 'expired' };
  }

  if (usedNonces.has(claims.jti)) {
    return { ok: false, reason: 'replay' };
  }

  if (consume) {
    usedNonces.set(claims.jti, claims.exp);
  }

  return {
    ok: true,
    username: claims.u.trim(),
    kind: claims.k === 'account' ? 'account' : 'guest',
    exp: claims.exp
  };
}

module.exports = {
  issueMpTicket,
  verifyAndConsumeMpTicket
};
