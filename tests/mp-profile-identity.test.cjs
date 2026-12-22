'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { issueMpTicket, verifyAndConsumeMpTicket } = require('../server/mp-ticket.cjs');

test('mp-ticket: valido, monouso (anti-replay) e scadenza', () => {
  const now = 1_700_000_000_000;
  const ticket = issueMpTicket({ username: 'Ghost_Wave', kind: 'account', ttlSec: 15, now });

  const first = verifyAndConsumeMpTicket(ticket, { now: now + 1_000 });
  assert.equal(first.ok, true);
  assert.equal(first.username, 'Ghost_Wave');
  assert.equal(first.kind, 'account');

  const replay = verifyAndConsumeMpTicket(ticket, { now: now + 2_000 });
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'replay_ticket');

  const expiredTicket = issueMpTicket({ username: 'Ghost_Wave', kind: 'account', ttlSec: 10, now });
  const expired = verifyAndConsumeMpTicket(expiredTicket, { now: now + 20_000 });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'expired_ticket');
});

test('mp-ticket: rifiuta firma manomessa e token malformati', () => {
  const ticket = issueMpTicket({ username: 'Ghost_Wave', kind: 'account', ttlSec: 30 });
  const tampered = ticket.slice(0, -1) + (ticket.endsWith('a') ? 'b' : 'a');
  assert.equal(verifyAndConsumeMpTicket(tampered).ok, false);
  assert.equal(verifyAndConsumeMpTicket('not-a-ticket').ok, false);
});

test('arena hello: ticket valido autentica il nome, replay/scaduto no', () => {
  const { Arena } = require('../server/arena.cjs');
  const arena = new Arena({ roundSeconds: 60 });
  arena.verifyMpTicket = verifyAndConsumeMpTicket;

  const sentA = [];
  const peerA = arena.connect(msg => sentA.push(msg), 1_700_000_000_000);
  const ticket = issueMpTicket({ username: 'Ghost_Wave', kind: 'account', ttlSec: 30, now: 1_700_000_000_000 });
  arena.receive(peerA, { t: 'hello', name: 'Guest99', authTicket: ticket }, 1_700_000_001_000);
  assert.equal(peerA.user.name, 'Ghost_Wave');
  assert.equal(peerA.user.authenticated, true);

  const sentB = [];
  const peerB = arena.connect(msg => sentB.push(msg), 1_700_000_002_000);
  arena.receive(peerB, { t: 'hello', name: 'Ghost_Wave', authTicket: ticket }, 1_700_000_002_000);
  assert.equal(peerB.user, null);
  assert.ok(sentB.some(m => m && m.t === 'auth_error' && m.reason === 'replay_ticket'));
});
