'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../src/spamCheck');
const SPAM_PROMPT = require('../src/spamPrompt');

const settings = { apiKey: 'test-key', model: 'gemini-test', baseUrl: 'https://gemini.example' };
const answer = (text, status = 200) => async () => new Response(JSON.stringify(
  status === 200 ? { candidates: [{ content: { parts: [{ text }] } }] } : { error: { message: text } }
), { status });

test('asks Gemini for exactly "0" or "1", with the prompt as instructions and only the message text as data', async (t) => {
  const old = global.fetch;
  t.after(() => { global.fetch = old; });
  let call;
  global.fetch = async (url, options) => { call = { url, options }; return answer('1')(); };
  assert.equal(await classify('Get your business on page 1 of Google! Reply YES', settings, 2), 1);
  assert.equal(call.url, 'https://gemini.example/v1beta/models/gemini-test:generateContent');
  assert.equal(call.options.headers['x-goog-api-key'], 'test-key');
  const body = JSON.parse(call.options.body);
  assert.equal(body.systemInstruction.parts[0].text, SPAM_PROMPT);
  assert.deepEqual(body.generationConfig, {
    temperature: 0, responseMimeType: 'text/x.enum', responseSchema: { type: 'STRING', enum: ['0', '1'] },
  });
  const sent = body.contents[0].parts[0].text;
  assert.match(sent, /Get your business on page 1 of Google/);
  assert.match(sent, /2 attachment\(s\)/);
  assert.doesNotMatch(sent, /\+1\d{10}/);
});

test('reads 0, and refuses anything that is not 0 or 1', async (t) => {
  const old = global.fetch;
  t.after(() => { global.fetch = old; });
  global.fetch = answer(' 0\n');
  assert.equal(await classify('Do you do gutters?', settings), 0);
  global.fetch = answer('maybe');
  await assert.rejects(classify('x', settings), /not 0 or 1/);
  global.fetch = answer('API key not valid', 400);
  await assert.rejects(classify('x', settings), (error) => error.status === 400 && /API key not valid/.test(error.message));
  global.fetch = async () => new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }));
  await assert.rejects(classify('x', settings), /blocked the request: SAFETY/);
});
