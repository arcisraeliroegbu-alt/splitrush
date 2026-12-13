'use strict';
// Home greeting (owner decisions 2026-12-13/14): a short, fun line in English or light Nigerian Pidgin
// (no Yoruba, Igbo or Hausa) that changes with the time of day in
// Lagos. Each time slot has a few lines; one is picked per member per Lagos day, so it stays the same
// on refresh and changes tomorrow. Chosen on the server, so the text never flickers. No numbers, no
// prices: only the member's first name (escaped by EJS where it is rendered).

const TIME_ZONE = 'Africa/Lagos';

// [from hour, to hour) in Lagos time. The night slot wraps past midnight.
const SLOTS = [
  { key: 'morning', from: 5, to: 12, lines: [
    (n) => `Good morning, ${n} ☀️`,
    (n) => `How far, ${n}? Hope you slept well 😴`,
    (n) => `Rise and shine, ${n}. Today go better 🌅`,
  ] },
  { key: 'afternoon', from: 12, to: 16, lines: [
    (n) => `Good afternoon, ${n} 🌤️`,
    (n) => `${n}, how work dey go? 💼`,
    (n) => `Hope you don chop, ${n}? 🍛`,
  ] },
  { key: 'evening', from: 16, to: 21, lines: [
    (n) => `Good evening, ${n} 🌆`,
    (n) => `You don reach house, ${n}? 🏠`,
    (n) => `${n}, how traffic take you today? 🚗`,
    (n) => `Hope light dey your side, ${n} 💡`,
  ] },
  { key: 'night', from: 21, to: 5, lines: [
    (n) => `Still awake, ${n}? 🌙`,
    (n) => `Night owl mode, ${n} 🦉`,
    (n) => `${n}, no forget to rest o 😴`,
    (n) => `Late-night scroll, ${n}? We dey here 🌌`,
  ] },
];

// Members without a usable first name get one plain line per slot instead.
const NAMELESS = {
  morning: 'Good morning ☀️',
  afternoon: 'Good afternoon 🌤️',
  evening: 'Good evening 🌆',
  night: 'Still awake? 🌙',
};

function lagosParts(now) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

function slotFor(hour) {
  return SLOTS.find((s) => (s.from < s.to ? hour >= s.from && hour < s.to : hour >= s.from || hour < s.to));
}

// Small stable string hash (FNV-1a), so the same member sees the same line all day.
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function firstNameOf(user) {
  const raw = (user && (user.first_name || String(user.full_name || '').trim().split(/\s+/)[0])) || '';
  const name = String(raw).trim().slice(0, 40);
  return name || null;
}

function homeGreeting(user, now = new Date()) {
  const { day, hour } = lagosParts(now);
  const slot = slotFor(hour);
  const name = firstNameOf(user);
  if (!name) return { slot: slot.key, text: NAMELESS[slot.key] };
  const pick = hash(`${(user && user.id) || ''}|${day}|${slot.key}`) % slot.lines.length;
  return { slot: slot.key, text: slot.lines[pick](name) };
}

module.exports = { homeGreeting, SLOTS };
