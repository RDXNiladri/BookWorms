const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword } = require('./auth');

/**
 * Initialize SQLite database, create tables, and seed initial catalog & accounts if empty.
 * @param {string} [dbPath]
 * @returns {DatabaseSync}
 */
function initDatabase(dbPath) {
  const targetPath = dbPath || process.env.DB_PATH || path.join(__dirname, '..', 'data', 'library.db');
  const dir = path.dirname(targetPath);
  if (targetPath !== ':memory:' && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      library_card_id TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      phone TEXT DEFAULT '',
      department TEXT DEFAULT 'General',
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      isbn TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      category TEXT NOT NULL,
      published_year INTEGER,
      publisher TEXT DEFAULT '',
      shelf_location TEXT DEFAULT '',
      description TEXT DEFAULT '',
      cover_tone TEXT DEFAULT '#1B2E4B',
      total_copies INTEGER NOT NULL DEFAULT 1 CHECK (total_copies >= 0),
      available_copies INTEGER NOT NULL DEFAULT 1 CHECK (available_copies >= 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS loans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE RESTRICT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      issued_at TEXT NOT NULL DEFAULT (datetime('now')),
      due_at TEXT NOT NULL,
      returned_at TEXT,
      renewed_count INTEGER NOT NULL DEFAULT 0,
      fine_amount REAL NOT NULL DEFAULT 0,
      fine_paid INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'borrowed' CHECK (status IN ('borrowed', 'returned'))
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'fulfilled', 'cancelled'))
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  seedInitialData(db);
  // Migrate legacy demo emails if an earlier local database exists
  db.exec(`
    UPDATE users
    SET email = replace(email, '@athenaeum.edu', '@bookworms.edu')
    WHERE email LIKE '%@athenaeum.edu';
  `);
  return db;
}

/**
 * Populate default admin, sample member, curated books, and sample circulation records if empty.
 * @param {DatabaseSync} db
 */
function seedInitialData(db) {
  const isProduction = process.env.NODE_ENV === 'production';
  const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (userCount === 0) {
    const insertUser = db.prepare(`
      INSERT INTO users (library_card_id, full_name, email, phone, department, role, status, password_hash)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
    `);

    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@bookworms.edu').trim().toLowerCase();
    const adminName = (process.env.ADMIN_NAME || 'Eleanor Vance').trim();
    let adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword) {
      if (isProduction) {
        adminPassword = crypto.randomBytes(12).toString('base64url');
        console.log(
          `[BookWorms Setup] Generated initial admin credentials -> Email: ${adminEmail} | Password: ${adminPassword}`
        );
      } else {
        adminPassword = 'Admin@123';
      }
    }

    insertUser.run(
      'ADM-2026-0001',
      adminName,
      adminEmail,
      '+1 (555) 234-8800',
      'Chief Librarian',
      'admin',
      hashPassword(adminPassword)
    );

    if (!isProduction) {
      insertUser.run(
        'LIB-2026-1001',
        'Julian Mercer',
        'member@bookworms.edu',
        '+1 (555) 891-4420',
        'Computer Science',
        'member',
        hashPassword('Member@123')
      );

      insertUser.run(
        'LIB-2026-1002',
        'Clara Lin',
        'clara.lin@bookworms.edu',
        '+1 (555) 602-1190',
        'Literature & Arts',
        'member',
        hashPassword('Member@123')
      );
    }
  }

  const bookCount = db.prepare('SELECT COUNT(*) AS count FROM books').get().count;
  if (bookCount === 0) {
    const insertBook = db.prepare(`
      INSERT INTO books (isbn, title, author, category, published_year, publisher, shelf_location, description, cover_tone, total_copies, available_copies)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const catalog = [
      [
        '978-0132350884',
        'Clean Code: A Handbook of Agile Software Craftsmanship',
        'Robert C. Martin',
        'Computer Science',
        2008,
        'Prentice Hall',
        'CS-A12',
        'Principles, patterns, and practices of writing clean, maintainable, and resilient software systems.',
        '#1B2E4B',
        5,
        4,
      ],
      [
        '978-0262033848',
        'Introduction to Algorithms',
        'Thomas H. Cormen',
        'Computer Science',
        2022,
        'MIT Press',
        'CS-A04',
        'Comprehensive treatment of modern algorithms covering data structures, graph algorithms, and computational complexity.',
        '#243B55',
        4,
        4,
      ],
      [
        '978-0143127550',
        'Everything That Remains',
        'Joshua Fields Millburn',
        'Philosophy',
        2014,
        'Asymmetrical Press',
        'PH-C08',
        'A thoughtful memoir examining intentional living, clarity of purpose, and meaningful work.',
        '#3D5A45',
        3,
        3,
      ],
      [
        '978-0374533557',
        'Thinking, Fast and Slow',
        'Daniel Kahneman',
        'Psychology',
        2011,
        'Farrar, Straus and Giroux',
        'PS-B14',
        'Nobel laureate Daniel Kahneman explores the two systems that drive human judgment, bias, and decision-making.',
        '#7C3F23',
        4,
        3,
      ],
      [
        '978-0062316097',
        'Sapiens: A Brief History of Humankind',
        'Yuval Noah Harari',
        'History',
        2015,
        'Harper',
        'HI-D02',
        'Sweeping narrative tracing human evolution from foraging societies to the cognitive, agricultural, and scientific revolutions.',
        '#5C4033',
        6,
        6,
      ],
      [
        '978-0141439518',
        'Pride and Prejudice',
        'Jane Austen',
        'Classic Literature',
        1813,
        'Penguin Classics',
        'LT-E19',
        'Austen’s timeless comedy of manners examining class, character, and perception in Regency England.',
        '#6A2E35',
        4,
        4,
      ],
      [
        '978-0593230572',
        'The Art of Doing Science and Engineering',
        'Richard W. Hamming',
        'Engineering',
        2020,
        'Stripe Press',
        'EN-A09',
        'Reflections on creativity, scientific rigor, and cultivating a career of enduring technical impact.',
        '#1F4E5F',
        3,
        3,
      ],
      [
        '978-0307277671',
        'The Road',
        'Cormac McCarthy',
        'Fiction',
        2006,
        'Vintage International',
        'FC-F03',
        'Pulitzer Prize-winning novel following a father and son traveling across a stark post-apocalyptic landscape.',
        '#3B3B48',
        3,
        2,
      ],
      [
        '978-0385537858',
        'The Design of Everyday Things',
        'Don Norman',
        'Design',
        2013,
        'Basic Books',
        'DS-B05',
        'Foundational exploration of human-centered design, affordances, signifiers, and intuitive interfaces.',
        '#2C4A3E',
        5,
        5,
      ],
      [
        '978-0140449136',
        'Meditations',
        'Marcus Aurelius',
        'Philosophy',
        2006,
        'Penguin Classics',
        'PH-A01',
        'Private philosophical reflections of Roman Emperor Marcus Aurelius on Stoic resilience, duty, and virtue.',
        '#4A3C31',
        4,
        4,
      ],
      [
        '978-0553380163',
        'A Brief History of Time',
        'Stephen Hawking',
        'Science',
        1998,
        'Bantam',
        'SC-C11',
        'Landmark introduction to cosmology, black holes, spacetime, and the origins of the universe.',
        '#162B49',
        4,
        4,
      ],
      [
        '978-0143111580',
        'Deep Work: Rules for Focused Success',
        'Cal Newport',
        'Productivity',
        2016,
        'Grand Central Publishing',
        'PR-D07',
        'Strategies for cultivating deep concentration in an increasingly fragmented digital economy.',
        '#2E4057',
        2,
        0,
      ],
    ];

    for (const book of catalog) {
      if (isProduction) {
        book[10] = book[9];
      }
      insertBook.run(...book);
    }

    const insertLog = db.prepare(`
      INSERT INTO activity_logs (actor_id, actor_name, actor_role, action, details)
      VALUES (?, ?, ?, ?, ?)
    `);
    insertLog.run(null, 'System', 'admin', 'SYSTEM_INIT', 'Initialized BookWorms Library catalog with 12 titles.');

    if (!isProduction) {
      // Seed sample active & overdue loans so both dashboards look lively in dev/test
      const julian = db.prepare("SELECT id FROM users WHERE email = 'member@bookworms.edu'").get();
      const clara = db.prepare("SELECT id FROM users WHERE email = 'clara.lin@bookworms.edu'").get();
      const cleanCode = db.prepare("SELECT id FROM books WHERE isbn = '978-0132350884'").get();
      const thinkingFast = db.prepare("SELECT id FROM books WHERE isbn = '978-0374533557'").get();
      const theRoad = db.prepare("SELECT id FROM books WHERE isbn = '978-0307277671'").get();
      const deepWork = db.prepare("SELECT id FROM books WHERE isbn = '978-0143111580'").get();

      const insertLoan = db.prepare(`
        INSERT INTO loans (book_id, user_id, issued_at, due_at, status)
        VALUES (?, ?, datetime('now', ?), datetime('now', ?), 'borrowed')
      `);

      if (julian && cleanCode) {
        insertLoan.run(cleanCode.id, julian.id, '-4 days', '+10 days');
        insertLog.run(julian.id, 'Julian Mercer', 'member', 'BOOK_BORROWED', 'Borrowed "Clean Code: A Handbook of Agile Software Craftsmanship".');
      }
      if (julian && thinkingFast) {
        insertLoan.run(thinkingFast.id, julian.id, '-18 days', '-4 days'); // Sample overdue book
      }
      if (clara && theRoad) {
        insertLoan.run(theRoad.id, clara.id, '-2 days', '+12 days');
        insertLog.run(clara.id, 'Clara Lin', 'member', 'BOOK_BORROWED', 'Borrowed "The Road".');
      }
      if (clara && deepWork) {
        insertLoan.run(deepWork.id, clara.id, '-5 days', '+9 days');
        insertLoan.run(deepWork.id, julian.id, '-3 days', '+11 days');
      }
    }
  }
}

module.exports = { initDatabase };
