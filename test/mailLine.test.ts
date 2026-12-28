import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMailLine, isTemporary } from '../server/mailLine';

const tick = () => new Promise<void>((r) => setImmediate(r));
/** What Microsoft 365 answers a mailbox that has too many connections open. */
const notNow = () => Object.assign(new Error('Message failed: 432 4.3.2 Concurrent connections limit exceeded.'), { responseCode: 432 });
const refused = () => Object.assign(new Error('550 no such mailbox'), { responseCode: 550 });

test('mail line: one send at a time, in the order they were asked for', async () => {
  const send = createMailLine({ retryMs: () => 5 });
  let open = 0;
  let peak = 0;
  const order: number[] = [];
  const one = (n: number) => async () => {
    open += 1;
    peak = Math.max(peak, open);
    await tick();
    await tick();
    order.push(n);
    open -= 1;
    return n;
  };
  const got = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => send(one(n))));
  assert.deepEqual(got, [1, 2, 3, 4, 5, 6], 'each caller gets its own answer');
  assert.deepEqual(order, [1, 2, 3, 4, 5, 6]);
  assert.equal(peak, 1, 'never two at once');
  // The line is free again afterwards.
  assert.equal(await send(one(7)), 7);
});

test('mail line: an urgent email goes ahead of the ones that can wait, behind the urgent ones before it', async () => {
  const send = createMailLine({ retryMs: () => 5 });
  const order: string[] = [];
  const one = (name: string) => async () => {
    await tick();
    order.push(name);
  };
  // "a" starts at once; the rest wait behind it.
  await Promise.all([send(one('a')), send(one('b')), send(one('c')), send(one('password'), true), send(one('test email'), true)]);
  assert.deepEqual(order, ['a', 'password', 'test email', 'b', 'c']);
});

test('mail line: "not now" from the mail server is tried again after a pause; a refusal is not', async () => {
  const pauses: number[] = [];
  const told: number[] = [];
  const send = createMailLine({ retryMs: () => 5000, sleep: async (ms) => void pauses.push(ms), onRetry: (_e, ms) => void told.push(ms) });
  const failing = (times: number, error: () => Error) => {
    let calls = 0;
    const task = async () => {
      calls += 1;
      if (calls <= times) throw error();
      return 'sent';
    };
    return { task, calls: () => calls };
  };

  // Twice "not now", then it goes: 5 seconds, then 20.
  const a = failing(2, notNow);
  assert.equal(await send(a.task), 'sent');
  assert.equal(a.calls(), 3);
  assert.deepEqual(pauses, [5000, 20000]);
  assert.deepEqual(told, [5000, 20000], 'each second try is reported, for the log');

  // Still "not now" on the third try: the caller hears what the mail server said.
  const b = failing(9, notNow);
  await assert.rejects(send(b.task), /432/);
  assert.equal(b.calls(), 3);

  // Someone is waiting on the screen: one second try only.
  pauses.length = 0;
  const c = failing(9, notNow);
  await assert.rejects(send(c.task, true), /432/);
  assert.equal(c.calls(), 2);
  assert.deepEqual(pauses, [5000]);

  // A refusal, or a mail server that cannot be reached, is final: nothing waits behind it.
  pauses.length = 0;
  const d = failing(9, refused);
  const e = failing(9, () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ESOCKET' }));
  const f = failing(0, notNow);
  const [rd, re, rf] = await Promise.allSettled([send(d.task), send(e.task), send(f.task)]);
  assert.equal(rd.status, 'rejected');
  assert.equal(re.status, 'rejected');
  assert.deepEqual(rf, { status: 'fulfilled', value: 'sent' }, 'a failed email does not stop the next one');
  assert.deepEqual([d.calls(), e.calls(), f.calls()], [1, 1, 1]);
  assert.deepEqual(pauses, []);
});

test('mail line: which answers mean "try again later"', () => {
  assert.equal(isTemporary({ responseCode: 432 }), true);
  assert.equal(isTemporary({ responseCode: 421 }), true);
  assert.equal(isTemporary({ responseCode: 451 }), true);
  assert.equal(isTemporary({ responseCode: 550 }), false);
  assert.equal(isTemporary({ responseCode: 535 }), false);
  assert.equal(isTemporary({ code: 'ETIMEDOUT' }), false);
  assert.equal(isTemporary(new Error('boom')), false);
  assert.equal(isTemporary(null), false);
});
