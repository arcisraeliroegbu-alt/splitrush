// Which deployment this is, and how to reach its database (design/DEPLOYMENT.md).
//
// APP_ENV: development | staging | production. Defaults to production when NODE_ENV=production,
// otherwise development. Staging runs with NODE_ENV=production (secure cookies, no dev switches) and
// APP_ENV=staging, so the two can never be confused with each other.
//
// DATABASE_SSL: disable | require | verify. Defaults to "require" on staging and production (encrypted;
// the server certificate is not checked: Render's internal connections use self-signed certificates and
// don't support verification) and, in development, to whatever DATABASE_URL says (usually no SSL for a
// local PostgreSQL). "verify" also checks the certificate (optionally against DATABASE_SSL_CA, a PEM).
// When DATABASE_SSL decides, ssl parameters in DATABASE_URL are removed so the two can't conflict
// (node-postgres would otherwise let the URL win).
const ENVIRONMENTS = ['development', 'staging', 'production'];
const SSL_MODES = ['disable', 'require', 'verify'];
const URL_SSL_PARAMS = ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslcrl', 'uselibpqcompat'];
const LOCAL_HOSTS = /^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/i;

function appEnv(env = process.env) {
  const value = String(env.APP_ENV || (env.NODE_ENV === 'production' ? 'production' : 'development')).trim().toLowerCase();
  if (!ENVIRONMENTS.includes(value)) throw new Error(`APP_ENV must be one of ${ENVIRONMENTS.join(', ')}`);
  return value;
}
const isDeployed = (env = process.env) => appEnv(env) !== 'development';

function parseDatabaseUrl(url) {
  try { return new URL(url); } catch {
    throw new Error('DATABASE_URL is not a valid postgres:// URL (special characters in the password must be percent-encoded)');
  }
}

// Host and database name only: safe for logs (never the user or password).
function describeDatabase(url) {
  try { const u = new URL(url); return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`; } catch { return '(unreadable DATABASE_URL)'; }
}

function sslMode(env = process.env) {
  const explicit = String(env.DATABASE_SSL || '').trim().toLowerCase();
  if (explicit) {
    if (!SSL_MODES.includes(explicit)) throw new Error(`DATABASE_SSL must be one of ${SSL_MODES.join(', ')}`);
    return explicit;
  }
  return isDeployed(env) ? 'require' : null;           // null: leave it to DATABASE_URL
}

// Options for new pg.Pool(...).
function poolConfig(env = process.env, extra = {}) {
  const mode = sslMode(env);
  if (!mode) return { connectionString: env.DATABASE_URL, ...extra };
  const u = parseDatabaseUrl(env.DATABASE_URL);
  for (const p of URL_SSL_PARAMS) u.searchParams.delete(p);
  let ssl = false;
  if (mode === 'require') ssl = { rejectUnauthorized: false };
  if (mode === 'verify') ssl = { rejectUnauthorized: true, ...(env.DATABASE_SSL_CA ? { ca: env.DATABASE_SSL_CA.replace(/\\n/g, '\n') } : {}) };
  return { connectionString: u.toString(), ssl, ...extra };
}

// Problems that must stop a staging/production server or migration before it touches a database.
function databaseTargetProblems(env = process.env) {
  const problems = [];
  if (!env.DATABASE_URL) return ['DATABASE_URL is missing'];
  const target = appEnv(env);
  if (target === 'development') return problems;
  const u = parseDatabaseUrl(env.DATABASE_URL);
  if (LOCAL_HOSTS.test(u.hostname)) problems.push(`APP_ENV=${target} must not use a database on this machine (${describeDatabase(env.DATABASE_URL)})`);
  if (sslMode(env) === 'disable') problems.push(`APP_ENV=${target} needs an encrypted database connection: remove DATABASE_SSL=disable`);
  if (env.NODE_ENV !== 'production') problems.push(`APP_ENV=${target} must run with NODE_ENV=production`);
  return problems;
}

// How many proxies stand between the visitor and this app (Express "trust proxy"; audit M-9). Too few and
// every visitor looks like the same proxy, so one person's failed sign-ins slow everyone down; too many and
// visitors can fake their address. Find the right number with GET /api/admin/client-ip (DEPLOYMENT.md).
function trustProxyHops(env = process.env) {
  const raw = String(env.TRUST_PROXY_HOPS || '').trim();
  if (!raw) return 1;
  if (!/^\d$/.test(raw)) throw new Error('TRUST_PROXY_HOPS must be a whole number from 0 to 9');
  return Number(raw);
}

module.exports = { trustProxyHops, ENVIRONMENTS, appEnv, isDeployed, sslMode, poolConfig, describeDatabase, databaseTargetProblems };
