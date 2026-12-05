// Test-only fake of the Paystack endpoints used for payout accounts and withdrawals
// (design/PAYSTACK_REFERENCE.md). Nothing leaves the machine. Install with install(realFetch) and
// steer it through `state`:
//   state.names[accountNumber] = 'ACCOUNT NAME'      -> GET /bank/resolve succeeds
//   state.transferMode = 'pending' | 'success' | 'otp' | 'low_balance' | 'bad_bank' | 'uncertain' | 'duplicate'
//   state.transfers[reference] = { status, amount, recipient }   (what GET /transfer/verify returns)
//   state.verifyMode = 'normal' | 'uncertain'
//   state.resolveMode = 'normal' | 'limited' (429)
//   state.balance = kobo
const state = {
  names: {},
  banks: [
    { id: 1, code: '044', name: 'Access Bank', active: true, is_deleted: false },
    { id: 2, code: '058', name: 'Guaranty Trust Bank', active: true, is_deleted: false },
    { id: 3, code: '057', name: 'Zenith Bank', active: true, is_deleted: false },
    { id: 4, code: '999', name: 'Closed Bank', active: false, is_deleted: false },
  ],
  recipients: {},
  transfers: {},
  transferMode: 'pending',
  verifyMode: 'normal',
  recipientMode: 'normal',
  resolveMode: 'normal',     // 'limited' = 429 like test mode's daily resolve limit
  balance: 100000000,
  calls: [],
};
let seq = 0;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function handle(url, options = {}) {
  const u = new URL(url);
  const method = (options.method || 'GET').toUpperCase();
  const body = options.body ? JSON.parse(options.body) : {};
  state.calls.push({ method, path: u.pathname, query: Object.fromEntries(u.searchParams), body });
  const p = u.pathname;
  if (p === '/bank' && method === 'GET') {
    const page = Number(u.searchParams.get('page') || 1);
    return json(200, { status: true, message: 'Banks retrieved', data: page === 1 ? state.banks : [] });
  }
  if (p === '/bank/resolve') {
    if (state.resolveMode === 'limited') return json(429, { status: false, message: 'Test mode daily limit of 3 live bank resolves exceeded.' });
    const name = state.names[u.searchParams.get('account_number')];
    return name
      ? json(200, { status: true, data: { account_number: u.searchParams.get('account_number'), account_name: name, bank_id: 1 } })
      : json(422, { status: false, message: 'Could not resolve account name. Check parameters or try again.' });
  }
  if (p === '/transferrecipient' && method === 'POST') {
    if (state.recipientMode === 'refuse') return json(400, { status: false, message: 'Account details are invalid' });
    if (state.recipientMode === 'down') return json(503, { status: false, message: 'Service unavailable' });
    seq += 1;
    const code = `RCP_fake${String(seq).padStart(6, '0')}`;
    state.recipients[code] = body;
    return json(200, { status: true, data: { recipient_code: code, active: true, type: 'nuban', details: { account_number: body.account_number, bank_code: body.bank_code } } });
  }
  if (p === '/transfer' && method === 'POST') {
    const mode = state.transferMode;
    if (mode === 'uncertain') return json(504, { status: false, message: 'Gateway timeout' });
    if (mode === 'low_balance') return json(400, { status: false, message: 'Your balance is not enough to fulfil this request' });
    if (mode === 'bad_bank') return json(400, { status: false, message: 'Bank code is invalid' });
    if (mode === 'duplicate') return json(400, { status: false, message: 'Please provide a unique reference. Reference already exists on a transfer' });   // real test-mode text
    const status = mode === 'success' ? 'success' : mode === 'otp' ? 'otp' : 'pending';
    const t = { reference: body.reference, amount: body.amount, currency: 'NGN', recipient: body.recipient, status, transfer_code: `TRF_${body.reference.slice(-8)}` };
    state.transfers[body.reference] = { ...t };
    // Like the real API (test mode): the initiate response's `recipient` is Paystack's numeric id, not the RCP_ code.
    return json(200, { status: true, message: mode === 'otp' ? 'Transfer requires OTP to continue' : 'Transfer has been queued', data: { ...t, recipient: 139725561 } });
  }
  const verify = p.match(/^\/transfer\/verify\/(.+)$/);
  if (verify) {
    if (state.verifyMode === 'uncertain') return json(502, { status: false, message: 'Bad gateway' });
    const t = state.transfers[decodeURIComponent(verify[1])];
    if (!t) return json(404, { status: false, message: 'Transfer not found' });
    return json(200, { status: true, data: { ...t, recipient: { recipient_code: t.recipient, details: {} } } });
  }
  if (p === '/balance') return json(200, { status: true, data: [{ currency: 'NGN', balance: state.balance }] });
  return json(404, { status: false, message: `not faked: ${method} ${p}` });
}

function install(realFetch) {
  global.fetch = (url, options) => (String(url).startsWith('https://api.paystack.co/') ? handle(String(url), options) : realFetch(url, options));
}

function reset() {
  state.transfers = {};
  state.transferMode = 'pending';
  state.verifyMode = 'normal';
  state.recipientMode = 'normal';
  state.resolveMode = 'normal';
  state.balance = 100000000;
  state.calls.length = 0;
}

module.exports = { state, install, reset, handle };
