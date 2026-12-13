// Nigerian phone numbers: accepts 08012345678, 8012345678, 2348012345678 and +2348012345678 (spaces,
// dashes, dots and brackets ignored) and returns the one stored form, +234 followed by 10 digits that
// don't start with 0. Anything else returns null.
function normalizeNigerianPhone(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/[\s\-.()]/g, '');
  let digits;
  if (/^\+234\d{10}$/.test(raw)) digits = raw.slice(4);
  else if (/^234\d{10}$/.test(raw)) digits = raw.slice(3);
  else if (/^0\d{10}$/.test(raw)) digits = raw.slice(1);
  else if (/^\d{10}$/.test(raw)) digits = raw;
  else return null;
  return /^[1-9]\d{9}$/.test(digits) ? `+234${digits}` : null;
}

// WhatsApp (wa.me) wants the international number as digits only, country code first: 234XXXXXXXXXX.
function whatsappDigits(value) {
  const phone = normalizeNigerianPhone(value);
  return phone ? phone.slice(1) : null;
}

// A wa.me link with an optional prefilled message. Built on the server only, from a stored number.
function whatsappLink(digits, text) {
  if (!/^\d{8,15}$/.test(String(digits || ''))) return null;
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

module.exports = { normalizeNigerianPhone, whatsappDigits, whatsappLink };
