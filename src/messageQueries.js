/**
 * Bounded message reads for API clients, and deleting one message.
 *
 * The browser loads whole conversations; a program polling for new messages
 * needs small pages and a cursor it can trust. The cursor is iMessageId, which
 * follows the order Echo stored messages in, so a message a carrier delivers
 * late still appears after the last one a client saw. Every query names the
 * business number, so an id belonging to another business reads as absent.
 */
const COLUMNS = `
    m.iMessageId, m.sMessageId, m.bInbound, m.iBusinessNumber, m.iCustomerNumber,
    m.text, m.dtCreated, m.eMessageEventTypeID, m.bIsRead,
    f.iErrorCode, f.description AS errorDescription
  FROM sms_tbl_Message m
  LEFT JOIN sms_tbl_MessageEvent f
    ON f.iMessageId = m.iMessageId AND f.eMessageEventTypeID = 8`;

const MAX_LIMIT = 100;

async function withMedia(db, messages) {
  if (!messages.length) return [];
  const [rows] = await db.query(
    `SELECT uidMediaId, iMessageId, iContentLength, bObtained, displayName,
            contentType, storagePath, thumbnailPath
       FROM sms_tbl_Media WHERE iMessageId IN (?) ORDER BY dtCreated`,
    [messages.map((m) => m.iMessageId)]
  );
  return messages.map((message) => ({
    ...message,
    media: rows.filter((row) => Number(row.iMessageId) === Number(message.iMessageId))
  }));
}

/** A positive integer, undefined when absent, or null when it is anything else. */
function positiveInteger(value) {
  if (value === undefined || value === '') return undefined;
  const number = /^\d+$/.test(String(value)) ? Number(value) : NaN;
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * Query-string values to a filter, or { error }.
 * `after` pages forward, oldest first; without it the newest come first and
 * `before` pages back.
 */
function parseMessageFilter(query) {
  const after = positiveInteger(query.after);
  const before = positiveInteger(query.before);
  const limit = positiveInteger(query.limit);
  if (after === null || before === null) return { error: 'after and before must be message ids' };
  if (after !== undefined && before !== undefined) return { error: 'use after or before, not both' };
  if (limit === null || limit === 0 || limit > MAX_LIMIT) return { error: `limit must be 1 to ${MAX_LIMIT}` };
  if (query.direction !== undefined && !['inbound', 'outbound'].includes(query.direction)) {
    return { error: 'direction must be inbound or outbound' };
  }
  return { after, before, limit: limit ?? 50, direction: query.direction, unread: query.unread === 'true' };
}

/** Returns { items, hasMore }. */
async function findMessages(db, iBusinessNumber, iCustomerNumber, filter) {
  const where = ['m.iBusinessNumber = ?'];
  const values = [iBusinessNumber];
  const add = (sql, ...params) => { where.push(sql); values.push(...params); };
  if (iCustomerNumber) add('m.iCustomerNumber = ?', iCustomerNumber);
  if (filter.after !== undefined) add('m.iMessageId > ?', filter.after);
  if (filter.before !== undefined) add('m.iMessageId < ?', filter.before);
  if (filter.direction) add('m.bInbound = ?', filter.direction === 'inbound' ? 1 : 0);
  if (filter.unread) add('m.bInbound = 1 AND m.bIsRead = 0');
  const order = filter.after === undefined ? 'DESC' : 'ASC';
  // One extra row answers "is there more?" without a second count query.
  const [rows] = await db.query(
    `SELECT ${COLUMNS} WHERE ${where.join(' AND ')} ORDER BY m.iMessageId ${order} LIMIT ?`,
    [...values, filter.limit + 1]
  );
  return { items: await withMedia(db, rows.slice(0, filter.limit)), hasMore: rows.length > filter.limit };
}

async function findMessage(db, iBusinessNumber, iMessageId) {
  const [rows] = await db.query(
    `SELECT ${COLUMNS} WHERE m.iBusinessNumber = ? AND m.iMessageId = ?`,
    [iBusinessNumber, iMessageId]
  );
  return (await withMedia(db, rows))[0] ?? null;
}

/** Deletes a message of this business. False when it has no such message. */
async function deleteMessage(db, iBusinessNumber, iMessageId) {
  // sms_usp_Message_DEL takes only an id, so ownership is settled here first.
  const [rows] = await db.query(
    'SELECT iMessageId FROM sms_tbl_Message WHERE iBusinessNumber = ? AND iMessageId = ?',
    [iBusinessNumber, iMessageId]
  );
  if (!rows.length) return false;
  await db.query('CALL sms_usp_Message_DEL(?)', [iMessageId]);
  return true;
}

module.exports = { findMessages, findMessage, deleteMessage, parseMessageFilter, positiveInteger };
