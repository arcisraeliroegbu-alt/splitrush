// npm run config:check: checks this environment's settings without starting anything (design/DEPLOYMENT.md §2).
// Read-only; prints variable names, never values. Exit 1 if anything would break a flow.
require('dotenv').config();
const { appEnv, databaseTargetProblems } = require('../src/config/environment');
const { productionConfig } = require('../src/config/productionChecks');

let target;
try { target = appEnv(); } catch (e) { console.error(e.message); process.exit(1); }
const problems = [...databaseTargetProblems(), ...productionConfig().problems];
const { warnings } = productionConfig();
console.log(`APP_ENV=${target}${target === 'development' ? ' (production settings are only checked on staging/production; run with APP_ENV=staging or production to check those)' : ''}`);
warnings.forEach((w) => console.log(`Warning: ${w}`));
problems.forEach((p) => console.log(`PROBLEM: ${p}`));
console.log(problems.length ? `\n${problems.length} problem(s): a deploy with these settings is refused.` : '\nNo problems found.');
process.exitCode = problems.length ? 1 : 0;
