// Member avatars: a DiceBear Identicon (https://www.dicebear.com/styles/identicon/, CC0), generated
// here on the server. Nothing is stored and nothing is fetched from DiceBear: the same user id always
// gives the same picture, so every member (old or new, password or Google) has one automatically.
//
// - Seed: the user's permanent id (users.id, a UUID). Anything else gets one fixed fallback picture,
//   so no user-typed text ever reaches the generator.
// - Look: white 5x5 symmetrical pattern on one solid colour from AVATAR_COLOURS (DiceBear picks the
//   colour from the seed, so it is fixed per member too), drawn as a circle.
// - Output: a data: URI for an <img> (allowed by the CSP's img-src; an SVG shown through <img> can't
//   run scripts). Rendered only through views/partials/avatar.ejs.
const { createAvatar } = require('@dicebear/core');
const identicon = require('@dicebear/identicon');

// Solid backgrounds, all with at least 4.5:1 contrast against the white pattern. Brand blue from
// design/DESIGN.md plus a coordinated set (owner's palette; orange and pink darkened for contrast).
const AVATAR_COLOURS = ['731BB9', '0040DC', '087F8C', '15803D', 'B45309', 'BE185D', 'DC2626', '5145A8'];

const OPTIONS = {
  backgroundColor: AVATAR_COLOURS,
  backgroundType: ['solid'],
  rowColor: ['ffffff'],   // the pattern is always white
  scale: 70,              // keeps the square pattern inside the circle
  radius: 50,             // circular
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FALLBACK_SEED = 'splitrush-member';

// Ids are case-insensitive UUIDs; one spelling per member so the picture never changes.
function seedFor(userId) {
  return typeof userId === 'string' && UUID.test(userId) ? userId.toLowerCase() : FALLBACK_SEED;
}

// Small cache: a page shows the same few members again and again. Oldest entry dropped when full.
const CACHE_LIMIT = 1000;
const cache = new Map();

function avatarUri(userId) {
  const seed = seedFor(userId);
  let uri = cache.get(seed);
  if (!uri) {
    uri = createAvatar(identicon, { ...OPTIONS, seed }).toDataUri();
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(seed, uri);
  }
  return uri;
}

function avatarSvg(userId) {
  return createAvatar(identicon, { ...OPTIONS, seed: seedFor(userId) }).toString();
}

module.exports = { avatarUri, avatarSvg, seedFor, AVATAR_COLOURS, FALLBACK_SEED };
