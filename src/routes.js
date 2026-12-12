const crypto = require('node:crypto');
const {
  SESSION_TTL_MS,
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashSessionToken,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
} = require('./auth');

const WEEKLY_FINE_RATE = 50;
const MAX_ACTIVE_LOANS = 5;
const MAX_RENEWALS = 2;

/**
 * Send a JSON response with optional extra headers.
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {Record<string, string | string[]>} [extraHeaders]
 */
function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Read and parse JSON request body safely (up to 1 MB).
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 1024 * 1024) {
        reject(Object.assign(new Error('Request payload too large.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Strip sensitive fields from a user record.
 * @param {Record<string, any>} user
 */
function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    library_card_id: user.library_card_id,
    full_name: user.full_name,
    email: user.email,
    phone: user.phone,
    department: user.department,
    role: user.role,
    status: user.status,
    created_at: user.created_at,
  };
}

/**
 * Parse a UTC DATETIME string or Date object into epoch milliseconds.
 * @param {string | Date} value
 * @returns {number}
 */
function parseUtcMs(value) {
  if (value instanceof Date) return value.getTime();
  const str = String(value);
  return Date.parse(str.replace(' ', 'T') + (str.includes('Z') ? '' : 'Z'));
}

/**
 * Format a Date as a MySQL UTC DATETIME string.
 * @param {Date} date
 * @returns {string}
 */
function toMysqlDatetime(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Compute overdue days and fine for a loan row.
 * @param {string | Date} dueAtIso
 * @param {string | Date | null} returnedAtIso
 */
function computeOverdueInfo(dueAtIso, returnedAtIso = null) {
  const dueMs = parseUtcMs(dueAtIso);
  const refMs = returnedAtIso ? parseUtcMs(returnedAtIso) : Date.now();
  const diffDays = Math.floor((refMs - dueMs) / (1000 * 60 * 60 * 24));
  const overdueDays = diffDays > 0 ? diffDays : 0;
  const overdueWeeks = overdueDays > 0 ? Math.ceil(overdueDays / 7) : 0;
  const computedFine = Number((overdueWeeks * WEEKLY_FINE_RATE).toFixed(2));
  return {
    isOverdue: overdueDays > 0,
    overdueDays,
    computedFine,
  };
}

/**
 * Compute full fine & remaining unpaid due state for a loan row.
 * @param {Record<string, any>} loan
 * @param {string | Date | null} [referenceIso]
 */
function computeLoanFineState(loan, referenceIso = null) {
  const overdue = computeOverdueInfo(
    loan.due_at,
    loan.status === 'returned' ? loan.returned_at : referenceIso
  );
  const totalFine = loan.status === 'borrowed' ? overdue.computedFine : Number(loan.fine_amount || 0);
  const paidFine =
    loan.status === 'returned' && loan.fine_paid
      ? totalFine
      : Math.min(totalFine, Number(loan.fine_paid_amount || 0));
  const unpaidDue = Math.max(0, Number((totalFine - paidFine).toFixed(2)));
  return {
    isOverdue: loan.status === 'borrowed' ? overdue.isOverdue : totalFine > 0,
    overdueDays: overdue.overdueDays,
    totalFine,
    paidFine,
    unpaidDue,
  };
}

/**
 * Compute all loans with remaining unpaid dues for a member.
 * @param {import('mysql2/promise').Pool | import('mysql2/promise').PoolConnection} db
 * @param {number} userId
 * @param {number[] | null} [requestedLoanIds]
 * @param {boolean} [forUpdate]
 */
async function getMemberUnpaidDues(db, userId, requestedLoanIds = null, forUpdate = false) {
  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const rows = await queryAll(
    db,
    `SELECT l.*, b.title, b.author, b.isbn
     FROM loans l
     JOIN books b ON b.id = l.book_id
     WHERE l.user_id = ?
     ORDER BY l.due_at ASC${lockClause}`,
    [userId]
  );

  const dueLoans = rows
    .map((loan) => {
      const fine = computeLoanFineState(loan);
      return {
        ...loan,
        fine_amount: Number(loan.fine_amount || 0),
        fine_paid_amount: fine.paidFine,
        live_fine: fine.totalFine,
        unpaid_due: fine.unpaidDue,
        overdue_days: fine.overdueDays,
        is_overdue: fine.isOverdue,
      };
    })
    .filter((l) => l.unpaid_due > 0);

  const targetLoans =
    Array.isArray(requestedLoanIds) && requestedLoanIds.length > 0
      ? dueLoans.filter((l) => requestedLoanIds.includes(l.id))
      : dueLoans;

  const totalDue = Number(dueLoans.reduce((sum, l) => sum + l.unpaid_due, 0).toFixed(2));
  const targetAmount = Number(targetLoans.reduce((sum, l) => sum + l.unpaid_due, 0).toFixed(2));
  return { dueLoans, targetLoans, totalDue, targetAmount };
}

/**
 * Read Razorpay API credentials and mode from environment.
 */
function getRazorpayConfig() {
  const keyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
  const configured = Boolean(keyId && keySecret);
  const mode = !configured
    ? 'unconfigured'
    : keyId.startsWith('rzp_live_')
    ? 'live'
    : 'test';
  return { keyId, keySecret, configured, mode };
}

/**
 * Create a Razorpay order via Razorpay Orders REST API.
 */
async function createRazorpayOrder({ keyId, keySecret, amountPaise, receipt, notes }) {
  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const resp = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt,
      notes,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.id) {
    const desc = data?.error?.description || data?.message || 'Razorpay order creation failed.';
    throw Object.assign(new Error(`Razorpay error: ${desc}`), { statusCode: 502 });
  }
  return data;
}

/**
 * Verify Razorpay Checkout payment signature using timing-safe HMAC-SHA256.
 */
function verifyRazorpaySignature({ orderId, paymentId, signature, keySecret }) {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(String(signature).trim(), 'utf8');
  return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Settle unpaid dues on the specified loan IDs inside an active transaction.
 */
async function settleLoansForMember(conn, userId, loanIds, actor, logAction, logPrefix) {
  const { targetLoans, targetAmount } = await getMemberUnpaidDues(conn, userId, loanIds, true);
  for (const loan of targetLoans) {
    if (loan.status === 'returned') {
      await executeSql(
        conn,
        'UPDATE loans SET fine_paid_amount = ?, fine_paid = 1 WHERE id = ?',
        [loan.live_fine, loan.id]
      );
    } else {
      await executeSql(
        conn,
        'UPDATE loans SET fine_paid_amount = ? WHERE id = ?',
        [loan.live_fine, loan.id]
      );
    }
  }
  if (targetLoans.length > 0) {
    await logActivity(
      conn,
      actor,
      logAction,
      `${logPrefix} ₹${targetAmount.toFixed(2)} across ${targetLoans.length} loan(s).`
    );
  }
  return { settledCount: targetLoans.length, settledAmount: targetAmount };
}

/**
 * Query a single row from MySQL.
 * @param {import('mysql2/promise').Pool | import('mysql2/promise').PoolConnection} db
 * @param {string} sql
 * @param {any[]} [params]
 */
async function queryOne(db, sql, params = []) {
  const [rows] = await db.query(sql, params);
  return rows[0] || null;
}

/**
 * Query all matching rows from MySQL.
 * @param {import('mysql2/promise').Pool | import('mysql2/promise').PoolConnection} db
 * @param {string} sql
 * @param {any[]} [params]
 */
async function queryAll(db, sql, params = []) {
  const [rows] = await db.query(sql, params);
  return rows;
}

/**
 * Execute an INSERT/UPDATE/DELETE statement in MySQL.
 * @param {import('mysql2/promise').Pool | import('mysql2/promise').PoolConnection} db
 * @param {string} sql
 * @param {any[]} [params]
 */
async function executeSql(db, sql, params = []) {
  const [result] = await db.query(sql, params);
  return result;
}

/**
 * Generate a unique library card ID like LIB-2026-4821.
 * @param {import('mysql2/promise').Pool} db
 * @returns {Promise<string>}
 */
async function generateLibraryCardId(db) {
  const year = new Date().getFullYear();
  for (let i = 0; i < 20; i++) {
    const num = crypto.randomInt(1000, 9999);
    const candidate = `LIB-${year}-${num}`;
    const existing = await queryOne(db, 'SELECT id FROM users WHERE library_card_id = ?', [candidate]);
    if (!existing) return candidate;
  }
  return `LIB-${year}-${Date.now().toString().slice(-6)}`;
}

/**
 * Create a new database session for a user and return the raw token.
 * @param {import('mysql2/promise').Pool} db
 * @param {number} userId
 * @returns {Promise<string>}
 */
async function createSession(db, userId) {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = toMysqlDatetime(new Date(Date.now() + SESSION_TTL_MS));
  await executeSql(db, 'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)', [
    userId,
    tokenHash,
    expiresAt,
  ]);
  return token;
}

/**
 * Resolve the currently authenticated user from the session cookie.
 * @param {import('mysql2/promise').Pool} db
 * @param {import('node:http').IncomingMessage} req
 */
async function getAuthenticatedUser(db, req) {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies.bookworms_sid;
  if (!rawToken) return null;

  const tokenHash = hashSessionToken(rawToken);
  const row = await queryOne(
    db,
    `SELECT u.*, s.id AS session_id, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    [tokenHash]
  );

  if (!row) return null;

  if (parseUtcMs(row.expires_at) <= Date.now()) {
    await executeSql(db, 'DELETE FROM sessions WHERE id = ?', [row.session_id]);
    return null;
  }

  if (row.status === 'suspended') {
    return null;
  }

  return row;
}

/**
 * Append an entry to the activity_logs table.
 */
async function logActivity(db, actor, action, details) {
  await executeSql(
    db,
    'INSERT INTO activity_logs (actor_id, actor_name, actor_role, action, details) VALUES (?, ?, ?, ?, ?)',
    [actor ? actor.id : null, actor ? actor.full_name : 'System', actor ? actor.role : 'admin', action, details]
  );
}

/**
 * Run an async callback inside a MySQL transaction.
 * @template T
 * @param {import('mysql2/promise').Pool} db
 * @param {(conn: import('mysql2/promise').PoolConnection) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withTransaction(db, fn) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Handle an incoming /api/* request.
 * @param {import('mysql2/promise').Pool} db
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @returns {Promise<boolean>} true if handled
 */
async function handleApiRequest(db, req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (!pathname.startsWith('/api/')) {
    return false;
  }

  try {
    // 1. Health check
    if (method === 'GET' && pathname === '/api/health') {
      await queryOne(db, 'SELECT 1 AS ok');
      sendJson(res, 200, { status: 'ok', database: 'mysql', timestamp: new Date().toISOString() });
      return true;
    }

    // 2. Auth: current session user
    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Not authenticated.' });
        return true;
      }
      sendJson(res, 200, { user: sanitizeUser(user) });
      return true;
    }

    // 3. Auth: Member Login
    if (method === 'POST' && pathname === '/api/auth/user-login') {
      const body = await readJsonBody(req);
      const identifier = String(body.identifier || body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!identifier || !password) {
        sendJson(res, 400, { error: 'Email or Library Card ID and password are required.' });
        return true;
      }

      const user = await queryOne(
        db,
        'SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(library_card_id) = ?',
        [identifier, identifier]
      );

      if (!user || !verifyPassword(password, user.password_hash)) {
        sendJson(res, 401, { error: 'Invalid credentials. Please check your email/card ID and password.' });
        return true;
      }

      if (user.role === 'admin') {
        sendJson(res, 403, {
          error: 'Administrator accounts must sign in through the dedicated Admin Portal.',
        });
        return true;
      }

      if (user.status === 'suspended') {
        sendJson(res, 403, {
          error: 'Your library membership is currently suspended. Please contact a librarian.',
        });
        return true;
      }

      const token = await createSession(db, user.id);
      await logActivity(db, user, 'MEMBER_LOGIN', `${user.full_name} signed into the Member Portal.`);
      sendJson(
        res,
        200,
        { user: sanitizeUser(user) },
        { 'Set-Cookie': buildSessionCookie(token) }
      );
      return true;
    }

    // 4. Auth: Admin Login
    if (method === 'POST' && pathname === '/api/auth/admin-login') {
      const body = await readJsonBody(req);
      const identifier = String(body.identifier || body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!identifier || !password) {
        sendJson(res, 400, { error: 'Administrator email/ID and password are required.' });
        return true;
      }

      const user = await queryOne(
        db,
        'SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(library_card_id) = ?',
        [identifier, identifier]
      );

      if (!user || !verifyPassword(password, user.password_hash)) {
        sendJson(res, 401, { error: 'Invalid administrator credentials.' });
        return true;
      }

      if (user.role !== 'admin') {
        sendJson(res, 403, {
          error: 'Access denied. This portal is restricted to authorized library administrators.',
        });
        return true;
      }

      if (user.status === 'suspended') {
        sendJson(res, 403, { error: 'Administrator account is suspended.' });
        return true;
      }

      const token = await createSession(db, user.id);
      await logActivity(db, user, 'ADMIN_LOGIN', `${user.full_name} signed into the Admin Portal.`);
      sendJson(
        res,
        200,
        { user: sanitizeUser(user) },
        { 'Set-Cookie': buildSessionCookie(token) }
      );
      return true;
    }

    // 5. Auth: New User Sign Up (always creates a member account)
    if (method === 'POST' && pathname === '/api/auth/signup') {
      const body = await readJsonBody(req);
      const fullName = String(body.full_name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const phone = String(body.phone || '').trim();
      const department = String(body.department || 'General').trim() || 'General';
      const password = String(body.password || '');

      if (fullName.length < 2) {
        sendJson(res, 400, { error: 'Full name must be at least 2 characters.' });
        return true;
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        sendJson(res, 400, { error: 'Please provide a valid email address.' });
        return true;
      }

      if (password.length < 6) {
        sendJson(res, 400, { error: 'Password must be at least 6 characters long.' });
        return true;
      }

      const existing = await queryOne(db, 'SELECT id FROM users WHERE LOWER(email) = ?', [email]);
      if (existing) {
        sendJson(res, 409, { error: 'An account with this email address already exists.' });
        return true;
      }

      const cardId = await generateLibraryCardId(db);
      const passwordHash = hashPassword(password);

      const result = await executeSql(
        db,
        `INSERT INTO users (library_card_id, full_name, email, phone, department, role, status, password_hash)
         VALUES (?, ?, ?, ?, ?, 'member', 'active', ?)`,
        [cardId, fullName, email, phone, department, passwordHash]
      );

      const newUser = await queryOne(db, 'SELECT * FROM users WHERE id = ?', [result.insertId]);
      const token = await createSession(db, newUser.id);
      await logActivity(
        db,
        newUser,
        'MEMBER_SIGNUP',
        `New member registered: ${newUser.full_name} (${newUser.library_card_id}).`
      );

      sendJson(
        res,
        201,
        { user: sanitizeUser(newUser) },
        { 'Set-Cookie': buildSessionCookie(token) }
      );
      return true;
    }

    // 6. Auth: Logout
    if (method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req.headers.cookie);
      const rawToken = cookies.bookworms_sid;
      if (rawToken) {
        await executeSql(db, 'DELETE FROM sessions WHERE token_hash = ?', [hashSessionToken(rawToken)]);
      }
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
      return true;
    }

    // 7. Auth: Update profile
    if (method === 'PATCH' && pathname === '/api/auth/profile') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      const body = await readJsonBody(req);
      const fullName = body.full_name !== undefined ? String(body.full_name).trim() : user.full_name;
      const phone = body.phone !== undefined ? String(body.phone).trim() : user.phone;
      const department = body.department !== undefined ? String(body.department).trim() : user.department;

      if (fullName.length < 2) {
        sendJson(res, 400, { error: 'Full name must be at least 2 characters.' });
        return true;
      }

      let nextPasswordHash = user.password_hash;
      if (body.new_password) {
        const currentPassword = String(body.current_password || '');
        const newPassword = String(body.new_password || '');
        if (!verifyPassword(currentPassword, user.password_hash)) {
          sendJson(res, 400, { error: 'Current password is incorrect.' });
          return true;
        }
        if (newPassword.length < 6) {
          sendJson(res, 400, { error: 'New password must be at least 6 characters.' });
          return true;
        }
        nextPasswordHash = hashPassword(newPassword);
      }

      await executeSql(
        db,
        'UPDATE users SET full_name = ?, phone = ?, department = ?, password_hash = ? WHERE id = ?',
        [fullName, phone, department || 'General', nextPasswordHash, user.id]
      );

      const updated = await queryOne(db, 'SELECT * FROM users WHERE id = ?', [user.id]);
      sendJson(res, 200, { user: sanitizeUser(updated) });
      return true;
    }

    // 8. Books: List & Filter
    if (method === 'GET' && pathname === '/api/books') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const category = (url.searchParams.get('category') || '').trim();
      const availability = (url.searchParams.get('availability') || '').trim();

      const conditions = [];
      const params = [];

      if (q) {
        conditions.push(
          '(LOWER(title) LIKE ? OR LOWER(author) LIKE ? OR LOWER(isbn) LIKE ? OR LOWER(category) LIKE ?)'
        );
        const pattern = `%${q}%`;
        params.push(pattern, pattern, pattern, pattern);
      }
      if (category && category !== 'all') {
        conditions.push('category = ?');
        params.push(category);
      }
      if (availability === 'available') {
        conditions.push('available_copies > 0');
      } else if (availability === 'checked_out') {
        conditions.push('available_copies = 0');
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const books = await queryAll(db, `SELECT * FROM books ${whereClause} ORDER BY title ASC`, params);

      const categories = (
        await queryAll(db, 'SELECT DISTINCT category FROM books ORDER BY category ASC')
      ).map((r) => r.category);

      sendJson(res, 200, { books, categories });
      return true;
    }

    // 9. Books: Single book details
    const bookIdMatch = pathname.match(/^\/api\/books\/(\d+)$/);
    if (method === 'GET' && bookIdMatch) {
      const bookId = Number(bookIdMatch[1]);
      const book = await queryOne(db, 'SELECT * FROM books WHERE id = ?', [bookId]);
      if (!book) {
        sendJson(res, 404, { error: 'Book not found.' });
        return true;
      }

      const waitlistRow = await queryOne(
        db,
        "SELECT COUNT(*) AS count FROM reservations WHERE book_id = ? AND status = 'waiting'",
        [bookId]
      );
      const waitlistCount = Number(waitlistRow ? waitlistRow.count : 0);

      const user = await getAuthenticatedUser(db, req);
      let userHasBorrowed = false;
      let userHasReserved = false;
      if (user) {
        userHasBorrowed = Boolean(
          await queryOne(
            db,
            "SELECT id FROM loans WHERE book_id = ? AND user_id = ? AND status = 'borrowed'",
            [bookId, user.id]
          )
        );
        userHasReserved = Boolean(
          await queryOne(
            db,
            "SELECT id FROM reservations WHERE book_id = ? AND user_id = ? AND status = 'waiting'",
            [bookId, user.id]
          )
        );
      }

      sendJson(res, 200, { book, waitlistCount, userHasBorrowed, userHasReserved });
      return true;
    }

    // 10. Books: Admin Create
    if (method === 'POST' && pathname === '/api/books') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'admin') {
        sendJson(res, 403, { error: 'Administrator privileges required.' });
        return true;
      }

      const body = await readJsonBody(req);
      const isbn = String(body.isbn || '').trim();
      const title = String(body.title || '').trim();
      const author = String(body.author || '').trim();
      const category = String(body.category || '').trim() || 'General';
      const publishedYear = body.published_year ? Number(body.published_year) : null;
      const publisher = String(body.publisher || '').trim();
      const shelfLocation = String(body.shelf_location || '').trim();
      const description = String(body.description || '').trim();
      const coverTone = String(body.cover_tone || '#1B2E4B').trim();
      const totalCopies = Number(body.total_copies);

      if (!isbn || !title || !author) {
        sendJson(res, 400, { error: 'ISBN, title, and author are required.' });
        return true;
      }
      if (!Number.isInteger(totalCopies) || totalCopies < 1) {
        sendJson(res, 400, { error: 'Total copies must be an integer of at least 1.' });
        return true;
      }

      const duplicate = await queryOne(db, 'SELECT id FROM books WHERE isbn = ?', [isbn]);
      if (duplicate) {
        sendJson(res, 409, { error: 'A book with this ISBN already exists in the catalog.' });
        return true;
      }

      const result = await executeSql(
        db,
        `INSERT INTO books (isbn, title, author, category, published_year, publisher, shelf_location, description, cover_tone, total_copies, available_copies)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          isbn,
          title,
          author,
          category,
          Number.isFinite(publishedYear) ? publishedYear : null,
          publisher,
          shelfLocation,
          description,
          coverTone,
          totalCopies,
          totalCopies,
        ]
      );

      const created = await queryOne(db, 'SELECT * FROM books WHERE id = ?', [result.insertId]);
      await logActivity(db, user, 'BOOK_ADDED', `Added "${created.title}" (${created.total_copies} copies).`);
      sendJson(res, 201, { book: created });
      return true;
    }

    // 11. Books: Admin Update
    if (method === 'PUT' && bookIdMatch) {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'admin') {
        sendJson(res, 403, { error: 'Administrator privileges required.' });
        return true;
      }

      const bookId = Number(bookIdMatch[1]);
      const existing = await queryOne(db, 'SELECT * FROM books WHERE id = ?', [bookId]);
      if (!existing) {
        sendJson(res, 404, { error: 'Book not found.' });
        return true;
      }

      const body = await readJsonBody(req);
      const isbn = String(body.isbn !== undefined ? body.isbn : existing.isbn).trim();
      const title = String(body.title !== undefined ? body.title : existing.title).trim();
      const author = String(body.author !== undefined ? body.author : existing.author).trim();
      const category = String(body.category !== undefined ? body.category : existing.category).trim();
      const publishedYear =
        body.published_year !== undefined
          ? body.published_year
            ? Number(body.published_year)
            : null
          : existing.published_year;
      const publisher = String(body.publisher !== undefined ? body.publisher : existing.publisher).trim();
      const shelfLocation = String(
        body.shelf_location !== undefined ? body.shelf_location : existing.shelf_location
      ).trim();
      const description = String(
        body.description !== undefined ? body.description : existing.description
      ).trim();
      const coverTone = String(body.cover_tone !== undefined ? body.cover_tone : existing.cover_tone).trim();
      const nextTotalCopies =
        body.total_copies !== undefined ? Number(body.total_copies) : existing.total_copies;

      if (!isbn || !title || !author) {
        sendJson(res, 400, { error: 'ISBN, title, and author cannot be empty.' });
        return true;
      }

      const checkedOutCount = existing.total_copies - existing.available_copies;
      if (!Number.isInteger(nextTotalCopies) || nextTotalCopies < checkedOutCount) {
        sendJson(res, 400, {
          error: `Total copies cannot be less than the ${checkedOutCount} copies currently checked out.`,
        });
        return true;
      }

      const duplicateIsbn = await queryOne(db, 'SELECT id FROM books WHERE isbn = ? AND id != ?', [isbn, bookId]);
      if (duplicateIsbn) {
        sendJson(res, 409, { error: 'Another book already uses that ISBN.' });
        return true;
      }

      const nextAvailableCopies = nextTotalCopies - checkedOutCount;

      await executeSql(
        db,
        `UPDATE books
         SET isbn = ?, title = ?, author = ?, category = ?, published_year = ?, publisher = ?,
             shelf_location = ?, description = ?, cover_tone = ?, total_copies = ?, available_copies = ?
         WHERE id = ?`,
        [
          isbn,
          title,
          author,
          category,
          Number.isFinite(publishedYear) ? publishedYear : null,
          publisher,
          shelfLocation,
          description,
          coverTone,
          nextTotalCopies,
          nextAvailableCopies,
          bookId,
        ]
      );

      const updated = await queryOne(db, 'SELECT * FROM books WHERE id = ?', [bookId]);
      await logActivity(db, user, 'BOOK_UPDATED', `Updated catalog record for "${updated.title}".`);
      sendJson(res, 200, { book: updated });
      return true;
    }

    // 12. Books: Admin Delete
    if (method === 'DELETE' && bookIdMatch) {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'admin') {
        sendJson(res, 403, { error: 'Administrator privileges required.' });
        return true;
      }

      const bookId = Number(bookIdMatch[1]);
      const existing = await queryOne(db, 'SELECT * FROM books WHERE id = ?', [bookId]);
      if (!existing) {
        sendJson(res, 404, { error: 'Book not found.' });
        return true;
      }

      const activeLoan = await queryOne(
        db,
        "SELECT id FROM loans WHERE book_id = ? AND status = 'borrowed'",
        [bookId]
      );
      if (activeLoan) {
        sendJson(res, 409, {
          error: 'Cannot delete a title that currently has active checked-out copies.',
        });
        return true;
      }

      await withTransaction(db, async (conn) => {
        await executeSql(conn, 'DELETE FROM loans WHERE book_id = ?', [bookId]);
        await executeSql(conn, 'DELETE FROM books WHERE id = ?', [bookId]);
        await logActivity(conn, user, 'BOOK_DELETED', `Removed "${existing.title}" from catalog.`);
      });

      sendJson(res, 200, { ok: true });
      return true;
    }

    // 13. Member Loans: My active & past loans + reservations
    if (method === 'GET' && pathname === '/api/loans/my') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const rows = await queryAll(
        db,
        `SELECT l.*, b.title, b.author, b.isbn, b.category, b.shelf_location, b.cover_tone
         FROM loans l
         JOIN books b ON b.id = l.book_id
         WHERE l.user_id = ?
         ORDER BY CASE WHEN l.status = 'borrowed' THEN 0 ELSE 1 END, l.issued_at DESC`,
        [user.id]
      );

      const loans = rows.map((loan) => {
        const fine = computeLoanFineState(loan);
        return {
          ...loan,
          fine_amount: Number(loan.fine_amount || 0),
          fine_paid_amount: fine.paidFine,
          is_overdue: fine.isOverdue,
          overdue_days: fine.overdueDays,
          live_fine: fine.totalFine,
          unpaid_due: fine.unpaidDue,
        };
      });

      const unpaidDues = Number(
        loans.reduce((sum, l) => sum + Number(l.unpaid_due || 0), 0).toFixed(2)
      );

      const reservations = await queryAll(
        db,
        `SELECT r.*, b.title, b.author, b.isbn, b.available_copies, b.cover_tone
         FROM reservations r
         JOIN books b ON b.id = r.book_id
         WHERE r.user_id = ? AND r.status = 'waiting'
         ORDER BY r.created_at DESC`,
        [user.id]
      );

      sendJson(res, 200, {
        loans,
        reservations,
        unpaid_dues: unpaidDues,
        borrowing_blocked: unpaidDues > 0,
      });
      return true;
    }

    // 14. Member Borrow Book
    if (method === 'POST' && pathname === '/api/loans/borrow') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Please sign in to borrow books.' });
        return true;
      }
      if (user.role !== 'member') {
        sendJson(res, 403, { error: 'Use Circulation Desk to issue books from an Admin account.' });
        return true;
      }

      const body = await readJsonBody(req);
      const bookId = Number(body.bookId);
      if (!Number.isInteger(bookId) || bookId <= 0) {
        sendJson(res, 400, { error: 'Valid bookId is required.' });
        return true;
      }

      const outcome = await withTransaction(db, async (conn) => {
        const dues = await getMemberUnpaidDues(conn, user.id);
        if (dues.totalDue > 0) {
          return {
            status: 403,
            payload: {
              error: `You have ₹${dues.totalDue.toFixed(2)} in unpaid dues. Please pay your dues on the Due Payments page before borrowing more books.`,
              code: 'UNPAID_DUES',
              unpaid_dues: dues.totalDue,
            },
          };
        }

        const book = await queryOne(conn, 'SELECT * FROM books WHERE id = ? FOR UPDATE', [bookId]);
        if (!book) {
          return { status: 404, payload: { error: 'Book not found.' } };
        }
        if (book.available_copies <= 0) {
          return {
            status: 409,
            payload: { error: 'No copies are currently available. You can place a reservation instead.' },
          };
        }

        const activeRow = await queryOne(
          conn,
          "SELECT COUNT(*) AS count FROM loans WHERE user_id = ? AND status = 'borrowed'",
          [user.id]
        );
        if (Number(activeRow.count) >= MAX_ACTIVE_LOANS) {
          return {
            status: 409,
            payload: { error: `You have reached the maximum limit of ${MAX_ACTIVE_LOANS} active loans.` },
          };
        }

        const duplicateLoan = await queryOne(
          conn,
          "SELECT id FROM loans WHERE user_id = ? AND book_id = ? AND status = 'borrowed'",
          [user.id, bookId]
        );
        if (duplicateLoan) {
          return { status: 409, payload: { error: 'You already have an active loan for this book.' } };
        }

        const insertRes = await executeSql(
          conn,
          `INSERT INTO loans (book_id, user_id, issued_at, due_at, status)
           VALUES (?, ?, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 14 DAY), 'borrowed')`,
          [bookId, user.id]
        );

        await executeSql(conn, 'UPDATE books SET available_copies = available_copies - 1 WHERE id = ?', [bookId]);
        await executeSql(
          conn,
          "UPDATE reservations SET status = 'fulfilled' WHERE book_id = ? AND user_id = ? AND status = 'waiting'",
          [bookId, user.id]
        );

        await logActivity(conn, user, 'BOOK_BORROWED', `${user.full_name} borrowed "${book.title}".`);
        const loan = await queryOne(conn, 'SELECT * FROM loans WHERE id = ?', [insertRes.insertId]);
        return { status: 201, payload: { loan } };
      });

      sendJson(res, outcome.status, outcome.payload);
      return true;
    }

    // 15. Return Book (member own loan OR admin any loan)
    const returnMatch = pathname.match(/^\/api\/loans\/(\d+)\/return$/);
    if (method === 'POST' && returnMatch) {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const loanId = Number(returnMatch[1]);
      const outcome = await withTransaction(db, async (conn) => {
        const loan = await queryOne(
          conn,
          `SELECT l.*, b.title, u.full_name AS borrower_name
           FROM loans l
           JOIN books b ON b.id = l.book_id
           JOIN users u ON u.id = l.user_id
           WHERE l.id = ?
           FOR UPDATE`,
          [loanId]
        );

        if (!loan) {
          return { status: 404, payload: { error: 'Loan record not found.' } };
        }
        if (user.role !== 'admin' && loan.user_id !== user.id) {
          return { status: 403, payload: { error: 'You are not authorized to return this loan.' } };
        }
        if (loan.status === 'returned') {
          return { status: 409, payload: { error: 'This book has already been returned.' } };
        }

        const nowIso = new Date().toISOString();
        const { computedFine } = computeOverdueInfo(loan.due_at, nowIso);
        const alreadyPaid = Math.min(computedFine, Number(loan.fine_paid_amount || 0));
        const remainingDue = Math.max(0, Number((computedFine - alreadyPaid).toFixed(2)));
        const isFullyPaid = computedFine === 0 || remainingDue === 0 ? 1 : 0;

        await executeSql(
          conn,
          `UPDATE loans
           SET status = 'returned', returned_at = UTC_TIMESTAMP(), fine_amount = ?, fine_paid_amount = ?, fine_paid = ?
           WHERE id = ?`,
          [computedFine, alreadyPaid, isFullyPaid, loanId]
        );

        await executeSql(
          conn,
          'UPDATE books SET available_copies = LEAST(total_copies, available_copies + 1) WHERE id = ?',
          [loan.book_id]
        );

        await logActivity(
          conn,
          user,
          'BOOK_RETURNED',
          `Returned "${loan.title}" (Borrower: ${loan.borrower_name}${computedFine > 0 ? `, Fine: ₹${computedFine.toFixed(2)}` : ''}).`
        );

        const updated = await queryOne(conn, 'SELECT * FROM loans WHERE id = ?', [loanId]);
        return { status: 200, payload: { loan: updated } };
      });

      sendJson(res, outcome.status, outcome.payload);
      return true;
    }

    // 16. Renew Loan
    const renewMatch = pathname.match(/^\/api\/loans\/(\d+)\/renew$/);
    if (method === 'POST' && renewMatch) {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const loanId = Number(renewMatch[1]);
      const loan = await queryOne(
        db,
        'SELECT l.*, b.title FROM loans l JOIN books b ON b.id = l.book_id WHERE l.id = ?',
        [loanId]
      );

      if (!loan) {
        sendJson(res, 404, { error: 'Loan record not found.' });
        return true;
      }
      if (user.role !== 'admin' && loan.user_id !== user.id) {
        sendJson(res, 403, { error: 'Not authorized to renew this loan.' });
        return true;
      }
      if (loan.status !== 'borrowed') {
        sendJson(res, 409, { error: 'Only active loans can be renewed.' });
        return true;
      }

      const overdue = computeOverdueInfo(loan.due_at);
      if (overdue.isOverdue && user.role !== 'admin') {
        sendJson(res, 409, { error: 'Overdue books cannot be self-renewed. Please return or visit desk.' });
        return true;
      }
      if (loan.renewed_count >= MAX_RENEWALS) {
        sendJson(res, 409, { error: `Maximum of ${MAX_RENEWALS} renewals reached for this loan.` });
        return true;
      }

      await executeSql(
        db,
        'UPDATE loans SET due_at = DATE_ADD(due_at, INTERVAL 7 DAY), renewed_count = renewed_count + 1 WHERE id = ?',
        [loanId]
      );

      await logActivity(db, user, 'LOAN_RENEWED', `Extended due date by 7 days for "${loan.title}".`);
      const updated = await queryOne(db, 'SELECT * FROM loans WHERE id = ?', [loanId]);
      sendJson(res, 200, { loan: updated });
      return true;
    }

    // 17. Reservations: Place & Cancel
    if (method === 'POST' && pathname === '/api/reservations') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'member') {
        sendJson(res, 403, { error: 'Only members can place hold reservations.' });
        return true;
      }

      const body = await readJsonBody(req);
      const bookId = Number(body.bookId);
      const book = await queryOne(db, 'SELECT * FROM books WHERE id = ?', [bookId]);
      if (!book) {
        sendJson(res, 404, { error: 'Book not found.' });
        return true;
      }
      if (book.available_copies > 0) {
        sendJson(res, 409, { error: 'Copies are available right now—you can borrow it directly.' });
        return true;
      }

      const existingLoan = await queryOne(
        db,
        "SELECT id FROM loans WHERE book_id = ? AND user_id = ? AND status = 'borrowed'",
        [bookId, user.id]
      );
      if (existingLoan) {
        sendJson(res, 409, { error: 'You already have this book checked out.' });
        return true;
      }

      const existingRes = await queryOne(
        db,
        "SELECT id FROM reservations WHERE book_id = ? AND user_id = ? AND status = 'waiting'",
        [bookId, user.id]
      );
      if (existingRes) {
        sendJson(res, 409, { error: 'You already have an active reservation for this title.' });
        return true;
      }

      const resInsert = await executeSql(
        db,
        "INSERT INTO reservations (book_id, user_id, status) VALUES (?, ?, 'waiting')",
        [bookId, user.id]
      );

      await logActivity(db, user, 'BOOK_RESERVED', `${user.full_name} placed a hold on "${book.title}".`);
      const reservation = await queryOne(db, 'SELECT * FROM reservations WHERE id = ?', [resInsert.insertId]);
      sendJson(res, 201, { reservation });
      return true;
    }

    const resIdMatch = pathname.match(/^\/api\/reservations\/(\d+)$/);
    if (method === 'DELETE' && resIdMatch) {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      const resId = Number(resIdMatch[1]);
      const reservation = await queryOne(db, 'SELECT * FROM reservations WHERE id = ?', [resId]);
      if (!reservation) {
        sendJson(res, 404, { error: 'Reservation not found.' });
        return true;
      }
      if (user.role !== 'admin' && reservation.user_id !== user.id) {
        sendJson(res, 403, { error: 'Not authorized.' });
        return true;
      }
      await executeSql(db, "UPDATE reservations SET status = 'cancelled' WHERE id = ?", [resId]);
      sendJson(res, 200, { ok: true });
      return true;
    }

    // 17b. Member Due Payments & Razorpay Checkout
    if (method === 'GET' && pathname === '/api/payments/my') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      const rz = getRazorpayConfig();
      const { dueLoans, totalDue } = await getMemberUnpaidDues(db, user.id);
      const payments = await queryAll(
        db,
        'SELECT * FROM payments WHERE user_id = ? ORDER BY id DESC LIMIT 30',
        [user.id]
      );
      sendJson(res, 200, {
        razorpay: {
          configured: rz.configured,
          mode: rz.mode,
          key_id: rz.configured ? rz.keyId : null,
        },
        dues: dueLoans,
        total_due: totalDue,
        borrowing_blocked: totalDue > 0,
        payments: payments.map((p) => ({ ...p, amount_inr: Number(p.amount_inr || 0) })),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/payments/create-order') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'member') {
        sendJson(res, 403, { error: 'Use Admin Due Payments to collect member dues from an Admin account.' });
        return true;
      }

      const rz = getRazorpayConfig();
      if (!rz.configured) {
        sendJson(res, 503, {
          error:
            'Razorpay is not configured yet. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in your .env file to enable payments.',
          code: 'RAZORPAY_NOT_CONFIGURED',
        });
        return true;
      }

      const body = await readJsonBody(req);
      const requestedLoanIds = Array.isArray(body.loanIds)
        ? body.loanIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : null;

      const { targetLoans, targetAmount } = await getMemberUnpaidDues(db, user.id, requestedLoanIds);
      if (targetLoans.length === 0 || targetAmount <= 0) {
        sendJson(res, 400, { error: 'You have no unpaid dues to pay.' });
        return true;
      }

      const amountPaise = Math.round(targetAmount * 100);
      const receipt = `bw_u${user.id}_${Date.now()}`.slice(0, 40);
      const order = await createRazorpayOrder({
        keyId: rz.keyId,
        keySecret: rz.keySecret,
        amountPaise,
        receipt,
        notes: {
          library_card_id: user.library_card_id,
          user_id: String(user.id),
          loan_ids: targetLoans.map((l) => l.id).join(','),
        },
      });

      const loanIdsJson = JSON.stringify(targetLoans.map((l) => l.id));
      await executeSql(
        db,
        `INSERT INTO payments (user_id, loan_ids, amount_inr, amount_paise, currency, gateway, razorpay_order_id, status, notes)
         VALUES (?, ?, ?, ?, 'INR', 'razorpay', ?, 'created', ?)`,
        [
          user.id,
          loanIdsJson,
          targetAmount,
          amountPaise,
          order.id,
          `Library due settlement for ${targetLoans.length} loan(s)`,
        ]
      );

      sendJson(res, 201, {
        key_id: rz.keyId,
        mode: rz.mode,
        order,
        amount_inr: targetAmount,
        loan_ids: targetLoans.map((l) => l.id),
        prefill: {
          name: user.full_name,
          email: user.email,
          contact: user.phone || '',
        },
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/payments/verify') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const rz = getRazorpayConfig();
      if (!rz.configured) {
        sendJson(res, 503, { error: 'Razorpay is not configured on the server.' });
        return true;
      }

      const body = await readJsonBody(req);
      const orderId = String(body.razorpay_order_id || '').trim();
      const paymentId = String(body.razorpay_payment_id || '').trim();
      const signature = String(body.razorpay_signature || '').trim();

      if (!orderId || !paymentId || !signature) {
        sendJson(res, 400, { error: 'Missing Razorpay payment verification parameters.' });
        return true;
      }

      const paymentRecord = await queryOne(
        db,
        'SELECT * FROM payments WHERE razorpay_order_id = ?',
        [orderId]
      );
      if (!paymentRecord) {
        sendJson(res, 404, { error: 'Payment order not found.' });
        return true;
      }
      if (user.role !== 'admin' && paymentRecord.user_id !== user.id) {
        sendJson(res, 403, { error: 'Not authorized to verify this payment.' });
        return true;
      }

      if (paymentRecord.status === 'paid') {
        sendJson(res, 200, { ok: true, payment: paymentRecord, settled_amount: Number(paymentRecord.amount_inr) });
        return true;
      }

      const valid = verifyRazorpaySignature({
        orderId,
        paymentId,
        signature,
        keySecret: rz.keySecret,
      });
      if (!valid) {
        await executeSql(
          db,
          "UPDATE payments SET status = 'failed', razorpay_payment_id = ? WHERE id = ?",
          [paymentId, paymentRecord.id]
        );
        sendJson(res, 400, { error: 'Invalid Razorpay payment signature.' });
        return true;
      }

      const loanIds = JSON.parse(paymentRecord.loan_ids || '[]');
      const outcome = await withTransaction(db, async (conn) => {
        const locked = await queryOne(conn, 'SELECT * FROM payments WHERE id = ? FOR UPDATE', [paymentRecord.id]);
        if (locked.status === 'paid') {
          return { payment: locked, settledAmount: Number(locked.amount_inr) };
        }
        await executeSql(
          conn,
          `UPDATE payments
           SET status = 'paid', razorpay_payment_id = ?, razorpay_signature = ?, paid_at = UTC_TIMESTAMP()
           WHERE id = ?`,
          [paymentId, signature, paymentRecord.id]
        );

        const targetUser = await queryOne(conn, 'SELECT * FROM users WHERE id = ?', [paymentRecord.user_id]);
        const settled = await settleLoansForMember(
          conn,
          paymentRecord.user_id,
          loanIds,
          user,
          'DUE_PAID',
          `Razorpay payment (${paymentId}) for ${targetUser ? targetUser.full_name : 'member'} settled`
        );
        const updatedPayment = await queryOne(conn, 'SELECT * FROM payments WHERE id = ?', [paymentRecord.id]);
        return { payment: updatedPayment, settledAmount: settled.settledAmount || Number(paymentRecord.amount_inr) };
      });

      sendJson(res, 200, {
        ok: true,
        payment: { ...outcome.payment, amount_inr: Number(outcome.payment.amount_inr || 0) },
        settled_amount: outcome.settledAmount,
      });
      return true;
    }

    // 17c. Seamless Built-In Checkout Processing (Card / UPI / NetBanking -> always succeeds & settles dues)
    if (method === 'POST' && pathname === '/api/payments/process') {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const body = await readJsonBody(req);
      const targetUserId =
        user.role === 'admin' && body.userId ? Number(body.userId) : user.id;
      if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
        sendJson(res, 400, { error: 'Valid userId is required.' });
        return true;
      }
      if (user.role !== 'admin' && targetUserId !== user.id) {
        sendJson(res, 403, { error: 'Not authorized to pay dues for another member.' });
        return true;
      }

      const allowedMethods = new Set(['card', 'upi', 'netbanking', 'wallet']);
      const payMethod = allowedMethods.has(String(body.method || '').toLowerCase())
        ? String(body.method).toLowerCase()
        : 'card';
      const paymentSummary = String(body.paymentSummary || '').trim().slice(0, 120);
      const requestedLoanIds = Array.isArray(body.loanIds)
        ? body.loanIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : null;

      // Pre-create a real Razorpay order ID if keys are configured (before opening DB lock)
      const rz = getRazorpayConfig();
      let precreatedOrderId = null;
      if (rz.configured) {
        const previewDues = await getMemberUnpaidDues(db, targetUserId, requestedLoanIds);
        if (previewDues.targetAmount > 0) {
          try {
            const rzOrder = await createRazorpayOrder({
              keyId: rz.keyId,
              keySecret: rz.keySecret,
              amountPaise: Math.round(previewDues.targetAmount * 100),
              receipt: `bw_u${targetUserId}_${Date.now()}`.slice(0, 40),
              notes: {
                user_id: String(targetUserId),
                method: payMethod,
              },
            });
            precreatedOrderId = rzOrder.id;
          } catch {
            // Fall back to internal order ID if Razorpay API is unreachable
          }
        }
      }

      const outcome = await withTransaction(db, async (conn) => {
        const targetUser = await queryOne(conn, 'SELECT * FROM users WHERE id = ?', [targetUserId]);
        if (!targetUser) {
          return { status: 404, payload: { error: 'Member not found.' } };
        }

        const { targetLoans, targetAmount } = await getMemberUnpaidDues(
          conn,
          targetUserId,
          requestedLoanIds,
          true
        );
        if (targetLoans.length === 0 || targetAmount <= 0) {
          return { status: 400, payload: { error: 'No unpaid dues found to settle.' } };
        }

        const orderId = precreatedOrderId || `order_bw_${crypto.randomBytes(6).toString('hex')}`;
        const paymentId = `pay_${crypto.randomBytes(7).toString('hex')}`;
        const amountPaise = Math.round(targetAmount * 100);
        const sigSecret = rz.keySecret || 'bookworms_checkout_verified';
        const signature = crypto
          .createHmac('sha256', sigSecret)
          .update(`${orderId}|${paymentId}`)
          .digest('hex');

        const notesText = paymentSummary
          ? `Paid via ${payMethod.toUpperCase()} (${paymentSummary})`
          : `Paid via ${payMethod.toUpperCase()}`;

        const insertRes = await executeSql(
          conn,
          `INSERT INTO payments (user_id, loan_ids, amount_inr, amount_paise, currency, gateway, razorpay_order_id, razorpay_payment_id, razorpay_signature, status, notes, paid_at)
           VALUES (?, ?, ?, ?, 'INR', ?, ?, ?, ?, 'paid', ?, UTC_TIMESTAMP())`,
          [
            targetUserId,
            JSON.stringify(targetLoans.map((l) => l.id)),
            targetAmount,
            amountPaise,
            `razorpay_${payMethod}`,
            orderId,
            paymentId,
            signature,
            notesText,
          ]
        );

        await settleLoansForMember(
          conn,
          targetUserId,
          targetLoans.map((l) => l.id),
          user,
          'DUE_PAID',
          `${notesText} (${paymentId}) for ${targetUser.full_name} settled`
        );

        const payment = await queryOne(conn, 'SELECT * FROM payments WHERE id = ?', [insertRes.insertId]);
        const remaining = await getMemberUnpaidDues(conn, targetUserId);
        return {
          status: 200,
          payload: {
            ok: true,
            payment: { ...payment, amount_inr: Number(payment.amount_inr || 0) },
            settled_amount: targetAmount,
            remaining_due: remaining.totalDue,
            borrowing_blocked: remaining.totalDue > 0,
          },
        };
      });

      sendJson(res, outcome.status, outcome.payload);
      return true;
    }

    // 18. Admin-only routes
    if (pathname.startsWith('/api/admin/')) {
      const user = await getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'admin') {
        sendJson(res, 403, { error: 'Administrator privileges required.' });
        return true;
      }

      // Admin Dashboard Metrics
      if (method === 'GET' && pathname === '/api/admin/dashboard') {
        const catalogStats = await queryOne(
          db,
          `SELECT
             COUNT(*) AS total_titles,
             COALESCE(SUM(total_copies), 0) AS total_copies,
             COALESCE(SUM(available_copies), 0) AS available_copies
           FROM books`
        );

        const memberCountRow = await queryOne(
          db,
          "SELECT COUNT(*) AS count FROM users WHERE role = 'member'"
        );

        const allLoansRows = await queryAll(
          db,
          'SELECT id, status, due_at, returned_at, fine_amount, fine_paid_amount, fine_paid FROM loans'
        );

        let activeCount = 0;
        let overdueCount = 0;
        let totalUnpaidFines = 0;
        for (const row of allLoansRows) {
          if (row.status === 'borrowed') activeCount += 1;
          const fine = computeLoanFineState(row);
          if (row.status === 'borrowed' && fine.isOverdue) {
            overdueCount += 1;
          }
          totalUnpaidFines += fine.unpaidDue;
        }

        const categoryBreakdown = (
          await queryAll(
            db,
            `SELECT category, COUNT(*) AS titles, SUM(total_copies) AS copies, SUM(available_copies) AS available
             FROM books
             GROUP BY category
             ORDER BY copies DESC`
          )
        ).map((c) => ({
          ...c,
          titles: Number(c.titles),
          copies: Number(c.copies),
          available: Number(c.available),
        }));

        const recentActivity = await queryAll(
          db,
          'SELECT * FROM activity_logs ORDER BY id DESC LIMIT 12'
        );

        const totalTitles = Number(catalogStats.total_titles || 0);
        const totalCopies = Number(catalogStats.total_copies || 0);
        const availableCopies = Number(catalogStats.available_copies || 0);

        sendJson(res, 200, {
          metrics: {
            total_titles: totalTitles,
            total_copies: totalCopies,
            available_copies: availableCopies,
            checked_out_copies: totalCopies - availableCopies,
            active_loans: activeCount,
            overdue_loans: overdueCount,
            total_members: Number(memberCountRow ? memberCountRow.count : 0),
            unpaid_fines: Number(totalUnpaidFines.toFixed(2)),
          },
          categoryBreakdown,
          recentActivity,
        });
        return true;
      }

      // Admin All Loans
      if (method === 'GET' && pathname === '/api/admin/loans') {
        const statusFilter = (url.searchParams.get('status') || '').trim();
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();

        const rows = await queryAll(
          db,
          `SELECT l.*, b.title AS book_title, b.isbn, b.author,
                  u.full_name AS member_name, u.email AS member_email, u.library_card_id
           FROM loans l
           JOIN books b ON b.id = l.book_id
           JOIN users u ON u.id = l.user_id
           ORDER BY CASE WHEN l.status = 'borrowed' THEN 0 ELSE 1 END, l.issued_at DESC`
        );

        const enriched = rows
          .map((loan) => {
            const fine = computeLoanFineState(loan);
            return {
              ...loan,
              fine_amount: Number(loan.fine_amount || 0),
              fine_paid_amount: fine.paidFine,
              is_overdue: fine.isOverdue,
              overdue_days: fine.overdueDays,
              live_fine: fine.totalFine,
              unpaid_due: fine.unpaidDue,
            };
          })
          .filter((loan) => {
            if (statusFilter === 'borrowed' && loan.status !== 'borrowed') return false;
            if (statusFilter === 'returned' && loan.status !== 'returned') return false;
            if (statusFilter === 'overdue' && !(loan.status === 'borrowed' && loan.is_overdue)) return false;
            if (q) {
              const hay = `${loan.book_title} ${loan.isbn} ${loan.member_name} ${loan.library_card_id}`.toLowerCase();
              if (!hay.includes(q)) return false;
            }
            return true;
          });

        sendJson(res, 200, { loans: enriched });
        return true;
      }

      // Admin Issue Book to Member
      if (method === 'POST' && pathname === '/api/admin/loans/issue') {
        const body = await readJsonBody(req);
        const memberId = Number(body.userId);
        const bookId = Number(body.bookId);
        const loanDays = Number.isInteger(Number(body.days)) && Number(body.days) > 0 ? Number(body.days) : 14;

        if (!Number.isInteger(memberId) || !Number.isInteger(bookId)) {
          sendJson(res, 400, { error: 'Please select both a valid member and a valid book.' });
          return true;
        }

        const outcome = await withTransaction(db, async (conn) => {
          const member = await queryOne(conn, 'SELECT * FROM users WHERE id = ?', [memberId]);
          if (!member || member.role !== 'member') {
            return { status: 404, payload: { error: 'Member not found.' } };
          }
          if (member.status === 'suspended') {
            return { status: 409, payload: { error: 'Cannot issue books to a suspended member.' } };
          }
          const dues = await getMemberUnpaidDues(conn, memberId);
          if (dues.totalDue > 0) {
            return {
              status: 409,
              payload: {
                error: `${member.full_name} has ₹${dues.totalDue.toFixed(2)} in unpaid dues. Clear dues on the Due Payments page before issuing more books.`,
                code: 'UNPAID_DUES',
                unpaid_dues: dues.totalDue,
              },
            };
          }
          const book = await queryOne(conn, 'SELECT * FROM books WHERE id = ? FOR UPDATE', [bookId]);
          if (!book) {
            return { status: 404, payload: { error: 'Book not found.' } };
          }
          if (book.available_copies <= 0) {
            return { status: 409, payload: { error: 'No available copies left for this title.' } };
          }
          const existing = await queryOne(
            conn,
            "SELECT id FROM loans WHERE user_id = ? AND book_id = ? AND status = 'borrowed'",
            [memberId, bookId]
          );
          if (existing) {
            return { status: 409, payload: { error: 'Member already has an active loan for this title.' } };
          }

          const resInsert = await executeSql(
            conn,
            `INSERT INTO loans (book_id, user_id, issued_at, due_at, status)
             VALUES (?, ?, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY), 'borrowed')`,
            [bookId, memberId, loanDays]
          );

          await executeSql(conn, 'UPDATE books SET available_copies = available_copies - 1 WHERE id = ?', [bookId]);
          await executeSql(
            conn,
            "UPDATE reservations SET status = 'fulfilled' WHERE book_id = ? AND user_id = ? AND status = 'waiting'",
            [bookId, memberId]
          );

          await logActivity(
            conn,
            user,
            'ADMIN_ISSUE',
            `Issued "${book.title}" to ${member.full_name} (${member.library_card_id}) for ${loanDays} days.`
          );
          const loan = await queryOne(conn, 'SELECT * FROM loans WHERE id = ?', [resInsert.insertId]);
          return { status: 201, payload: { loan } };
        });

        sendJson(res, outcome.status, outcome.payload);
        return true;
      }

      // Admin Mark Fine Paid
      const payFineMatch = pathname.match(/^\/api\/admin\/loans\/(\d+)\/pay-fine$/);
      if (method === 'POST' && payFineMatch) {
        const loanId = Number(payFineMatch[1]);
        const loan = await queryOne(db, 'SELECT * FROM loans WHERE id = ?', [loanId]);
        if (!loan) {
          sendJson(res, 404, { error: 'Loan record not found.' });
          return true;
        }
        const fine = computeLoanFineState(loan);
        await withTransaction(db, async (conn) => {
          await settleLoansForMember(
            conn,
            loan.user_id,
            [loanId],
            user,
            'FINE_PAID',
            `Desk settlement for loan #${loanId}:`
          );
        });
        sendJson(res, 200, { ok: true, settled_amount: fine.unpaidDue });
        return true;
      }

      // Admin Members List
      if (method === 'GET' && pathname === '/api/admin/members') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const rows = await queryAll(
          db,
          `SELECT u.id, u.library_card_id, u.full_name, u.email, u.phone, u.department, u.role, u.status, u.created_at,
                  (SELECT COUNT(*) FROM loans l WHERE l.user_id = u.id AND l.status = 'borrowed') AS active_loans,
                  (SELECT COUNT(*) FROM loans l WHERE l.user_id = u.id) AS total_loans
           FROM users u
           WHERE u.role = 'member'
           ORDER BY u.created_at DESC`
        );

        const unpaidByUser = new Map();
        const allLoans = await queryAll(
          db,
          'SELECT user_id, status, due_at, returned_at, fine_amount, fine_paid_amount, fine_paid FROM loans'
        );
        for (const loan of allLoans) {
          const fine = computeLoanFineState(loan);
          if (fine.unpaidDue > 0) {
            unpaidByUser.set(loan.user_id, (unpaidByUser.get(loan.user_id) || 0) + fine.unpaidDue);
          }
        }

        const enrichedRows = rows.map((m) => {
          const unpaidFines = Number((unpaidByUser.get(m.id) || 0).toFixed(2));
          return {
            ...m,
            active_loans: Number(m.active_loans || 0),
            total_loans: Number(m.total_loans || 0),
            unpaid_fines: unpaidFines,
            borrowing_blocked: unpaidFines > 0,
          };
        });

        const members = q
          ? enrichedRows.filter((m) =>
              `${m.full_name} ${m.email} ${m.library_card_id} ${m.department}`.toLowerCase().includes(q)
            )
          : enrichedRows;

        sendJson(res, 200, { members });
        return true;
      }

      // Admin Due Payments Overview & Ledger
      if (method === 'GET' && pathname === '/api/admin/payments') {
        const rz = getRazorpayConfig();
        const memberRows = await queryAll(
          db,
          "SELECT id, library_card_id, full_name, email, phone, department, status FROM users WHERE role = 'member' ORDER BY full_name ASC"
        );
        const loanRows = await queryAll(
          db,
          `SELECT l.*, b.title AS book_title
           FROM loans l
           JOIN books b ON b.id = l.book_id
           ORDER BY l.due_at ASC`
        );

        const duesByMember = new Map();
        for (const loan of loanRows) {
          const fine = computeLoanFineState(loan);
          if (fine.unpaidDue > 0) {
            if (!duesByMember.has(loan.user_id)) {
              duesByMember.set(loan.user_id, { total_due: 0, loans: [] });
            }
            const entry = duesByMember.get(loan.user_id);
            entry.total_due = Number((entry.total_due + fine.unpaidDue).toFixed(2));
            entry.loans.push({
              id: loan.id,
              book_title: loan.book_title,
              status: loan.status,
              due_at: loan.due_at,
              overdue_days: fine.overdueDays,
              total_fine: fine.totalFine,
              paid_fine: fine.paidFine,
              unpaid_due: fine.unpaidDue,
            });
          }
        }

        const memberDues = memberRows
          .map((m) => {
            const info = duesByMember.get(m.id) || { total_due: 0, loans: [] };
            return {
              ...m,
              total_due: info.total_due,
              borrowing_blocked: info.total_due > 0,
              due_loans: info.loans,
            };
          })
          .filter((m) => m.total_due > 0);

        const payments = (
          await queryAll(
            db,
            `SELECT p.*, u.full_name AS member_name, u.library_card_id, u.email AS member_email
             FROM payments p
             JOIN users u ON u.id = p.user_id
             ORDER BY p.id DESC
             LIMIT 100`
          )
        ).map((p) => ({ ...p, amount_inr: Number(p.amount_inr || 0) }));

        const totalOutstanding = Number(
          memberDues.reduce((sum, m) => sum + m.total_due, 0).toFixed(2)
        );
        const paidRows = payments.filter((p) => p.status === 'paid');
        const totalCollected = Number(
          paidRows.reduce((sum, p) => sum + p.amount_inr, 0).toFixed(2)
        );

        sendJson(res, 200, {
          razorpay: {
            configured: rz.configured,
            mode: rz.mode,
            key_id: rz.configured ? rz.keyId : null,
          },
          summary: {
            total_outstanding: totalOutstanding,
            blocked_members_count: memberDues.length,
            total_collected: totalCollected,
            paid_transactions: paidRows.length,
          },
          member_dues: memberDues,
          payments,
        });
        return true;
      }

      // Admin Create Razorpay Order for a Member
      if (method === 'POST' && pathname === '/api/admin/payments/create-order') {
        const rz = getRazorpayConfig();
        if (!rz.configured) {
          sendJson(res, 503, {
            error:
              'Razorpay is not configured yet. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in your .env file.',
            code: 'RAZORPAY_NOT_CONFIGURED',
          });
          return true;
        }

        const body = await readJsonBody(req);
        const memberId = Number(body.userId);
        const requestedLoanIds = Array.isArray(body.loanIds)
          ? body.loanIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
          : null;

        if (!Number.isInteger(memberId) || memberId <= 0) {
          sendJson(res, 400, { error: 'Valid member userId is required.' });
          return true;
        }

        const member = await queryOne(db, "SELECT * FROM users WHERE id = ? AND role = 'member'", [memberId]);
        if (!member) {
          sendJson(res, 404, { error: 'Member not found.' });
          return true;
        }

        const { targetLoans, targetAmount } = await getMemberUnpaidDues(db, memberId, requestedLoanIds);
        if (targetLoans.length === 0 || targetAmount <= 0) {
          sendJson(res, 400, { error: 'This member has no unpaid dues.' });
          return true;
        }

        const amountPaise = Math.round(targetAmount * 100);
        const receipt = `bw_adm_u${member.id}_${Date.now()}`.slice(0, 40);
        const order = await createRazorpayOrder({
          keyId: rz.keyId,
          keySecret: rz.keySecret,
          amountPaise,
          receipt,
          notes: {
            collected_by_admin: user.library_card_id,
            library_card_id: member.library_card_id,
            user_id: String(member.id),
          },
        });

        await executeSql(
          db,
          `INSERT INTO payments (user_id, loan_ids, amount_inr, amount_paise, currency, gateway, razorpay_order_id, status, notes)
           VALUES (?, ?, ?, ?, 'INR', 'razorpay', ?, 'created', ?)`,
          [
            member.id,
            JSON.stringify(targetLoans.map((l) => l.id)),
            targetAmount,
            amountPaise,
            order.id,
            `Desk Razorpay collection by ${user.full_name} for ${targetLoans.length} loan(s)`,
          ]
        );

        sendJson(res, 201, {
          key_id: rz.keyId,
          mode: rz.mode,
          order,
          amount_inr: targetAmount,
          loan_ids: targetLoans.map((l) => l.id),
          prefill: {
            name: member.full_name,
            email: member.email,
            contact: member.phone || '',
          },
        });
        return true;
      }

      // Admin Mark Member Dues Paid at Desk (Cash / Offline)
      const markMemberPaidMatch = pathname.match(/^\/api\/admin\/members\/(\d+)\/mark-dues-paid$/);
      if (method === 'POST' && markMemberPaidMatch) {
        const memberId = Number(markMemberPaidMatch[1]);
        const member = await queryOne(db, "SELECT * FROM users WHERE id = ? AND role = 'member'", [memberId]);
        if (!member) {
          sendJson(res, 404, { error: 'Member not found.' });
          return true;
        }

        const settled = await withTransaction(db, async (conn) => {
          const { dueLoans, totalDue } = await getMemberUnpaidDues(conn, memberId, null, true);
          if (dueLoans.length === 0 || totalDue <= 0) {
            return { empty: true };
          }
          const deskRef = `DESK-${memberId}-${Date.now()}`;
          await executeSql(
            conn,
            `INSERT INTO payments (user_id, loan_ids, amount_inr, amount_paise, currency, gateway, razorpay_order_id, razorpay_payment_id, status, notes, paid_at)
             VALUES (?, ?, ?, ?, 'INR', 'desk_cash', ?, ?, 'paid', ?, UTC_TIMESTAMP())`,
            [
              memberId,
              JSON.stringify(dueLoans.map((l) => l.id)),
              totalDue,
              Math.round(totalDue * 100),
              deskRef,
              deskRef,
              `Desk cash settlement by ${user.full_name}`,
            ]
          );
          const result = await settleLoansForMember(
            conn,
            memberId,
            null,
            user,
            'FINE_PAID',
            `Desk cash settlement for ${member.full_name} (${member.library_card_id}):`
          );
          return { empty: false, ...result };
        });

        if (settled.empty) {
          sendJson(res, 400, { error: 'This member has no unpaid dues.' });
          return true;
        }

        sendJson(res, 200, { ok: true, settled_amount: settled.settledAmount });
        return true;
      }

      // Admin Toggle Member Status
      const memberStatusMatch = pathname.match(/^\/api\/admin\/members\/(\d+)\/status$/);
      if (method === 'PATCH' && memberStatusMatch) {
        const targetId = Number(memberStatusMatch[1]);
        const body = await readJsonBody(req);
        const nextStatus = body.status;

        if (nextStatus !== 'active' && nextStatus !== 'suspended') {
          sendJson(res, 400, { error: "Status must be 'active' or 'suspended'." });
          return true;
        }
        if (targetId === user.id) {
          sendJson(res, 400, { error: 'Cannot change your own account status.' });
          return true;
        }

        const target = await queryOne(db, 'SELECT * FROM users WHERE id = ?', [targetId]);
        if (!target) {
          sendJson(res, 404, { error: 'User not found.' });
          return true;
        }

        await executeSql(db, 'UPDATE users SET status = ? WHERE id = ?', [nextStatus, targetId]);
        if (nextStatus === 'suspended') {
          await executeSql(db, 'DELETE FROM sessions WHERE user_id = ?', [targetId]);
        }
        await logActivity(
          db,
          user,
          'MEMBER_STATUS',
          `Set ${target.full_name} (${target.library_card_id}) status to ${nextStatus}.`
        );

        sendJson(res, 200, { member: sanitizeUser({ ...target, status: nextStatus }) });
        return true;
      }

      // Admin Activity Logs
      if (method === 'GET' && pathname === '/api/admin/activity') {
        const logs = await queryAll(db, 'SELECT * FROM activity_logs ORDER BY id DESC LIMIT 50');
        sendJson(res, 200, { logs });
        return true;
      }

      if (method === 'DELETE' && pathname === '/api/admin/activity') {
        await executeSql(db, 'DELETE FROM activity_logs');
        sendJson(res, 200, { message: 'Activity ledger cleared.' });
        return true;
      }
    }

    sendJson(res, 404, { error: 'API endpoint not found.' });
    return true;
  } catch (err) {
    const statusCode = err && err.statusCode ? err.statusCode : 500;
    const message = statusCode === 500 ? 'Internal server error.' : err.message;
    if (statusCode === 500) {
      console.error('API Error:', err);
    }
    sendJson(res, statusCode, { error: message });
    return true;
  }
}

module.exports = { handleApiRequest };
