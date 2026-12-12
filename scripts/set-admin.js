const { initDatabase } = require('../src/db');
const { hashPassword, verifyPassword } = require('../src/auth');

async function setAdmin() {
  const args = process.argv.slice(2);
  const email = args[0] || process.env.ADMIN_EMAIL || 'admin@bookworms.edu';
  const password = args[1] || process.env.ADMIN_PASSWORD || 'Admin@123';
  const fullName = args[2] || process.env.ADMIN_NAME || 'System Administrator';

  if (!email || !password) {
    console.error('Usage: node scripts/set-admin.js <email> <password> [fullName]');
    process.exit(1);
  }

  console.log(`Setting admin user:\n  Name: ${fullName}\n  Email: ${email}\n  Password: ${'*'.repeat(password.length)}`);

  let db;
  try {
    db = await initDatabase();
    const passwordHash = hashPassword(password);

    // Check if an admin exists
    const [existing] = await db.query('SELECT * FROM users WHERE role = "admin" ORDER BY id ASC LIMIT 1');

    if (existing.length > 0) {
      const adminId = existing[0].id;
      await db.execute(
        `UPDATE users 
         SET email = ?, full_name = ?, password_hash = ?, status = 'active'
         WHERE id = ?`,
        [email, fullName, passwordHash, adminId]
      );
      console.log(`Successfully updated existing admin (ID: ${adminId}, Card ID: ${existing[0].library_card_id}).`);
    } else {
      const cardId = 'ADM-2026-0001';
      await db.execute(
        `INSERT INTO users (library_card_id, full_name, email, role, status, password_hash)
         VALUES (?, ?, ?, 'admin', 'active', ?)`,
        [cardId, fullName, email, passwordHash]
      );
      console.log(`Successfully created new admin user with Card ID: ${cardId}.`);
    }

    // Verify written record
    const [users] = await db.query('SELECT * FROM users WHERE LOWER(email) = ?', [email.toLowerCase()]);
    if (users.length === 0) {
      throw new Error('Verification failed: User record not found after write.');
    }

    const testUser = users[0];
    const isMatch = verifyPassword(password, testUser.password_hash);
    if (!isMatch) {
      throw new Error('Verification failed: Password hash in database does not match the provided password.');
    }

    console.log('\n--- VERIFICATION SUCCESSFUL ---');
    console.log(`Email:           ${testUser.email}`);
    console.log(`Library Card ID: ${testUser.library_card_id}`);
    console.log(`Role:            ${testUser.role}`);
    console.log(`Password Hash:   ${testUser.password_hash.slice(0, 30)}... (Length: ${testUser.password_hash.length})`);
    console.log('You can now log in using either the Email or Library Card ID above with your password.');

  } catch (err) {
    console.error('Failed to set admin credentials:', err.message);
    process.exit(1);
  } finally {
    if (db) {
      await db.end();
    }
  }
}

setAdmin();
