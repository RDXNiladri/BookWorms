const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAppServer } = require('../server');

let server;
let baseUrl;
let tempDir;

async function request(endpoint, options = {}) {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, body, setCookie };
}

function extractCookieValue(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0];
}

describe('BookWorms Library Management API', () => {
  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookworms-test-'));
    const dbPath = path.join(tempDir, 'test.db');
    const app = createAppServer({ dbPath });
    server = app.server;

    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('allows new user sign up and issues a library card ID', async () => {
    const signupRes = await request('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({
        full_name: 'Ada Lovelace',
        email: 'ada@analytical.org',
        department: 'Mathematics',
        phone: '555-0199',
        password: 'Password123!',
      }),
    });

    assert.equal(signupRes.status, 201);
    assert.equal(signupRes.body.user.role, 'member');
    assert.match(signupRes.body.user.library_card_id, /^LIB-\d{4}-\d{4,}$/);
    assert.ok(signupRes.setCookie && signupRes.setCookie.includes('bookworms_sid='));

    const cookie = extractCookieValue(signupRes.setCookie);
    const meRes = await request('/api/auth/me', { headers: { Cookie: cookie } });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user.email, 'ada@analytical.org');

    // Duplicate email rejected
    const dupRes = await request('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({
        full_name: 'Ada Duplicate',
        email: 'ada@analytical.org',
        password: 'Password123!',
      }),
    });
    assert.equal(dupRes.status, 409);
  });

  it('enforces strict separation between Admin Login and User Login', async () => {
    // Member trying Admin Login -> 403
    const memberAsAdmin = await request('/api/auth/admin-login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: 'member@bookworms.edu',
        password: 'Member@123',
      }),
    });
    assert.equal(memberAsAdmin.status, 403);

    // Admin trying User Login -> 403
    const adminAsMember = await request('/api/auth/user-login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: 'admin@bookworms.edu',
        password: 'Admin@123',
      }),
    });
    assert.equal(adminAsMember.status, 403);
  });

  it('blocks member tokens from accessing admin endpoints', async () => {
    const login = await request('/api/auth/user-login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: 'ada@analytical.org',
        password: 'Password123!',
      }),
    });
    assert.equal(login.status, 200);
    const memberCookie = extractCookieValue(login.setCookie);

    const adminDash = await request('/api/admin/dashboard', {
      headers: { Cookie: memberCookie },
    });
    assert.equal(adminDash.status, 403);

    const createBook = await request('/api/books', {
      method: 'POST',
      headers: { Cookie: memberCookie },
      body: JSON.stringify({
        isbn: '978-0000000001',
        title: 'Unauthorized Book',
        author: 'Nobody',
        category: 'Test',
        total_copies: 2,
      }),
    });
    assert.equal(createBook.status, 403);
  });

  it('supports full admin catalog CRUD and member borrow/renew/return flow', async () => {
    const adminLogin = await request('/api/auth/admin-login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: 'admin@bookworms.edu',
        password: 'Admin@123',
      }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookieValue(adminLogin.setCookie);

    // Admin creates a new book
    const createdBook = await request('/api/books', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: JSON.stringify({
        isbn: '978-1492078005',
        title: 'Designing Data-Intensive Applications',
        author: 'Martin Kleppmann',
        category: 'Computer Science',
        published_year: 2017,
        total_copies: 2,
      }),
    });
    assert.equal(createdBook.status, 201);
    const bookId = createdBook.body.book.id;
    assert.equal(createdBook.body.book.available_copies, 2);

    // Member borrows that book
    const memberLogin = await request('/api/auth/user-login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: 'ada@analytical.org',
        password: 'Password123!',
      }),
    });
    const memberCookie = extractCookieValue(memberLogin.setCookie);

    const borrowRes = await request('/api/loans/borrow', {
      method: 'POST',
      headers: { Cookie: memberCookie },
      body: JSON.stringify({ bookId }),
    });
    assert.equal(borrowRes.status, 201);
    const loanId = borrowRes.body.loan.id;

    // Verify available copies decremented
    const bookAfterBorrow = await request(`/api/books/${bookId}`);
    assert.equal(bookAfterBorrow.body.book.available_copies, 1);

    // Renew loan
    const renewRes = await request(`/api/loans/${loanId}/renew`, {
      method: 'POST',
      headers: { Cookie: memberCookie },
      body: '{}',
    });
    assert.equal(renewRes.status, 200);
    assert.equal(renewRes.body.loan.renewed_count, 1);

    // Cannot delete book while active loan exists
    const deleteBlocked = await request(`/api/books/${bookId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(deleteBlocked.status, 409);

    // Return book
    const returnRes = await request(`/api/loans/${loanId}/return`, {
      method: 'POST',
      headers: { Cookie: memberCookie },
      body: '{}',
    });
    assert.equal(returnRes.status, 200);
    assert.equal(returnRes.body.loan.status, 'returned');

    const bookAfterReturn = await request(`/api/books/${bookId}`);
    assert.equal(bookAfterReturn.body.book.available_copies, 2);

    // Now admin can delete the test book
    const deleteOk = await request(`/api/books/${bookId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(deleteOk.status, 200);
  });

  it('prevents suspended members from logging in', async () => {
    const adminLogin = await request('/api/auth/admin-login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'admin@bookworms.edu', password: 'Admin@123' }),
    });
    const adminCookie = extractCookieValue(adminLogin.setCookie);

    const membersRes = await request('/api/admin/members?q=ada@analytical.org', {
      headers: { Cookie: adminCookie },
    });
    assert.equal(membersRes.status, 200);
    const ada = membersRes.body.members[0];
    assert.ok(ada);

    const suspendRes = await request(`/api/admin/members/${ada.id}/status`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie },
      body: JSON.stringify({ status: 'suspended' }),
    });
    assert.equal(suspendRes.status, 200);

    const blockedLogin = await request('/api/auth/user-login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'ada@analytical.org', password: 'Password123!' }),
    });
    assert.equal(blockedLogin.status, 403);
  });

  it('calculates overdue unpaid fines at 50 rupees per week and allows clearing the activity ledger', async () => {
    const memberLogin = await request('/api/auth/user-login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'member@bookworms.edu', password: 'Member@123' }),
    });
    assert.equal(memberLogin.status, 200);
    const memberCookie = extractCookieValue(memberLogin.setCookie);

    // Seeded overdue loan for Julian Mercer is 4 days overdue -> 1 week -> ₹50
    const myLoansRes = await request('/api/loans/my', {
      headers: { Cookie: memberCookie },
    });
    assert.equal(myLoansRes.status, 200);
    const overdueLoan = myLoansRes.body.loans.find((l) => l.is_overdue);
    assert.ok(overdueLoan);
    assert.equal(overdueLoan.live_fine, 50);

    // Member cannot clear activity ledger
    const forbiddenClear = await request('/api/admin/activity', {
      method: 'DELETE',
      headers: { Cookie: memberCookie },
    });
    assert.equal(forbiddenClear.status, 403);

    // Admin sees ₹50 unpaid fine in dashboard & members, and can clear activity ledger
    const adminLogin = await request('/api/auth/admin-login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'admin@bookworms.edu', password: 'Admin@123' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookieValue(adminLogin.setCookie);

    const dashRes = await request('/api/admin/dashboard', {
      headers: { Cookie: adminCookie },
    });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.metrics.unpaid_fines, 50);

    const clearRes = await request('/api/admin/activity', {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(clearRes.status, 200);

    const activityRes = await request('/api/admin/activity', {
      headers: { Cookie: adminCookie },
    });
    assert.equal(activityRes.status, 200);
    assert.equal(activityRes.body.logs.length, 0);
  });
});
