// Encrypts shared-login details and invite links (AES-256-GCM, authenticated). Keys come only from
// the environment, never the database or source code:
//   SUBSCRIPTION_CREDENTIALS_KEY           current key (base64, 32 bytes)
//   SUBSCRIPTION_CREDENTIALS_KEY_VERSION   its version number (default 1), stored with each record
//   SUBSCRIPTION_CREDENTIALS_OLD_KEYS      previous keys still needed to read older records,
//                                          "version:base64,version:base64" (key rotation)
// Records encrypted with an old key are re-encrypted with the current key when next read or saved.
const crypto = require('crypto');
const { AppError } = require('../utils/errors');

function decodeKey(encoded) {
  const key = Buffer.from(String(encoded || '').trim(), 'base64');
  if (key.length !== 32) throw new AppError(503, 'Subscription credential encryption is misconfigured');
  return key;
}

function currentVersion() {
  const v = Number.parseInt(process.env.SUBSCRIPTION_CREDENTIALS_KEY_VERSION || '1', 10);
  return Number.isInteger(v) && v > 0 ? v : 1;
}

function keyFor(version) {
  if (!process.env.SUBSCRIPTION_CREDENTIALS_KEY) throw new AppError(503, 'Subscription credential encryption is not configured');
  if (!version || Number(version) === currentVersion()) return decodeKey(process.env.SUBSCRIPTION_CREDENTIALS_KEY);
  const old = String(process.env.SUBSCRIPTION_CREDENTIALS_OLD_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((pair) => { const i = pair.indexOf(':'); return [Number(pair.slice(0, i)), pair.slice(i + 1)]; })
    .find(([v]) => v === Number(version));
  if (!old) throw new AppError(503, `The key for stored access details (version ${version}) is not configured`);
  return decodeKey(old[1]);
}

function encrypt(value) {
  const nonce = crypto.randomBytes(12);
  const keyVersion = currentVersion();
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(keyVersion), nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { ciphertext, nonce, authTag: cipher.getAuthTag(), keyVersion };
}

function decrypt(record) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(record.key_version), record.nonce);
  decipher.setAuthTag(record.auth_tag);
  try {
    const cleartext = Buffer.concat([decipher.update(record.ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(cleartext);
  } catch {
    throw new AppError(500, 'Stored subscription credentials could not be decrypted');
  }
}

const needsReencryption = (record) => Number(record.key_version || 1) !== currentVersion();

// Re-encrypts one record with the current key (used lazily on read, and by rotateAll).
async function reencrypt(db, subscriptionId) {
  return db.withTransaction(async (c) => {
    const { rows: [r] } = await c.query('SELECT * FROM subscription_credentials WHERE subscription_id=$1 FOR UPDATE', [subscriptionId]);
    if (!r || !needsReencryption(r)) return false;
    const e = encrypt(decrypt(r));
    await c.query(`UPDATE subscription_credentials SET ciphertext=$2, nonce=$3, auth_tag=$4, key_version=$5, updated_at=now() WHERE subscription_id=$1`,
      [subscriptionId, e.ciphertext, e.nonce, e.authTag, e.keyVersion]);
    return true;
  });
}

// Re-encrypts every record still on an old key (run after changing SUBSCRIPTION_CREDENTIALS_KEY).
async function rotateAll(db) {
  const { rows } = await db.query('SELECT subscription_id, key_version FROM subscription_credentials');
  let done = 0;
  for (const r of rows) if (needsReencryption(r) && await reencrypt(db, r.subscription_id)) done += 1;
  return done;
}

// The access details a listing keeps for its method: a login (Password) or an invite link. Only that
// method's fields are kept; anything else sent is dropped. Shared by listing creation (share wizard)
// and later updates (PUT /api/subscriptions/:id/credentials).
function accessValueFor(method, input = {}) {
  const allowed = method === 'invite_link' ? ['inviteLink', 'instructions'] : ['username', 'password', 'instructions'];
  const value = Object.fromEntries(Object.entries(input || {})
    .filter(([key, item]) => allowed.includes(key) && typeof item === 'string' && item !== ''));
  if (method === 'invite_link' && !value.inviteLink) throw new AppError(422, 'Enter the invite link members should open', 'ACCESS_DETAILS_REQUIRED');
  if (method === 'credentials' && !(value.username && value.password)) {
    throw new AppError(422, 'Enter the account email or username and the password', 'ACCESS_DETAILS_REQUIRED');
  }
  return value;
}

// Encrypts and saves (or replaces) a listing's access details inside the caller's transaction.
// Returns true when details already existed (an update).
async function store(client, subscriptionId, value, userId) {
  const encrypted = encrypt(value);
  const { rows: [before] } = await client.query('SELECT 1 FROM subscription_credentials WHERE subscription_id=$1', [subscriptionId]);
  await client.query(
    `INSERT INTO subscription_credentials(subscription_id,ciphertext,nonce,auth_tag,key_version,updated_by)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT(subscription_id) DO UPDATE SET ciphertext=EXCLUDED.ciphertext,
       nonce=EXCLUDED.nonce,auth_tag=EXCLUDED.auth_tag,key_version=EXCLUDED.key_version,
       updated_by=EXCLUDED.updated_by,updated_at=now()`,
    [subscriptionId, encrypted.ciphertext, encrypted.nonce, encrypted.authTag, encrypted.keyVersion, userId]);
  return Boolean(before);
}

module.exports = { encrypt, decrypt, needsReencryption, reencrypt, rotateAll, currentVersion, accessValueFor, store };
