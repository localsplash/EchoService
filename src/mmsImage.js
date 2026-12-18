'use strict';

/**
 * Fit an outgoing MMS image within what Tychron will carry.
 *
 * Tychron refuses a part over 2 MB once base64-encoded (about 1.5 MB of file)
 * and advises staying under 1 MB, since some carriers reject more. Phones
 * routinely produce photos of 2–5 MB, which the composer accepts (it allows
 * 3.5 MB, a limit set for Bandwidth), so without this nearly every photo
 * failed to send. Handsets shrink MMS images the same way before sending.
 *
 * An image already small enough is sent untouched. A larger one is
 * re-encoded as JPEG — orientation applied, transparency flattened onto
 * white — at decreasing size and quality until it fits. Animated GIFs and
 * anything that is not an image are left alone; tychron.js still refuses
 * them with a clear message if they are too large.
 */

const path = require('path');
const sharp = require('sharp');

/** About 800 KB once base64-encoded: inside Tychron's 1 MB guidance. */
const TARGET_BYTES = 600 * 1024;
/** Longest side, then smaller if quality alone is not enough. */
const STEPS = [
  { edge: 1600, quality: 82 },
  { edge: 1600, quality: 70 },
  { edge: 1280, quality: 70 },
  { edge: 1024, quality: 65 },
  { edge: 800, quality: 60 },
  { edge: 640, quality: 55 },
];
const RESIZABLE = /^image\/(jpeg|png|webp|gif|bmp|tiff|avif|heic|heif)$/;

/**
 * @param {{ buffer: Buffer, contentType: string, displayName: string }} attachment
 * @returns {Promise<{ buffer: Buffer, contentType: string, displayName: string, resized: boolean, note?: string }>}
 */
async function fitImageForMms(attachment, targetBytes = TARGET_BYTES) {
  const same = { ...attachment, resized: false };
  const type = String(attachment.contentType || '').toLowerCase();
  if (attachment.buffer.length <= targetBytes || !RESIZABLE.test(type)) return same;

  let metadata;
  try {
    metadata = await sharp(attachment.buffer, { animated: true }).metadata();
  } catch (error) {
    return { ...same, note: `not resized, could not be read as an image: ${error.message}` };
  }
  if ((metadata.pages || 1) > 1) return { ...same, note: 'not resized: animated' };

  let best = null;
  for (const step of STEPS) {
    const buffer = await sharp(attachment.buffer)
      .rotate() // apply EXIF orientation before it is stripped
      .resize({ width: step.edge, height: step.edge, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: step.quality, mozjpeg: true })
      .toBuffer();
    best = buffer;
    if (buffer.length <= targetBytes) break;
  }

  const base = path.basename(attachment.displayName || 'image', path.extname(attachment.displayName || ''));
  return {
    ...attachment,
    buffer: best,
    contentType: 'image/jpeg',
    displayName: `${base}.jpg`,
    resized: true,
    note: `${Math.round(attachment.buffer.length / 1024)} KB ${type} -> ${Math.round(best.length / 1024)} KB image/jpeg`,
  };
}

module.exports = { fitImageForMms, TARGET_BYTES };
