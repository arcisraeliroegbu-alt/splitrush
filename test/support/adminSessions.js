// Test helper: admins need an emailed code per session (src/services/adminSessionService.js). Most tests are
// about something else, so every admin created in a throwaway test database gets a session that already
// passed that step, with sid = the admin's own id; the tests sign their tokens with that sid.
// The step itself is tested in test/audit-fixes.test.js, which doesn't use this.
async function trustTestAdmins(client) {
  await client.query(`
    CREATE FUNCTION test_trust_admin() RETURNS trigger AS $$
    BEGIN
      INSERT INTO admin_sessions(sid, user_id, expires_at) VALUES (NEW.id, NEW.id, now() + interval '1 day') ON CONFLICT DO NOTHING;
      RETURN NEW;
    END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER test_trust_admin AFTER INSERT OR UPDATE OF role ON users FOR EACH ROW WHEN (NEW.role = 'admin') EXECUTE FUNCTION test_trust_admin();`);
}
module.exports = { trustTestAdmins };
