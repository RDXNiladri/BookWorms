const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { initDatabase } = require('../src/db');

function toMysqlDatetime(val) {
  if (!val) return null;
  const s = String(val).trim();
  if (s.includes('T')) {
    return new Date(s).toISOString().slice(0, 19).replace('T', ' ');
  }
  return s.slice(0, 19);
}

async function migrate() {
  const sqlitePath = path.join(__dirname, '..', 'data', 'library.db');
  if (!fs.existsSync(sqlitePath)) {
    console.log('No SQLite database found at data/library.db. Initializing fresh MySQL database...');
    const pool = await initDatabase();
    await pool.end();
    return;
  }

  const sqlite = new DatabaseSync(sqlitePath);
  const pool = await initDatabase();

  try {
    const users = sqlite.prepare('SELECT * FROM users ORDER BY id ASC').all();
    const books = sqlite.prepare('SELECT * FROM books ORDER BY id ASC').all();
    const loans = sqlite.prepare('SELECT * FROM loans ORDER BY id ASC').all();
    const reservations = sqlite.prepare('SELECT * FROM reservations ORDER BY id ASC').all();
    const sessions = sqlite.prepare('SELECT * FROM sessions ORDER BY id ASC').all();
    const logs = sqlite.prepare('SELECT * FROM activity_logs ORDER BY id ASC').all();

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');

      await conn.query('TRUNCATE TABLE activity_logs');
      await conn.query('TRUNCATE TABLE reservations');
      await conn.query('TRUNCATE TABLE loans');
      await conn.query('TRUNCATE TABLE sessions');
      await conn.query('TRUNCATE TABLE books');
      await conn.query('TRUNCATE TABLE users');

      for (const u of users) {
        await conn.query(
          `INSERT INTO users (id, library_card_id, full_name, email, phone, department, role, status, password_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            u.id,
            u.library_card_id,
            u.full_name,
            u.email,
            u.phone || '',
            u.department || 'General',
            u.role,
            u.status || 'active',
            u.password_hash,
            toMysqlDatetime(u.created_at),
          ]
        );
      }

      for (const b of books) {
        await conn.query(
          `INSERT INTO books (id, isbn, title, author, category, published_year, publisher, shelf_location, description, cover_tone, total_copies, available_copies, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            b.id,
            b.isbn,
            b.title,
            b.author,
            b.category,
            b.published_year ?? null,
            b.publisher || '',
            b.shelf_location || '',
            b.description || '',
            b.cover_tone || '#1B2E4B',
            b.total_copies,
            b.available_copies,
            toMysqlDatetime(b.created_at),
          ]
        );
      }

      for (const l of loans) {
        await conn.query(
          `INSERT INTO loans (id, book_id, user_id, issued_at, due_at, returned_at, renewed_count, fine_amount, fine_paid, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            l.id,
            l.book_id,
            l.user_id,
            toMysqlDatetime(l.issued_at),
            toMysqlDatetime(l.due_at),
            toMysqlDatetime(l.returned_at),
            l.renewed_count || 0,
            Number(l.fine_amount || 0),
            l.fine_paid ? 1 : 0,
            l.status,
          ]
        );
      }

      for (const r of reservations) {
        await conn.query(
          `INSERT INTO reservations (id, book_id, user_id, created_at, status)
           VALUES (?, ?, ?, ?, ?)`,
          [r.id, r.book_id, r.user_id, toMysqlDatetime(r.created_at), r.status]
        );
      }

      for (const s of sessions) {
        await conn.query(
          `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          [s.id, s.user_id, s.token_hash, toMysqlDatetime(s.expires_at), toMysqlDatetime(s.created_at)]
        );
      }

      for (const a of logs) {
        await conn.query(
          `INSERT INTO activity_logs (id, actor_id, actor_name, actor_role, action, details, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [a.id, a.actor_id, a.actor_name, a.actor_role, a.action, a.details, toMysqlDatetime(a.created_at)]
        );
      }

      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      await conn.commit();

      console.log(
        `Migrated to MySQL: ${users.length} users, ${books.length} books, ${loans.length} loans, ${reservations.length} reservations, ${sessions.length} sessions, ${logs.length} activity_logs.`
      );
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } finally {
    sqlite.close();
    await pool.end();
  }
}

migrate().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
