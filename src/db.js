const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { hashPassword } = require('./auth');

/**
 * Load key=value pairs from .env if present without overriding existing environment variables.
 */
function loadDotEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * Resolve MySQL connection settings from options or environment variables.
 * Supports MYSQL_URL / DATABASE_URL, Railway MYSQL* vars, or DB_* vars.
 * @param {{ dbConfig?: Record<string, any>, dbName?: string }} [options]
 */
function resolveMysqlConfig(options = {}) {
  loadDotEnv();

  if (options.dbConfig) {
    return { ...options.dbConfig };
  }

  const connectionUrl = process.env.MYSQL_URL || process.env.DATABASE_URL;
  if (connectionUrl) {
    const parsed = new URL(connectionUrl);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: Number(parsed.port) || 3306,
      user: decodeURIComponent(parsed.username || 'root'),
      password: decodeURIComponent(parsed.password || ''),
      database: options.dbName || parsed.pathname.replace(/^\//, '') || 'bookworms',
    };
  }

  return {
    host: process.env.MYSQLHOST || process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.MYSQLPORT || process.env.DB_PORT) || 3306,
    user: process.env.MYSQLUSER || process.env.DB_USER || 'root',
    password:
      process.env.MYSQLPASSWORD !== undefined
        ? process.env.MYSQLPASSWORD
        : process.env.DB_PASSWORD !== undefined
        ? process.env.DB_PASSWORD
        : '',
    database: options.dbName || process.env.MYSQLDATABASE || process.env.DB_NAME || 'bookworms',
  };
}

/**
 * Initialize MySQL database, create schema if missing, and seed initial catalog & accounts if empty.
 * @param {{ dbConfig?: Record<string, any>, dbName?: string }} [options]
 * @returns {Promise<import('mysql2/promise').Pool>}
 */
async function initDatabase(options = {}) {
  const cfg = resolveMysqlConfig(options);
  const databaseName = cfg.database || 'bookworms';

  // Ensure the target database exists before opening the pool
  const useSsl = process.env.DB_SSL === 'true';
  const tlsOptions = useSsl ? { ssl: { rejectUnauthorized: false } } : { allowPublicKeyRetrieval: true };

  const adminConn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    multipleStatements: true,
    ...tlsOptions,
  });
  try {
    await adminConn.query(
      `CREATE DATABASE IF NOT EXISTS \`${databaseName.replace(/`/g, '')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
  } finally {
    await adminConn.end();
  }

  const pool = mysql.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: databaseName,
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true,
    decimalNumbers: true,
    timezone: 'Z',
    ...tlsOptions,
  });

  // Ensure session-level CURRENT_TIMESTAMP / NOW() are always UTC
  pool.on('connection', (connection) => {
    connection.query("SET time_zone = '+00:00'");
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      library_card_id VARCHAR(32) NOT NULL UNIQUE,
      full_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      phone VARCHAR(64) NOT NULL DEFAULT '',
      department VARCHAR(120) NOT NULL DEFAULT 'General',
      role VARCHAR(20) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'active',
      password_hash VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT chk_users_role CHECK (role IN ('admin', 'member')),
      CONSTRAINT chk_users_status CHECK (status IN ('active', 'suspended'))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      token_hash VARCHAR(128) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS books (
      id INT AUTO_INCREMENT PRIMARY KEY,
      isbn VARCHAR(32) NOT NULL UNIQUE,
      title VARCHAR(255) NOT NULL,
      author VARCHAR(255) NOT NULL,
      category VARCHAR(120) NOT NULL,
      published_year INT NULL,
      publisher VARCHAR(255) NOT NULL DEFAULT '',
      shelf_location VARCHAR(64) NOT NULL DEFAULT '',
      description TEXT NOT NULL,
      cover_tone VARCHAR(32) NOT NULL DEFAULT '#1B2E4B',
      total_copies INT NOT NULL DEFAULT 1,
      available_copies INT NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT chk_books_total CHECK (total_copies >= 0),
      CONSTRAINT chk_books_avail CHECK (available_copies >= 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS loans (
      id INT AUTO_INCREMENT PRIMARY KEY,
      book_id INT NOT NULL,
      user_id INT NOT NULL,
      issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      due_at DATETIME NOT NULL,
      returned_at DATETIME NULL,
      renewed_count INT NOT NULL DEFAULT 0,
      fine_amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
      fine_paid_amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
      fine_paid TINYINT(1) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'borrowed',
      CONSTRAINT chk_loans_status CHECK (status IN ('borrowed', 'returned')),
      CONSTRAINT fk_loans_book FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE RESTRICT,
      CONSTRAINT fk_loans_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS reservations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      book_id INT NOT NULL,
      user_id INT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      status VARCHAR(20) NOT NULL DEFAULT 'waiting',
      CONSTRAINT chk_reservations_status CHECK (status IN ('waiting', 'fulfilled', 'cancelled')),
      CONSTRAINT fk_reservations_book FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      CONSTRAINT fk_reservations_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      actor_id INT NULL,
      actor_name VARCHAR(255) NOT NULL,
      actor_role VARCHAR(32) NOT NULL,
      action VARCHAR(64) NOT NULL,
      details TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_activity_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      loan_ids TEXT NOT NULL,
      amount_inr DECIMAL(10, 2) NOT NULL,
      amount_paise INT NOT NULL,
      currency VARCHAR(10) NOT NULL DEFAULT 'INR',
      gateway VARCHAR(32) NOT NULL DEFAULT 'razorpay',
      razorpay_order_id VARCHAR(128) NOT NULL UNIQUE,
      razorpay_payment_id VARCHAR(128) NULL,
      razorpay_signature VARCHAR(255) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'created',
      notes VARCHAR(255) NOT NULL DEFAULT '',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      paid_at DATETIME NULL,
      CONSTRAINT chk_payments_status CHECK (status IN ('created', 'paid', 'failed')),
      CONSTRAINT fk_payments_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Safe migration for existing databases created before fine_paid_amount was added
  const [finePaidCol] = await pool.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'loans' AND COLUMN_NAME = 'fine_paid_amount'`,
    [databaseName]
  );
  if (finePaidCol.length === 0) {
    await pool.query(
      'ALTER TABLE loans ADD COLUMN fine_paid_amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00 AFTER fine_amount'
    );
    await pool.query(
      'UPDATE loans SET fine_paid_amount = fine_amount WHERE fine_paid = 1 AND fine_amount > 0'
    );
  }

  await seedInitialData(pool);
  return pool;
}

/**
 * Populate default admin, sample members, curated books, and sample circulation records if empty.
 * @param {import('mysql2/promise').Pool} db
 */
async function seedInitialData(db) {
  const isProduction = process.env.NODE_ENV === 'production';

  const [[userCountRow]] = await db.query('SELECT COUNT(*) AS count FROM users');
  if (Number(userCountRow.count) === 0) {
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

    const insertUserSql = `
      INSERT INTO users (library_card_id, full_name, email, phone, department, role, status, password_hash)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
    `;

    await db.execute(insertUserSql, [
      'ADM-2026-0001',
      adminName,
      adminEmail,
      '+1 (555) 234-8800',
      'Chief Librarian',
      'admin',
      hashPassword(adminPassword),
    ]);

    if (!isProduction) {
      await db.execute(insertUserSql, [
        'LIB-2026-1001',
        'Julian Mercer',
        'member@bookworms.edu',
        '+1 (555) 891-4420',
        'Computer Science',
        'member',
        hashPassword('Member@123'),
      ]);

      await db.execute(insertUserSql, [
        'LIB-2026-1002',
        'Clara Lin',
        'clara.lin@bookworms.edu',
        '+1 (555) 602-1190',
        'Literature & Arts',
        'member',
        hashPassword('Member@123'),
      ]);
    }
  }

  const [[bookCountRow]] = await db.query('SELECT COUNT(*) AS count FROM books');
  if (Number(bookCountRow.count) === 0) {
    const insertBookSql = `
      INSERT INTO books (isbn, title, author, category, published_year, publisher, shelf_location, description, cover_tone, total_copies, available_copies)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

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
      await db.execute(insertBookSql, book);
    }

    if (!isProduction) {
      // Seed sample active & overdue loans so both dashboards look lively in dev/test
      const [[julian]] = await db.query("SELECT id FROM users WHERE email = 'member@bookworms.edu'");
      const [[clara]] = await db.query("SELECT id FROM users WHERE email = 'clara.lin@bookworms.edu'");
      const [[cleanCode]] = await db.query("SELECT id FROM books WHERE isbn = '978-0132350884'");
      const [[thinkingFast]] = await db.query("SELECT id FROM books WHERE isbn = '978-0374533557'");
      const [[theRoad]] = await db.query("SELECT id FROM books WHERE isbn = '978-0307277671'");
      const [[deepWork]] = await db.query("SELECT id FROM books WHERE isbn = '978-0143111580'");

      const insertLoanSql = `
        INSERT INTO loans (book_id, user_id, issued_at, due_at, status)
        VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY), DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY), 'borrowed')
      `;

      if (julian && cleanCode) {
        await db.execute(insertLoanSql, [cleanCode.id, julian.id, -4, 10]);
      }
      if (julian && thinkingFast) {
        await db.execute(insertLoanSql, [thinkingFast.id, julian.id, -18, -4]);
      }
      if (clara && theRoad) {
        await db.execute(insertLoanSql, [theRoad.id, clara.id, -2, 12]);
      }
      if (clara && deepWork) {
        await db.execute(insertLoanSql, [deepWork.id, clara.id, -5, 9]);
        await db.execute(insertLoanSql, [deepWork.id, julian.id, -3, 11]);
      }
    }
  }
}

module.exports = { initDatabase, resolveMysqlConfig, loadDotEnv };
