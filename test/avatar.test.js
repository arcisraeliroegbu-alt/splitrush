// Member avatars (src/utils/avatar.js + views/partials/avatar.ejs): DiceBear Identicon, generated
// locally from the permanent user id; white pattern on one solid palette colour; safe fallback.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const ejs = require('ejs');
const { avatarUri, avatarSvg, seedFor, AVATAR_COLOURS, FALLBACK_SEED } = require('../src/utils/avatar');

const ids = Array.from({ length: 40 }, () => crypto.randomUUID());
const fills = (svg) => [...svg.matchAll(/fill="#([0-9a-f]{6})"/gi)].map((m) => m[1].toUpperCase());
const background = (svg) => {
  const colours = fills(svg).filter((c) => c !== 'FFFFFF');
  assert.equal(new Set(colours).size, 1, 'one solid background colour');
  return colours[0];
};

function luminance(hex) {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('the same id always gives the same picture and colour (also in another case)', () => {
  for (const id of ids.slice(0, 10)) {
    assert.equal(avatarSvg(id), avatarSvg(id));
    assert.equal(avatarSvg(id.toUpperCase()), avatarSvg(id));
    assert.equal(avatarUri(id), avatarUri(id));
  }
});

test('different members get different pictures and a spread of colours', () => {
  const svgs = new Set(ids.map(avatarSvg));
  assert.ok(svgs.size >= 38, `${svgs.size} distinct of 40`);
  assert.ok(new Set(ids.map((id) => background(avatarSvg(id)))).size >= 5, 'several background colours');
});

test('white pattern on a solid palette colour, no gradients, enough contrast', () => {
  for (const id of ids) {
    const svg = avatarSvg(id);
    assert.ok(AVATAR_COLOURS.includes(background(svg)), 'background from the palette');
    assert.ok(fills(svg).includes('FFFFFF'), 'white pattern');
    assert.doesNotMatch(svg, /Gradient/i);
    assert.match(svg, /<title>|<metadata/i);   // DiceBear's own licence metadata (CC0)
  }
  for (const hex of AVATAR_COLOURS) {
    const ratio = 1.05 / (luminance(hex) + 0.05);
    assert.ok(ratio >= 4.5, `${hex} contrast ${ratio.toFixed(2)}`);
    assert.notEqual(hex.slice(0, 2), hex.slice(2, 4), `${hex} is not grey`);
  }
});

test('missing or invalid ids get the one fixed fallback; nothing typed reaches the SVG', () => {
  const fallback = avatarSvg(FALLBACK_SEED);
  for (const bad of [undefined, null, '', 42, {}, 'not-a-uuid', '<script>alert(1)</script>', `${ids[0]}"`]) {
    assert.equal(seedFor(bad), FALLBACK_SEED);
    assert.equal(avatarSvg(bad), fallback);
  }
  assert.doesNotMatch(avatarSvg('<script>alert(1)</script>'), /<script|alert/i);
});

test('generated locally: no external images, a data URI for <img>', () => {
  const svg = avatarSvg(ids[0]);
  assert.doesNotMatch(svg, /<image|href=/i);
  assert.match(avatarUri(ids[0]), /^data:image\/svg\+xml;/);
  assert.doesNotMatch(avatarUri(ids[0]), /api\.dicebear\.com/);
});

test('the partial renders one decorative <img> at the requested size', async () => {
  const file = path.join(__dirname, '..', 'views', 'partials', 'avatar.ejs');
  const html = await ejs.renderFile(file, { id: ids[1], size: 64, extraClass: 'x', avatarUri });
  assert.match(html, /^\s*<img class="avatar x" src="data:image\/svg\+xml;[^"]+" width="64" height="64" alt="" decoding="async">\s*$/);
  const odd = await ejs.renderFile(file, { id: 'nope', size: 9999, avatarUri });
  assert.match(odd, /width="40" height="40"/);
  assert.ok(odd.includes(avatarUri(FALLBACK_SEED).replace(/&/g, '&amp;').replace(/"/g, '&#34;')));
});
