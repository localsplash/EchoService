const test = require('node:test');
const assert = require('node:assert/strict');
const { findMessages, findMessage, deleteMessage, parseMessageFilter } = require('../src/messageQueries');

function fakeDb(...results) {
  const calls = [];
  return { calls, query: async (sql, values) => { calls.push({ sql, values }); return [results.shift() ?? []]; } };
}

test('filters are validated before they reach SQL', () => {
  assert.deepEqual(parseMessageFilter({}), { after: undefined, before: undefined, limit: 50, direction: undefined, unread: false });
  assert.equal(parseMessageFilter({ after: '0' }).after, 0);
  for (const bad of [{ after: '1 OR 1=1' }, { before: '-1' }, { after: ['1', '2'] }, { limit: '101' }, { limit: '0' }, { after: '1', before: '2' }, { direction: 'up' }]) {
    assert.ok(parseMessageFilter(bad).error, JSON.stringify(bad));
  }
});

test('a page is bounded, scoped to the business, and says whether more follow', async () => {
  const db = fakeDb([{ iMessageId: 5 }, { iMessageId: 6 }, { iMessageId: 7 }], [{ iMessageId: 6, uidMediaId: 'x' }]);
  const page = await findMessages(db, 7145550001, 0, parseMessageFilter({ after: '4', limit: '2', direction: 'inbound' }));
  assert.match(db.calls[0].sql, /iBusinessNumber = \?.*iMessageId > \?.*bInbound = \?.*ORDER BY m\.iMessageId ASC LIMIT \?/s);
  assert.deepEqual(db.calls[0].values, [7145550001, 4, 1, 3]);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.items.map((m) => [m.iMessageId, m.media.length]), [[5, 0], [6, 1]]);
});

test('without a cursor the newest come first; one conversation can be selected', async () => {
  const db = fakeDb([]);
  const page = await findMessages(db, 1, 2, parseMessageFilter({ unread: 'true' }));
  assert.match(db.calls[0].sql, /iCustomerNumber = \?.*bInbound = 1 AND m\.bIsRead = 0.*DESC/s);
  assert.deepEqual(db.calls[0].values, [1, 2, 51]);
  assert.deepEqual(page, { items: [], hasMore: false });
});

test('a message of another business reads as absent', async () => {
  const db = fakeDb([]);
  assert.equal(await findMessage(db, 1, 9), null);
  assert.deepEqual(db.calls[0].values, [1, 9]);
});

test('a message is deleted only for the business it belongs to', async () => {
  const other = fakeDb([]);
  assert.equal(await deleteMessage(other, 1, 9), false);
  assert.match(other.calls[0].sql, /iBusinessNumber = \? AND iMessageId = \?/);
  assert.deepEqual(other.calls.map((c) => c.values), [[1, 9]]);

  const own = fakeDb([{ iMessageId: 9 }]);
  assert.equal(await deleteMessage(own, 1, 9), true);
  assert.match(own.calls[1].sql, /sms_usp_Message_DEL/);
  assert.deepEqual(own.calls[1].values, [9]);
});
