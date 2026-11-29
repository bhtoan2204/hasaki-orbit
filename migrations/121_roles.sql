-- Roles for a team: admin, dev, tester, ba (src/authz/roles.ts). The former "member" could do what a developer does
-- now, so existing members become developers and nobody loses access.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
UPDATE users SET role = 'dev' WHERE role = 'member';
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'dev', 'tester', 'ba'));
