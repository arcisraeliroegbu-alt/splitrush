// Sends ONE test report to Sentry to check SENTRY_DSN and your alert rules (design/MONITORING.md).
//   npm run monitoring:test
// Touches nothing else: no database, no payments, no emails.
require('dotenv').config();
const monitoring = require('../src/monitoring');

(async () => {
  if (!monitoring.init()) {
    console.error('SENTRY_DSN is not set, so monitoring is off. Add it to .env (see .env.example) and try again.');
    process.exit(1);
  }
  const error = new Error('SplitRush monitoring test: you can resolve this issue');
  monitoring.captureError(error, { area: 'test', op: 'monitoring_test' });
  const sent = await monitoring.flush(5000);
  console.log(sent
    ? 'Sent. It should appear in Sentry -> Issues within a minute (and in your email if an alert rule matches).'
    : 'Could not confirm delivery within 5 seconds: check SENTRY_DSN and that this server can reach sentry.io.');
  process.exit(sent ? 0 : 1);
})();
