'use strict';

const crypto = require('node:crypto');

const DEFAULT_TTL_SEC = 60;
const consumedJti = new Map();

function sweepConsumed(now) {
  for (const [jti, exp] of consumedJti.entries()) {
    if (exp <= now) consumedJti.delete(jti);
  }
}

function getKeyPair() {
  const privPem = process.env.MP_TICKET_ED25519_PRIVATE_KEY_PEM;
  if (privPem) {
    const privateKey = crypto.createPrivateKey(privPem);
    const publicKey = crypto.createPublicKey(privateKey);
    return { privateKey, publicKey, publicJwk: publicKey.export({ format: 'jwk' }) };
  }
  if (!globalThis.__co2EphemEd25519) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    globalThis.__co2EphemEd25519 = {
      privateKey,
      publicKey,
      publicJwk: publicKey.export({ format: 'jwk' }),
    };
  }
  return globalThis.__co2EphemEd25519;
}

function b64uEncode(bufOrStr) {
  return Buffer.from(bufOrStr).toString('base64url');
}

function b64uDecode(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

function issueMpTicket({ username, kind = 'account', scope = 'mp', ttlSec = DEFAULT_TTL_SEC, now = Date.now() }) {
  const cleanUser = String(username || '').trim();
  if (!/^[\p{L}\d_-]{2,16}$/u.test(cleanUser)) {
    throw new Error('Invalid username for mp ticket');
  }
  const { privateKey } = getKeyPair();
  const payload = {
    v: 2,
    alg: 'EdDSA',
    sub: cleanUser,
    kind: kind === 'guest' ? 'guest' : 'account',
    scope: String(scope || 'mp'),
    jti: crypto.randomUUID(),
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + Math.max(5, Math.min(300, Number(ttlSec) || DEFAULT_TTL_SEC)),
  };
  const headerB64 = b64uEncode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
  const payloadB64 = b64uEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign(null, Buffer.from(signingInput), privateKey);
  return `${signingInput}.${b64uEncode(sig)}`;
}

function verifyEd25519Signature(token, { now = Date.now(), expectedScope = null } = {}) {
  if (typeof token !== 'string') return { ok: false, reason: 'missing_ticket' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_ticket' };
  const [headerB64, payloadB64, sigB64] = parts;
  let payload;
  try {
    payload = JSON.parse(b64uDecode(payloadB64).toString('utf8'));
  } catch (_) {
    return { ok: false, reason: 'invalid_payload' };
  }
  if (!payload || typeof payload.sub !== 'string' || typeof payload.jti !== 'string' || typeof payload.exp !== 'number') {
    return { ok: false, reason: 'invalid_claims' };
  }
  if (expectedScope && payload.scope && payload.scope !== expectedScope) {
    return { ok: false, reason: 'scope_mismatch' };
  }
  if (payload.exp <= Math.floor(now / 1000)) {
    return { ok: false, reason: 'expired_ticket' };
  }
  const { publicKey } = getKeyPair();
  const okSig = crypto.verify(null, Buffer.from(`${headerB64}.${payloadB64}`), publicKey, b64uDecode(sigB64));
  if (!okSig) return { ok: false, reason: 'bad_signature' };
  return { ok: true, payload };
}

function verifyAndConsumeMpTicket(token, { now = Date.now(), expectedScope = null } = {}) {
  sweepConsumed(now);
  const res = verifyEd25519Signature(token, { now, expectedScope });
  if (!res.ok) return res;
  const { jti, exp, sub, scope } = res.payload;
  if (consumedJti.has(jti)) return { ok: false, reason: 'replay_ticket' };
  consumedJti.set(jti, exp * 1000 + 5000);
  return { ok: true, username: sub, kind: res.payload.kind === 'guest' ? 'guest' : 'account', scope, jti };
}

function getPublicTicketKeyJwk() {
  return getKeyPair().publicJwk;
}

module.exports = {
  issueMpTicket,
  verifyEd25519Signature,
  verifyAndConsumeMpTicket,
  getPublicTicketKeyJwk,
};
