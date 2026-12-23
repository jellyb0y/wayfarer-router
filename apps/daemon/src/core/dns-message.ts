/**
 * The little of the DNS wire format the sign-in relay needs (`core/captive-portal.ts`): which name a query
 * asks for, which IPv4 addresses an answer carries, and two answers of its own.
 *
 * Pure, and every read is bounded: the bytes come from a client or from a network nobody here trusts, so
 * a malformed message is `null` or an empty list, never an exception.
 */

export const TYPE_A = 1;
const TYPE_OPT = 41;

export interface Question {
  name: string;
  type: number;
  /** Where the question section ends, so an answer can repeat it byte for byte. */
  end: number;
}

/** The single question of a query, or `null` for anything that is not one. */
export function readQuestion(message: Buffer): Question | null {
  if (message.length < 12) return null;
  const isQuery = (message[2]! & 0x80) === 0;
  const opcode = (message[2]! >> 3) & 0x0f;
  if (!isQuery || opcode !== 0 || message.readUInt16BE(4) !== 1) return null;
  const labels: string[] = [];
  let at = 12;
  for (;;) {
    const length = message[at];
    if (length === undefined || length > 63) return null;
    at += 1;
    if (length === 0) break;
    if (at + length > message.length || labels.length >= 127) return null;
    labels.push(message.toString('latin1', at, at + length));
    at += length;
  }
  if (at + 4 > message.length) return null;
  return { name: labels.join('.').toLowerCase(), type: message.readUInt16BE(at), end: at + 4 };
}

/** The addresses in the answer section. CNAMEs along the way are skipped, not followed: the answer holds both. */
export function readAddresses(message: Buffer): string[] {
  if (message.length < 12) return [];
  const questions = message.readUInt16BE(4);
  const answers = message.readUInt16BE(6);
  let at: number | null = 12;
  for (let i = 0; i < questions; i += 1) {
    at = skipName(message, at);
    if (at === null) return [];
    at += 4;
  }
  const found: string[] = [];
  for (let i = 0; i < answers; i += 1) {
    at = skipName(message, at);
    if (at === null || at + 10 > message.length) return found;
    const type = message.readUInt16BE(at);
    const length = message.readUInt16BE(at + 8);
    at += 10;
    if (at + length > message.length) return found;
    if (type === TYPE_A && length === 4) found.push([...message.subarray(at, at + 4)].join('.'));
    at += length;
  }
  return found;
}

function skipName(message: Buffer, from: number): number | null {
  let at = from;
  for (;;) {
    const length = message[at];
    if (length === undefined) return null;
    if (length === 0) return at + 1;
    // A pointer ends the name wherever it points; only its two bytes are ours to step over.
    if ((length & 0xc0) === 0xc0) return at + 2;
    at += length + 1;
  }
}

/** "No such record here" (`empty`) or "not answering that" (`refused`), carrying the query's own question. */
export function answerWithout(query: Buffer, question: Question, kind: 'empty' | 'refused'): Buffer {
  const reply = Buffer.from(query.subarray(0, question.end));
  reply[2] = 0x80 | (query[2]! & 0x01);
  reply[3] = 0x80 | (kind === 'refused' ? 5 : 0);
  reply.writeUInt16BE(0, 6);
  reply.writeUInt16BE(0, 8);
  // The query's OPT record is not repeated, so the count that announced it goes too.
  reply.writeUInt16BE(0, 10);
  return reply;
}

/** For tests: a query for one name, optionally with the OPT record real clients send. */
export function buildQuery(id: number, name: string, type = TYPE_A, withOpt = false): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header[2] = 0x01;
  header.writeUInt16BE(1, 4);
  if (withOpt) header.writeUInt16BE(1, 10);
  const labels = name.split('.').flatMap((label) => [Buffer.from([label.length]), Buffer.from(label, 'latin1')]);
  const tail = Buffer.from([0, type >> 8, type & 0xff, 0, 1]);
  const opt = withOpt ? Buffer.from([0, 0, TYPE_OPT, 0x04, 0xd0, 0, 0, 0, 0, 0, 0]) : Buffer.alloc(0);
  return Buffer.concat([header, ...labels, tail, opt]);
}
