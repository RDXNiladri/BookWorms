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
 * Compute overdue days and fine for a loan row.
 * @param {string} dueAtIso
 * @param {string | null} returnedAtIso
 */
function computeOverdueInfo(dueAtIso, returnedAtIso = null) {
  const dueMs = Date.parse(dueAtIso.replace(' ', 'T') + (dueAtIso.includes('Z') ? '' : 'Z'));
  const refMs = returnedAtIso
    ? Date.parse(returnedAtIso.replace(' ', 'T') + (returnedAtIso.includes('Z') ? '' : 'Z'))
    : Date.now();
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
 * Generate a unique library card ID like LIB-2026-4821.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string}
 */
function generateLibraryCardId(db) {
  const year = new Date().getFullYear();
  for (let i = 0; i < 20; i++) {
    const num = crypto.randomInt(1000, 9999);
    const candidate = `LIB-${year}-${num}`;
    const existing = db.prepare('SELECT id FROM users WHERE library_card_id = ?').get(candidate);
    if (!existing) return candidate;
  }
  return `LIB-${year}-${Date.now().toString().slice(-6)}`;
}

/**
 * Create a new database session for a user and return the raw token.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} userId
 * @returns {string}
 */
function createSession(db, userId) {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)').run(
    userId,
    tokenHash,
    expiresAt
  );
  return token;
}

/**
 * Resolve the currently authenticated user from the session cookie.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('node:http').IncomingMessage} req
 */
function getAuthenticatedUser(db, req) {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies.bookworms_sid;
  if (!rawToken) return null;

  const tokenHash = hashSessionToken(rawToken);
  const row = db
    .prepare(
      `SELECT u.*, s.id AS session_id, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(tokenHash);

  if (!row) return null;

  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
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
function logActivity(db, actor, action, details) {
  db.prepare(
    'INSERT INTO activity_logs (actor_id, actor_name, actor_role, action, details) VALUES (?, ?, ?, ?, ?)'
  ).run(actor ? actor.id : null, actor ? actor.full_name : 'System', actor ? actor.role : 'admin', action, details);
}

/**
 * Run a callback inside an immediate SQLite transaction.
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

/**
 * Handle an incoming /api/* request.
 * @param {import('node:sqlite').DatabaseSync} db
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
      sendJson(res, 200, { status: 'ok', timestamp: new Date().toISOString() });
      return true;
    }

    // 2. Auth: current session user
    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = getAuthenticatedUser(db, req);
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

      const user = db
        .prepare('SELECT * FROM users WHERE lower(email) = ? OR lower(library_card_id) = ?')
        .get(identifier, identifier);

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

      const token = createSession(db, user.id);
      logActivity(db, user, 'MEMBER_LOGIN', `${user.full_name} signed into the Member Portal.`);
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

      const user = db
        .prepare('SELECT * FROM users WHERE lower(email) = ? OR lower(library_card_id) = ?')
        .get(identifier, identifier);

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

      const token = createSession(db, user.id);
      logActivity(db, user, 'ADMIN_LOGIN', `${user.full_name} signed into the Admin Portal.`);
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

      const existing = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email);
      if (existing) {
        sendJson(res, 409, { error: 'An account with this email address already exists.' });
        return true;
      }

      const cardId = generateLibraryCardId(db);
      const passwordHash = hashPassword(password);

      const result = db
        .prepare(
          `INSERT INTO users (library_card_id, full_name, email, phone, department, role, status, password_hash)
           VALUES (?, ?, ?, ?, ?, 'member', 'active', ?)`
        )
        .run(cardId, fullName, email, phone, department, passwordHash);

      const newUser = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
      const token = createSession(db, newUser.id);
      logActivity(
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
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashSessionToken(rawToken));
      }
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
      return true;
    }

    // 7. Auth: Update profile
    if (method === 'PATCH' && pathname === '/api/auth/profile') {
      const user = getAuthenticatedUser(db, req);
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

      db.prepare(
        `UPDATE users SET full_name = ?, phone = ?, department = ?, password_hash = ? WHERE id = ?`
      ).run(fullName, phone, department || 'General', nextPasswordHash, user.id);

      const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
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
          '(lower(title) LIKE ? OR lower(author) LIKE ? OR lower(isbn) LIKE ? OR lower(category) LIKE ?)'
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
      const books = db
        .prepare(`SELECT * FROM books ${whereClause} ORDER BY title COLLATE NOCASE ASC`)
        .all(...params);

      const categories = db
        .prepare('SELECT DISTINCT category FROM books ORDER BY category COLLATE NOCASE ASC')
        .all()
        .map((r) => r.category);

      sendJson(res, 200, { books, categories });
      return true;
    }

    // 9. Books: Single book details
    const bookIdMatch = pathname.match(/^\/api\/books\/(\d+)$/);
    if (method === 'GET' && bookIdMatch) {
      const bookId = Number(bookIdMatch[1]);
      const book = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
      if (!book) {
        sendJson(res, 404, { error: 'Book not found.' });
        return true;
      }

      const waitlistCount = db
        .prepare("SELECT COUNT(*) AS count FROM reservations WHERE book_id = ? AND status = 'waiting'")
        .get(bookId).count;

      const user = getAuthenticatedUser(db, req);
      let userHasBorrowed = false;
      let userHasReserved = false;
      if (user) {
        userHasBorrowed = Boolean(
          db
            .prepare("SELECT id FROM loans WHERE book_id = ? AND user_id = ? AND status = 'borrowed'")
            .get(bookId, user.id)
        );
        userHasReserved = Boolean(
          db
            .prepare("SELECT id FROM reservations WHERE book_id = ? AND user_id = ? AND status = 'waiting'")
            .get(bookId, user.id)
        );
      }

      sendJson(res, 200, { book, waitlistCount, userHasBorrowed, userHasReserved });
      return true;
    }

    // 10. Books: Admin Create
    if (method === 'POST' && pathname === '/api/books') {
      const user = getAuthenticatedUser(db, req);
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

      const duplicate = db.prepare('SELECT id FROM books WHERE isbn = ?').get(isbn);
      if (duplicate) {
        sendJson(res, 409, { error: 'A book with this ISBN already exists in the catalog.' });
        return true;
      }

      const result = db
        .prepare(
          `INSERT INTO books (isbn, title, author, category, published_year, publisher, shelf_location, description, cover_tone, total_copies, available_copies)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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
          totalCopies
        );

      const created = db.prepare('SELECT * FROM books WHERE id = ?').get(result.lastInsertRowid);
      logActivity(db, user, 'BOOK_ADDED', `Added "${created.title}" (${created.total_copies} copies).`);
      sendJson(res, 201, { book: created });
      return true;
    }

    // 11. Books: Admin Update
    if (method === 'PUT' && bookIdMatch) {
      const user = getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'admin') {
        sendJson(res, 403, { error: 'Administrator privileges required.' });
        return true;
      }

      const bookId = Number(bookIdMatch[1]);
      const existing = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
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

      const duplicateIsbn = db.prepare('SELECT id FROM books WHERE isbn = ? AND id != ?').get(isbn, bookId);
      if (duplicateIsbn) {
        sendJson(res, 409, { error: 'Another book already uses that ISBN.' });
        return true;
      }

      const nextAvailableCopies = nextTotalCopies - checkedOutCount;

      db.prepare(
        `UPDATE books
         SET isbn = ?, title = ?, author = ?, category = ?, published_year = ?, publisher = ?,
             shelf_location = ?, description = ?, cover_tone = ?, total_copies = ?, available_copies = ?
         WHERE id = ?`
      ).run(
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
        bookId
      );

      const updated = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
      logActivity(db, user, 'BOOK_UPDATED', `Updated catalog record for "${updated.title}".`);
      sendJson(res, 200, { book: updated });
      return true;
    }

    // 12. Books: Admin Delete
    if (method === 'DELETE' && bookIdMatch) {
      const user = getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      if (user.role !== 'admin') {
        sendJson(res, 403, { error: 'Administrator privileges required.' });
        return true;
      }

      const bookId = Number(bookIdMatch[1]);
      const existing = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
      if (!existing) {
        sendJson(res, 404, { error: 'Book not found.' });
        return true;
      }

      const activeLoan = db
        .prepare("SELECT id FROM loans WHERE book_id = ? AND status = 'borrowed'")
        .get(bookId);
      if (activeLoan) {
        sendJson(res, 409, {
          error: 'Cannot delete a title that currently has active checked-out copies.',
        });
        return true;
      }

      withTransaction(db, () => {
        db.prepare('DELETE FROM loans WHERE book_id = ?').run(bookId);
        db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
        logActivity(db, user, 'BOOK_DELETED', `Removed "${existing.title}" from catalog.`);
      });

      sendJson(res, 200, { ok: true });
      return true;
    }

    // 13. Member Loans: My active & past loans + reservations
    if (method === 'GET' && pathname === '/api/loans/my') {
      const user = getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const rows = db
        .prepare(
          `SELECT l.*, b.title, b.author, b.isbn, b.category, b.shelf_location, b.cover_tone
           FROM loans l
           JOIN books b ON b.id = l.book_id
           WHERE l.user_id = ?
           ORDER BY CASE WHEN l.status = 'borrowed' THEN 0 ELSE 1 END, l.issued_at DESC`
        )
        .all(user.id);

      const loans = rows.map((loan) => {
        const overdue = computeOverdueInfo(loan.due_at, loan.returned_at);
        const liveFine = loan.status === 'borrowed' ? overdue.computedFine : loan.fine_amount;
        return {
          ...loan,
          is_overdue: loan.status === 'borrowed' ? overdue.isOverdue : loan.fine_amount > 0,
          overdue_days: overdue.overdueDays,
          live_fine: liveFine,
        };
      });

      const reservations = db
        .prepare(
          `SELECT r.*, b.title, b.author, b.isbn, b.available_copies, b.cover_tone
           FROM reservations r
           JOIN books b ON b.id = r.book_id
           WHERE r.user_id = ? AND r.status = 'waiting'
           ORDER BY r.created_at DESC`
        )
        .all(user.id);

      sendJson(res, 200, { loans, reservations });
      return true;
    }

    // 14. Member Borrow Book
    if (method === 'POST' && pathname === '/api/loans/borrow') {
      const user = getAuthenticatedUser(db, req);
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

      const outcome = withTransaction(db, () => {
        const book = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
        if (!book) {
          return { status: 404, payload: { error: 'Book not found.' } };
        }
        if (book.available_copies <= 0) {
          return {
            status: 409,
            payload: { error: 'No copies are currently available. You can place a reservation instead.' },
          };
        }

        const activeCount = db
          .prepare("SELECT COUNT(*) AS count FROM loans WHERE user_id = ? AND status = 'borrowed'")
          .get(user.id).count;
        if (activeCount >= MAX_ACTIVE_LOANS) {
          return {
            status: 409,
            payload: { error: `You have reached the maximum limit of ${MAX_ACTIVE_LOANS} active loans.` },
          };
        }

        const duplicateLoan = db
          .prepare("SELECT id FROM loans WHERE user_id = ? AND book_id = ? AND status = 'borrowed'")
          .get(user.id, bookId);
        if (duplicateLoan) {
          return { status: 409, payload: { error: 'You already have an active loan for this book.' } };
        }

        const insertRes = db
          .prepare(
            `INSERT INTO loans (book_id, user_id, issued_at, due_at, status)
             VALUES (?, ?, datetime('now'), datetime('now', '+14 days'), 'borrowed')`
          )
          .run(bookId, user.id);

        db.prepare('UPDATE books SET available_copies = available_copies - 1 WHERE id = ?').run(bookId);
        db.prepare(
          "UPDATE reservations SET status = 'fulfilled' WHERE book_id = ? AND user_id = ? AND status = 'waiting'"
        ).run(bookId, user.id);

        logActivity(db, user, 'BOOK_BORROWED', `${user.full_name} borrowed "${book.title}".`);
        const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(insertRes.lastInsertRowid);
        return { status: 201, payload: { loan } };
      });

      sendJson(res, outcome.status, outcome.payload);
      return true;
    }

    // 15. Return Book (member own loan OR admin any loan)
    const returnMatch = pathname.match(/^\/api\/loans\/(\d+)\/return$/);
    if (method === 'POST' && returnMatch) {
      const user = getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const loanId = Number(returnMatch[1]);
      const outcome = withTransaction(db, () => {
        const loan = db
          .prepare(
            `SELECT l.*, b.title, u.full_name AS borrower_name
             FROM loans l
             JOIN books b ON b.id = l.book_id
             JOIN users u ON u.id = l.user_id
             WHERE l.id = ?`
          )
          .get(loanId);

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

        db.prepare(
          `UPDATE loans
           SET status = 'returned', returned_at = datetime('now'), fine_amount = ?, fine_paid = CASE WHEN ? = 0 THEN 1 ELSE 0 END
           WHERE id = ?`
        ).run(computedFine, computedFine, loanId);

        db.prepare('UPDATE books SET available_copies = MIN(total_copies, available_copies + 1) WHERE id = ?').run(
          loan.book_id
        );

        logActivity(
          db,
          user,
          'BOOK_RETURNED',
          `Returned "${loan.title}" (Borrower: ${loan.borrower_name}${computedFine > 0 ? `, Fine: ₹${computedFine.toFixed(2)}` : ''}).`
        );

        const updated = db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
        return { status: 200, payload: { loan: updated } };
      });

      sendJson(res, outcome.status, outcome.payload);
      return true;
    }

    // 16. Renew Loan
    const renewMatch = pathname.match(/^\/api\/loans\/(\d+)\/renew$/);
    if (method === 'POST' && renewMatch) {
      const user = getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }

      const loanId = Number(renewMatch[1]);
      const loan = db
        .prepare('SELECT l.*, b.title FROM loans l JOIN books b ON b.id = l.book_id WHERE l.id = ?')
        .get(loanId);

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

      db.prepare(
        `UPDATE loans SET due_at = datetime(due_at, '+7 days'), renewed_count = renewed_count + 1 WHERE id = ?`
      ).run(loanId);

      logActivity(db, user, 'LOAN_RENEWED', `Extended due date by 7 days for "${loan.title}".`);
      const updated = db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
      sendJson(res, 200, { loan: updated });
      return true;
    }

    // 17. Reservations: Place & Cancel
    if (method === 'POST' && pathname === '/api/reservations') {
      const user = getAuthenticatedUser(db, req);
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
      const book = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
      if (!book) {
        sendJson(res, 404, { error: 'Book not found.' });
        return true;
      }
      if (book.available_copies > 0) {
        sendJson(res, 409, { error: 'Copies are available right now—you can borrow it directly.' });
        return true;
      }

      const existingLoan = db
        .prepare("SELECT id FROM loans WHERE book_id = ? AND user_id = ? AND status = 'borrowed'")
        .get(bookId, user.id);
      if (existingLoan) {
        sendJson(res, 409, { error: 'You already have this book checked out.' });
        return true;
      }

      const existingRes = db
        .prepare("SELECT id FROM reservations WHERE book_id = ? AND user_id = ? AND status = 'waiting'")
        .get(bookId, user.id);
      if (existingRes) {
        sendJson(res, 409, { error: 'You already have an active reservation for this title.' });
        return true;
      }

      const resInsert = db
        .prepare("INSERT INTO reservations (book_id, user_id, status) VALUES (?, ?, 'waiting')")
        .run(bookId, user.id);

      logActivity(db, user, 'BOOK_RESERVED', `${user.full_name} placed a hold on "${book.title}".`);
      const reservation = db.prepare('SELECT * FROM reservations WHERE id = ?').get(resInsert.lastInsertRowid);
      sendJson(res, 201, { reservation });
      return true;
    }

    const resIdMatch = pathname.match(/^\/api\/reservations\/(\d+)$/);
    if (method === 'DELETE' && resIdMatch) {
      const user = getAuthenticatedUser(db, req);
      if (!user) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return true;
      }
      const resId = Number(resIdMatch[1]);
      const reservation = db.prepare('SELECT * FROM reservations WHERE id = ?').get(resId);
      if (!reservation) {
        sendJson(res, 404, { error: 'Reservation not found.' });
        return true;
      }
      if (user.role !== 'admin' && reservation.user_id !== user.id) {
        sendJson(res, 403, { error: 'Not authorized.' });
        return true;
      }
      db.prepare("UPDATE reservations SET status = 'cancelled' WHERE id = ?").run(resId);
      sendJson(res, 200, { ok: true });
      return true;
    }

    // 18. Admin-only routes
    if (pathname.startsWith('/api/admin/')) {
      const user = getAuthenticatedUser(db, req);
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
        const catalogStats = db
          .prepare(
            `SELECT
               COUNT(*) AS total_titles,
               COALESCE(SUM(total_copies), 0) AS total_copies,
               COALESCE(SUM(available_copies), 0) AS available_copies
             FROM books`
          )
          .get();

        const memberCount = db
          .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'member'")
          .get().count;

        const activeLoansRows = db
          .prepare("SELECT id, due_at FROM loans WHERE status = 'borrowed'")
          .all();

        let overdueCount = 0;
        let accruedLiveFines = 0;
        for (const row of activeLoansRows) {
          const info = computeOverdueInfo(row.due_at);
          if (info.isOverdue) {
            overdueCount += 1;
            accruedLiveFines += info.computedFine;
          }
        }

        const recordedUnpaidFines = db
          .prepare("SELECT COALESCE(SUM(fine_amount), 0) AS total FROM loans WHERE status = 'returned' AND fine_paid = 0")
          .get().total;

        const categoryBreakdown = db
          .prepare(
            `SELECT category, COUNT(*) AS titles, SUM(total_copies) AS copies, SUM(available_copies) AS available
             FROM books
             GROUP BY category
             ORDER BY copies DESC`
          )
          .all();

        const recentActivity = db
          .prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 12')
          .all();

        sendJson(res, 200, {
          metrics: {
            total_titles: catalogStats.total_titles,
            total_copies: catalogStats.total_copies,
            available_copies: catalogStats.available_copies,
            checked_out_copies: catalogStats.total_copies - catalogStats.available_copies,
            active_loans: activeLoansRows.length,
            overdue_loans: overdueCount,
            total_members: memberCount,
            unpaid_fines: Number((recordedUnpaidFines + accruedLiveFines).toFixed(2)),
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

        const rows = db
          .prepare(
            `SELECT l.*, b.title AS book_title, b.isbn, b.author,
                    u.full_name AS member_name, u.email AS member_email, u.library_card_id
             FROM loans l
             JOIN books b ON b.id = l.book_id
             JOIN users u ON u.id = l.user_id
             ORDER BY CASE WHEN l.status = 'borrowed' THEN 0 ELSE 1 END, l.issued_at DESC`
          )
          .all();

        const enriched = rows
          .map((loan) => {
            const overdue = computeOverdueInfo(loan.due_at, loan.returned_at);
            const liveFine = loan.status === 'borrowed' ? overdue.computedFine : loan.fine_amount;
            return {
              ...loan,
              is_overdue: loan.status === 'borrowed' ? overdue.isOverdue : loan.fine_amount > 0,
              overdue_days: overdue.overdueDays,
              live_fine: liveFine,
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

        const outcome = withTransaction(db, () => {
          const member = db.prepare('SELECT * FROM users WHERE id = ?').get(memberId);
          if (!member || member.role !== 'member') {
            return { status: 404, payload: { error: 'Member not found.' } };
          }
          if (member.status === 'suspended') {
            return { status: 409, payload: { error: 'Cannot issue books to a suspended member.' } };
          }
          const book = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
          if (!book) {
            return { status: 404, payload: { error: 'Book not found.' } };
          }
          if (book.available_copies <= 0) {
            return { status: 409, payload: { error: 'No available copies left for this title.' } };
          }
          const existing = db
            .prepare("SELECT id FROM loans WHERE user_id = ? AND book_id = ? AND status = 'borrowed'")
            .get(memberId, bookId);
          if (existing) {
            return { status: 409, payload: { error: 'Member already has an active loan for this title.' } };
          }

          const resInsert = db
            .prepare(
              `INSERT INTO loans (book_id, user_id, issued_at, due_at, status)
               VALUES (?, ?, datetime('now'), datetime('now', ?), 'borrowed')`
            )
            .run(bookId, memberId, `+${loanDays} days`);

          db.prepare('UPDATE books SET available_copies = available_copies - 1 WHERE id = ?').run(bookId);
          db.prepare(
            "UPDATE reservations SET status = 'fulfilled' WHERE book_id = ? AND user_id = ? AND status = 'waiting'"
          ).run(bookId, memberId);

          logActivity(
            db,
            user,
            'ADMIN_ISSUE',
            `Issued "${book.title}" to ${member.full_name} (${member.library_card_id}) for ${loanDays} days.`
          );
          const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(resInsert.lastInsertRowid);
          return { status: 201, payload: { loan } };
        });

        sendJson(res, outcome.status, outcome.payload);
        return true;
      }

      // Admin Mark Fine Paid
      const payFineMatch = pathname.match(/^\/api\/admin\/loans\/(\d+)\/pay-fine$/);
      if (method === 'POST' && payFineMatch) {
        const loanId = Number(payFineMatch[1]);
        const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
        if (!loan) {
          sendJson(res, 404, { error: 'Loan record not found.' });
          return true;
        }
        db.prepare('UPDATE loans SET fine_paid = 1 WHERE id = ?').run(loanId);
        logActivity(
          db,
          user,
          'FINE_PAID',
          `Recorded fine payment of ₹${Number(loan.fine_amount).toFixed(2)} for loan #${loanId}.`
        );
        sendJson(res, 200, { ok: true });
        return true;
      }

      // Admin Members List
      if (method === 'GET' && pathname === '/api/admin/members') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const rows = db
          .prepare(
            `SELECT u.id, u.library_card_id, u.full_name, u.email, u.phone, u.department, u.role, u.status, u.created_at,
                    (SELECT COUNT(*) FROM loans l WHERE l.user_id = u.id AND l.status = 'borrowed') AS active_loans,
                    (SELECT COUNT(*) FROM loans l WHERE l.user_id = u.id) AS total_loans,
                    (SELECT COALESCE(SUM(fine_amount), 0) FROM loans l WHERE l.user_id = u.id AND l.status = 'returned' AND l.fine_paid = 0) AS unpaid_fines
             FROM users u
             WHERE u.role = 'member'
             ORDER BY u.created_at DESC`
          )
          .all();

        const activeLoansByUser = new Map();
        const activeBorrowed = db
          .prepare("SELECT user_id, due_at FROM loans WHERE status = 'borrowed'")
          .all();
        for (const loan of activeBorrowed) {
          const { computedFine } = computeOverdueInfo(loan.due_at);
          if (computedFine > 0) {
            activeLoansByUser.set(loan.user_id, (activeLoansByUser.get(loan.user_id) || 0) + computedFine);
          }
        }

        const enrichedRows = rows.map((m) => ({
          ...m,
          unpaid_fines: Number(((m.unpaid_fines || 0) + (activeLoansByUser.get(m.id) || 0)).toFixed(2)),
        }));

        const members = q
          ? enrichedRows.filter((m) =>
              `${m.full_name} ${m.email} ${m.library_card_id} ${m.department}`.toLowerCase().includes(q)
            )
          : enrichedRows;

        sendJson(res, 200, { members });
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

        const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
        if (!target) {
          sendJson(res, 404, { error: 'User not found.' });
          return true;
        }

        db.prepare('UPDATE users SET status = ? WHERE id = ?').run(nextStatus, targetId);
        if (nextStatus === 'suspended') {
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
        }
        logActivity(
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
        const logs = db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 50').all();
        sendJson(res, 200, { logs });
        return true;
      }

      if (method === 'DELETE' && pathname === '/api/admin/activity') {
        db.prepare('DELETE FROM activity_logs').run();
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
