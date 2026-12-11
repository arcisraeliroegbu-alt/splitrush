// Cancels a member's unfinished email change (its emailed link stops working). Called, inside the same
// transaction and AFTER the users row is locked/updated, by everything that ends sessions because the
// account may have been in the wrong hands: password reset or change, "sign out of other devices", a
// Google claim of an unverified account, and suspension. Otherwise a link requested by a thief would
// still move the account to their address after the owner had secured it.
async function cancelPending(c, userId) {
  await c.query(
    'UPDATE email_change_requests SET cancelled_at=now() WHERE user_id=$1 AND used_at IS NULL AND cancelled_at IS NULL', [userId]);
}

module.exports = { cancelPending };
