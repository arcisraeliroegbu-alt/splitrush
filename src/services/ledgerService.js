// Append-only financial ledger writer. Rows are never updated (a DB trigger enforces this);
// corrections are made with new reversing entries.
async function record(db, { type, refType, refId, from, to, amount, currency = 'NGN' }) {
  if (!amount || amount <= 0) return;          // zero-value movements are not recorded
  await db.query(
    `INSERT INTO financial_ledger(transaction_type, reference_type, reference_id, debit_account, credit_account, amount, currency)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [type, refType, refId, from, to, amount, currency]);
}
module.exports = { record };
