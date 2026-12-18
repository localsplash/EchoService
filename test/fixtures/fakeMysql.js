'use strict';
/**
 * Preloaded with `node --require` by the EchoBeat send test: stands in for
 * mysql2/promise so the real server runs with no database. Each query is
 * appended to FAKE_MYSQL_LOG; procedures answer as an empty database would,
 * except that a message insert returns an id.
 */
const fs = require('fs');
const Module = require('module');

const log = process.env.FAKE_MYSQL_LOG;
let nextId = 100;

function answer(sql) {
  if (/sms_usp_Message_INS/.test(sql)) return [[[{ iMessageId: nextId++ }]], []];
  if (/^\s*CALL/i.test(sql)) return [[[]], []];
  return [[], []];
}

const fake = {
  createPool: () => ({
    query: async (sql, params) => {
      if (log) fs.appendFileSync(log, JSON.stringify({ sql: String(sql).trim().slice(0, 80), params }) + '\n');
      return answer(String(sql));
    },
    end: async () => {},
  }),
};

const load = Module._load;
Module._load = function patched(request, ...rest) {
  if (request === 'mysql2/promise') return fake;
  return load.call(this, request, ...rest);
};
