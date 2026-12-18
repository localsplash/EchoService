'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { fitImageForMms, TARGET_BYTES } = require('../src/mmsImage');
const { MAX_MMS_PART_ENCODED_BYTES } = require('../src/tychron');

/** A noisy image: random pixels do not compress, so it is genuinely large. */
async function noisyImage(width, height, format, channels = 3) {
  const raw = Buffer.alloc(width * height * channels);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24 ^ (i & 0xff);
  return sharp(raw, { raw: { width, height, channels } })[format]().toBuffer();
}

test('a large phone-sized PNG is shrunk to a JPEG Tychron will carry', async () => {
  const buffer = await noisyImage(3000, 2000, 'png', 4);
  assert.ok(buffer.length > 1.5 * 1024 * 1024, `fixture is ${buffer.length} bytes`);
  const out = await fitImageForMms({ buffer, contentType: 'image/png', displayName: 'photo-ab12.png' });
  assert.equal(out.resized, true);
  assert.equal(out.contentType, 'image/jpeg');
  assert.equal(out.displayName, 'photo-ab12.jpg');
  assert.ok(out.buffer.length <= TARGET_BYTES, `${out.buffer.length} bytes`);
  assert.ok(out.buffer.toString('base64').length < MAX_MMS_PART_ENCODED_BYTES);
  const meta = await sharp(out.buffer).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok(Math.max(meta.width, meta.height) <= 1600);
  assert.ok(Math.abs(meta.width / meta.height - 1.5) < 0.01, 'aspect ratio kept');
});

test('a large JPEG is reduced; small images and non-images are left exactly as they are', async () => {
  const big = await noisyImage(4000, 3000, 'jpeg');
  const reduced = await fitImageForMms({ buffer: big, contentType: 'image/jpeg', displayName: 'IMG_1.jpg' });
  assert.equal(reduced.resized, true);
  assert.ok(reduced.buffer.length <= TARGET_BYTES);

  const small = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#336699' } }).png().toBuffer();
  const kept = await fitImageForMms({ buffer: small, contentType: 'image/png', displayName: 'logo.png' });
  assert.equal(kept.resized, false);
  assert.equal(kept.buffer, small);
  assert.equal(kept.contentType, 'image/png');

  const video = Buffer.alloc(2 * 1024 * 1024, 7);
  const untouched = await fitImageForMms({ buffer: video, contentType: 'video/mp4', displayName: 'clip.mp4' });
  assert.equal(untouched.resized, false);
  assert.equal(untouched.buffer, video);
});

test('an image that cannot be decoded is passed through rather than failing the send', async () => {
  const junk = Buffer.alloc(TARGET_BYTES + 10, 1);
  const out = await fitImageForMms({ buffer: junk, contentType: 'image/jpeg', displayName: 'broken.jpg' });
  assert.equal(out.resized, false);
  assert.equal(out.buffer, junk);
  assert.match(out.note, /could not be read/);
});
