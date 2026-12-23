/** The DNS wire format as far as the sign-in relay reads it (`core/dns-message.ts`). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerWithout, buildQuery, readAddresses, readQuestion } from '../src/core/dns-message.ts';

/** An answer the way servers write one: a CNAME first, names as pointers. */
function answerTo(query: Buffer, addresses: string[]): Buffer {
  const reply = Buffer.from(query);
  reply[2] = 0x81;
  reply.writeUInt16BE(addresses.length + 1, 6);
  const cname = Buffer.from([0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 4, 1, 0x61, 0xc0, 12]);
  const records = addresses.map((address) => Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split('.').map(Number)]));
  return Buffer.concat([reply, cname, ...records]);
}

test('a query is read, its name lower-cased', () => {
  assert.deepEqual(readQuestion(buildQuery(7, 'Login.Example')), { name: 'login.example', type: 1, end: 31 });
});

test('addresses are read past a CNAME and compressed names', () => {
  assert.deepEqual(readAddresses(answerTo(buildQuery(1, 'a.example'), ['10.0.0.1', '203.0.113.5'])), ['10.0.0.1', '203.0.113.5']);
});

test('a refusal repeats the question, and does not announce the extra record it drops', () => {
  const query = buildQuery(0xbeef, 'mail.example', 1, true);
  const reply = answerWithout(query, readQuestion(query)!, 'refused');
  assert.equal(reply.readUInt16BE(0), 0xbeef);
  assert.equal(reply[2]! & 0x80, 0x80);
  assert.equal(reply[3]! & 0x0f, 5);
  assert.equal(reply.readUInt16BE(10), 0);
  assert.equal(reply.length, readQuestion(query)!.end);
});

test('no truncation of a message makes it throw, and none yields an address that was not there', () => {
  const query = buildQuery(1, 'a.example', 1, true);
  const answer = answerTo(buildQuery(1, 'a.example'), ['10.0.0.1']);
  for (let end = 0; end < query.length; end += 1) readQuestion(query.subarray(0, end));
  for (let end = 0; end < answer.length; end += 1) assert.deepEqual(readAddresses(answer.subarray(0, end)), []);
  assert.equal(readQuestion(answer), null, 'an answer is not a query');
});
