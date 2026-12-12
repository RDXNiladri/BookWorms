/* BookWorms Library Management System — Client Application */

const state = {
  user: null,
  activeTab: 'overview',
  books: [],
  categories: [],
  catalogFilters: { q: '', category: 'all', availability: 'all' },
  myLoans: [],
  myReservations: [],
  unpaidDues: 0,
  myPaymentsData: null,
  adminDashboard: null,
  adminLoans: [],
  adminLoanFilter: { status: 'all', q: '' },
  adminMembers: [],
  adminMemberSearch: '',
  adminActivity: [],
  adminPaymentsData: null,
};

const MEMBER_NAV = [
  { id: 'overview', label: 'Overview', subtitle: 'Your reading activity & upcoming due dates' },
  { id: 'catalog', label: 'Browse Catalog', subtitle: 'Search titles, check availability & borrow' },
  { id: 'loans', label: 'My Bookshelf', subtitle: 'Active loans, renewals, holds & history' },
  { id: 'payments', label: 'Due Payments', subtitle: 'Settle overdue fees online to unlock book borrowing' },
  { id: 'profile', label: 'Library Card & Profile', subtitle: 'Digital card & account preferences' },
];

const ADMIN_NAV = [
  { id: 'admin-dashboard', label: 'Executive Dashboard', subtitle: 'Collection metrics & circulation overview' },
  { id: 'admin-catalog', label: 'Manage Catalog', subtitle: 'Add, edit, and maintain library holdings' },
  { id: 'admin-circulation', label: 'Circulation Desk', subtitle: 'Issue books, process returns & settle fines' },
  { id: 'admin-members', label: 'Member Directory', subtitle: 'Inspect patron accounts & membership status' },
  { id: 'admin-payments', label: 'Due Payments', subtitle: 'Monitor member dues, borrowing locks & payment settlements' },
  { id: 'admin-activity', label: 'Activity Ledger', subtitle: 'Chronological audit trail of library events' },
];

const COVER_TONES = [
  { label: 'Oxford Navy', value: '#1B2E4B' },
  { label: 'Deep Slate', value: '#243B55' },
  { label: 'Forest Sage', value: '#2C4A3E' },
  { label: 'Burgundy', value: '#6A2E35' },
  { label: 'Mahogany', value: '#7C3F23' },
  { label: 'Teal', value: '#1F4E5F' },
  { label: 'Charcoal', value: '#3B3B48' },
];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(isoString) {
  if (!isoString) return '—';
  const normalized = isoString.includes('T') ? isoString : `${isoString.replace(' ', 'T')}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return isoString;
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatDateTime(isoString) {
  if (!isoString) return '—';
  const normalized = isoString.includes('T') ? isoString : `${isoString.replace(' ', 'T')}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return isoString;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function daysRemainingLabel(dueIso) {
  const normalized = dueIso.includes('T') ? dueIso : `${dueIso.replace(' ', 'T')}Z`;
  const diffDays = Math.ceil((Date.parse(normalized) - Date.now()) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return `${Math.abs(diffDays)}d overdue`;
  if (diffDays === 0) return 'Due today';
  return `${diffDays}d left`;
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4000);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function openModal(title, htmlContent, wide = false) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = htmlContent;
  document.getElementById('modal-dialog').classList.toggle('modal-dialog-rzp', Boolean(wide));
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-dialog').classList.remove('modal-dialog-rzp');
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.getElementById('modal-body').innerHTML = '';
}

function setAuthAlert(message, type = 'error') {
  const el = document.getElementById('auth-alert');
  if (!message) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.className = `alert ${type === 'success' ? 'alert-success' : 'alert-error'}`;
  el.textContent = message;
  el.classList.remove('hidden');
}

function switchAuthTab(tabName) {
  setAuthAlert('');
  document.querySelectorAll('.auth-tab').forEach((btn) => {
    const active = btn.dataset.authTab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.getElementById('user-login-form').classList.toggle('hidden', tabName !== 'user-login');
  document.getElementById('admin-login-form').classList.toggle('hidden', tabName !== 'admin-login');
  document.getElementById('signup-form').classList.toggle('hidden', tabName !== 'signup');
}

function getInitials(name) {
  return String(name || 'U')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('');
}

function enterAuthenticatedApp(user) {
  state.user = user;
  document.getElementById('auth-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');

  const isAdmin = user.role === 'admin';
  document.getElementById('sidebar-portal-badge').textContent = isAdmin ? 'Administrator Desk' : 'Member Portal';
  document.getElementById('sidebar-user-avatar').textContent = getInitials(user.full_name);
  document.getElementById('sidebar-user-name').textContent = user.full_name;
  document.getElementById('sidebar-user-card-id').textContent = user.library_card_id;

  const pill = document.getElementById('topbar-role-pill');
  pill.textContent = isAdmin ? 'Admin' : 'Member';
  pill.className = `role-chip ${isAdmin ? 'role-chip-admin' : 'role-chip-member'}`;

  state.activeTab = isAdmin ? 'admin-dashboard' : 'overview';
  renderSidebarNav();
  loadActiveTab();
}

function exitToAuthPortal() {
  state.user = null;
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('app-view').classList.add('hidden');
  document.getElementById('auth-view').classList.remove('hidden');
  switchAuthTab('user-login');
  loadPublicSummary();
}

function renderSidebarNav() {
  const navItems = state.user.role === 'admin' ? ADMIN_NAV : MEMBER_NAV;
  const navEl = document.getElementById('sidebar-nav');
  navEl.innerHTML = navItems
    .map(
      (item) => `
      <button type="button" class="nav-item ${state.activeTab === item.id ? 'active' : ''}" data-nav-id="${item.id}">
        <span>${escapeHtml(item.label)}</span>
      </button>
    `
    )
    .join('');

  navEl.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.navId;
      document.getElementById('sidebar').classList.remove('open');
      renderSidebarNav();
      loadActiveTab();
    });
  });

  const activeDef = navItems.find((n) => n.id === state.activeTab) || navItems[0];
  document.getElementById('page-title').textContent = activeDef.label;
  document.getElementById('page-subtitle').textContent = activeDef.subtitle;
}

async function loadActiveTab() {
  const container = document.getElementById('view-content');
  container.innerHTML = '<div class="panel">Loading workspace...</div>';

  try {
    if (state.user.role === 'admin') {
      if (state.activeTab === 'admin-dashboard') await renderAdminDashboard();
      else if (state.activeTab === 'admin-catalog') await renderAdminCatalog();
      else if (state.activeTab === 'admin-circulation') await renderAdminCirculation();
      else if (state.activeTab === 'admin-members') await renderAdminMembers();
      else if (state.activeTab === 'admin-payments') await renderAdminPayments();
      else if (state.activeTab === 'admin-activity') await renderAdminActivity();
    } else {
      if (state.activeTab === 'overview') await renderMemberOverview();
      else if (state.activeTab === 'catalog') await renderMemberCatalog();
      else if (state.activeTab === 'loans') await renderMemberLoans();
      else if (state.activeTab === 'payments') await renderMemberPayments();
      else if (state.activeTab === 'profile') renderMemberProfile();
    }
  } catch (err) {
    container.innerHTML = `<div class="alert alert-error">${escapeHtml(err.message)}</div>`;
  }
}

/* ==================== MEMBER PORTAL VIEWS ==================== */

async function renderMemberOverview() {
  const [loansData, booksData] = await Promise.all([api('/api/loans/my'), api('/api/books')]);
  state.myLoans = loansData.loans;
  state.myReservations = loansData.reservations;
  state.unpaidDues = Number(loansData.unpaid_dues || 0);
  state.books = booksData.books;
  state.categories = booksData.categories;

  const activeLoans = state.myLoans.filter((l) => l.status === 'borrowed');
  const overdueLoans = activeLoans.filter((l) => l.is_overdue);
  const returnedLoans = state.myLoans.filter((l) => l.status === 'returned');
  const totalFines = state.unpaidDues;

  const container = document.getElementById('view-content');
  container.innerHTML = `
    ${
      totalFines > 0
        ? `<div class="alert alert-error" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <span><strong>Borrowing Locked:</strong> You have <strong>₹${totalFines.toFixed(2)}</strong> in unpaid overdue dues. Pay your dues to borrow further books.</span>
            <button type="button" class="btn btn-primary btn-sm" id="overview-goto-payments-btn">Pay Dues Now &rarr;</button>
          </div>`
        : ''
    }
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Active Loans</div>
        <div class="kpi-value">${activeLoans.length} <span style="font-size:1rem;font-weight:500;color:var(--text-muted)">/ 5</span></div>
        <div class="kpi-meta">14-day standard borrowing window</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Overdue Items</div>
        <div class="kpi-value ${overdueLoans.length > 0 ? 'kpi-value-danger' : 'kpi-value-sage'}">${overdueLoans.length}</div>
        <div class="kpi-meta">${overdueLoans.length > 0 ? 'Please return or settle dues' : 'All loans in good standing'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Active Holds</div>
        <div class="kpi-value">${state.myReservations.length}</div>
        <div class="kpi-meta">Reserved out-of-stock titles</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Unpaid Dues</div>
        <div class="kpi-value ${totalFines > 0 ? 'kpi-value-danger' : 'kpi-value-sage'}">₹${totalFines.toFixed(2)}</div>
        <div class="kpi-meta">${totalFines > 0 ? 'Borrowing locked until paid' : `${returnedLoans.length} completed loans in history`}</div>
      </div>
    </div>

    <div class="grid-2">
      <section class="panel">
        <div class="panel-header">
          <h3>Currently Borrowed</h3>
          <button type="button" class="btn btn-outline btn-sm" id="goto-loans-btn">Manage Bookshelf</button>
        </div>
        ${
          activeLoans.length === 0
            ? '<div class="empty-state">You have no books checked out right now. Explore the catalog to borrow your next read!</div>'
            : `<div class="activity-list">
                ${activeLoans
                  .map(
                    (loan) => `
                  <div class="activity-item ${loan.is_overdue ? 'activity-item-admin' : ''}">
                    <div>
                      <strong>${escapeHtml(loan.title)}</strong>
                      <div style="font-size:0.82rem;color:var(--text-secondary)">
                        Due ${formatDate(loan.due_at)} &bull;
                        <span class="status-badge ${loan.is_overdue ? 'status-overdue' : 'status-borrowed'}">${escapeHtml(daysRemainingLabel(loan.due_at))}</span>
                      </div>
                    </div>
                    <div class="table-actions">
                      <button type="button" class="btn btn-sage btn-xs" data-return-loan="${loan.id}">Return</button>
                    </div>
                  </div>
                `
                  )
                  .join('')}
              </div>`
        }
      </section>

      <section class="panel">
        <div class="panel-header">
          <h3>Featured Available Titles</h3>
          <button type="button" class="btn btn-primary btn-sm" id="goto-catalog-btn">Browse All (${state.books.length})</button>
        </div>
        <div class="activity-list">
          ${state.books
            .filter((b) => b.available_copies > 0)
            .slice(0, 4)
            .map(
              (b) => `
            <div class="activity-item">
              <div>
                <strong>${escapeHtml(b.title)}</strong>
                <div style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(b.author)} &bull; ${escapeHtml(b.category)}</div>
              </div>
              <button type="button" class="btn btn-outline btn-xs" data-view-book="${b.id}">Inspect</button>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    </div>
  `;

  document.getElementById('overview-goto-payments-btn')?.addEventListener('click', () => {
    state.activeTab = 'payments';
    renderSidebarNav();
    loadActiveTab();
  });

  document.getElementById('goto-loans-btn')?.addEventListener('click', () => {
    state.activeTab = 'loans';
    renderSidebarNav();
    loadActiveTab();
  });

  document.getElementById('goto-catalog-btn')?.addEventListener('click', () => {
    state.activeTab = 'catalog';
    renderSidebarNav();
    loadActiveTab();
  });

  container.querySelectorAll('[data-return-loan]').forEach((btn) => {
    btn.addEventListener('click', () => handleReturnLoan(Number(btn.dataset.returnLoan)));
  });

  container.querySelectorAll('[data-view-book]').forEach((btn) => {
    btn.addEventListener('click', () => openBookDetailModal(Number(btn.dataset.viewBook)));
  });
}

async function renderMemberCatalog() {
  const params = new URLSearchParams();
  if (state.catalogFilters.q) params.set('q', state.catalogFilters.q);
  if (state.catalogFilters.category !== 'all') params.set('category', state.catalogFilters.category);
  if (state.catalogFilters.availability !== 'all') params.set('availability', state.catalogFilters.availability);

  const [data, loansData] = await Promise.all([
    api(`/api/books?${params.toString()}`),
    api('/api/loans/my'),
  ]);
  state.books = data.books;
  state.categories = data.categories;
  state.unpaidDues = Number(loansData.unpaid_dues || 0);

  const container = document.getElementById('view-content');
  container.innerHTML = `
    ${
      state.unpaidDues > 0
        ? `<div class="alert alert-error" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <span><strong>Borrowing Locked:</strong> You owe <strong>₹${state.unpaidDues.toFixed(2)}</strong> in overdue dues. Settle your dues to borrow books.</span>
            <button type="button" class="btn btn-primary btn-sm" id="catalog-pay-dues-btn">Go to Due Payments &rarr;</button>
          </div>`
        : ''
    }
    <div class="panel">
      <div class="toolbar" style="margin-bottom:0">
        <div class="search-controls">
          <input
            type="search"
            id="catalog-search-input"
            class="search-input"
            placeholder="Search by title, author, ISBN, or subject..."
            value="${escapeHtml(state.catalogFilters.q)}"
          />
          <select id="catalog-category-select" class="filter-select">
            <option value="all">All Categories</option>
            ${state.categories
              .map(
                (cat) =>
                  `<option value="${escapeHtml(cat)}" ${
                    state.catalogFilters.category === cat ? 'selected' : ''
                  }>${escapeHtml(cat)}</option>`
              )
              .join('')}
          </select>
          <select id="catalog-avail-select" class="filter-select">
            <option value="all" ${state.catalogFilters.availability === 'all' ? 'selected' : ''}>All Statuses</option>
            <option value="available" ${state.catalogFilters.availability === 'available' ? 'selected' : ''}>Available Now</option>
            <option value="checked_out" ${state.catalogFilters.availability === 'checked_out' ? 'selected' : ''}>Checked Out</option>
          </select>
        </div>
        <span style="font-size:0.86rem;color:var(--text-secondary)">Showing <strong>${state.books.length}</strong> titles</span>
      </div>
    </div>

    ${
      state.books.length === 0
        ? '<div class="panel empty-state">No books matched your search criteria. Try clearing filters.</div>'
        : `<div class="books-grid">
            ${state.books
              .map(
                (book) => `
              <article class="book-card">
                <div class="book-cover-banner" style="background: ${escapeHtml(book.cover_tone || '#1B2E4B')}">
                  <span class="book-cover-category">${escapeHtml(book.category)}</span>
                  <h4 class="book-cover-title">${escapeHtml(book.title)}</h4>
                </div>
                <div class="book-card-body">
                  <div class="book-author">${escapeHtml(book.author)}</div>
                  <div class="book-meta-row">
                    <span>Shelf <code>${escapeHtml(book.shelf_location || 'Main')}</code></span>
                    <span class="status-badge ${book.available_copies > 0 ? 'status-available' : 'status-overdue'}">
                      ${book.available_copies > 0 ? `${book.available_copies} of ${book.total_copies} available` : 'All copies out'}
                    </span>
                  </div>
                  <p class="book-desc">${escapeHtml(book.description || 'No description provided.')}</p>
                  <div class="book-card-actions">
                    <button type="button" class="btn btn-outline btn-sm" style="flex:1" data-view-book="${book.id}">Details</button>
                    ${
                      book.available_copies > 0
                        ? state.unpaidDues > 0
                          ? `<button type="button" class="btn btn-brass btn-sm" style="flex:1" data-pay-dues-shortcut>Pay Dues</button>`
                          : `<button type="button" class="btn btn-primary btn-sm" style="flex:1" data-borrow-book="${book.id}">Borrow</button>`
                        : `<button type="button" class="btn btn-brass btn-sm" style="flex:1" data-reserve-book="${book.id}">Reserve</button>`
                    }
                  </div>
                </div>
              </article>
            `
              )
              .join('')}
          </div>`
    }
  `;

  document.getElementById('catalog-pay-dues-btn')?.addEventListener('click', () => {
    state.activeTab = 'payments';
    renderSidebarNav();
    loadActiveTab();
  });

  container.querySelectorAll('[data-pay-dues-shortcut]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = 'payments';
      renderSidebarNav();
      loadActiveTab();
    });
  });

  const searchInput = document.getElementById('catalog-search-input');
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.catalogFilters.q = searchInput.value.trim();
      renderMemberCatalog();
    }, 220);
  });

  document.getElementById('catalog-category-select').addEventListener('change', (e) => {
    state.catalogFilters.category = e.target.value;
    renderMemberCatalog();
  });

  document.getElementById('catalog-avail-select').addEventListener('change', (e) => {
    state.catalogFilters.availability = e.target.value;
    renderMemberCatalog();
  });

  container.querySelectorAll('[data-view-book]').forEach((btn) => {
    btn.addEventListener('click', () => openBookDetailModal(Number(btn.dataset.viewBook)));
  });

  container.querySelectorAll('[data-borrow-book]').forEach((btn) => {
    btn.addEventListener('click', () => handleBorrowBook(Number(btn.dataset.borrowBook)));
  });

  container.querySelectorAll('[data-reserve-book]').forEach((btn) => {
    btn.addEventListener('click', () => handleReserveBook(Number(btn.dataset.reserveBook)));
  });
}

async function openBookDetailModal(bookId) {
  try {
    const data = await api(`/api/books/${bookId}`);
    const b = data.book;
    const isGuest = !state.user;
    const isMember = state.user && state.user.role === 'member';

    let actionBlock = '';
    if (isGuest) {
      actionBlock = `<p style="font-size:0.88rem;color:var(--text-secondary)">Sign in with a Member account to borrow or reserve this book.</p>`;
    } else if (isMember) {
      if (data.userHasBorrowed) {
        actionBlock = `<span class="status-badge status-borrowed">You currently have this title checked out</span>`;
      } else if (b.available_copies > 0) {
        if (state.unpaidDues > 0) {
          actionBlock = `<button type="button" class="btn btn-brass" id="modal-pay-dues-btn">Pay ₹${state.unpaidDues.toFixed(2)} Dues to Borrow</button>`;
        } else {
          actionBlock = `<button type="button" class="btn btn-primary" id="modal-borrow-btn">Borrow for 14 Days</button>`;
        }
      } else if (data.userHasReserved) {
        actionBlock = `<span class="status-badge status-warning">You have an active reservation on this title</span>`;
      } else {
        actionBlock = `<button type="button" class="btn btn-brass" id="modal-reserve-btn">Place Hold Reservation</button>`;
      }
    }

    openModal(
      b.title,
      `
      <div style="display:flex;flex-direction:column;gap:14px">
        <div class="book-cover-banner" style="background:${escapeHtml(b.cover_tone || '#1B2E4B')};border-radius:var(--radius-md)">
          <span class="book-cover-category">${escapeHtml(b.category)}</span>
          <h4 class="book-cover-title" style="font-size:1.35rem">${escapeHtml(b.title)}</h4>
          <span style="font-size:0.88rem;color:rgba(255,255,255,0.88);margin-top:6px">by ${escapeHtml(b.author)}</span>
        </div>

        <p style="color:var(--text-secondary);line-height:1.6">${escapeHtml(b.description || 'No synopsis available.')}</p>

        <div class="form-grid-2" style="background:var(--bg-muted);padding:14px;border-radius:var(--radius-sm);font-size:0.88rem">
          <div><strong>ISBN:</strong> <code>${escapeHtml(b.isbn)}</code></div>
          <div><strong>Shelf:</strong> <code>${escapeHtml(b.shelf_location || 'General')}</code></div>
          <div><strong>Publisher:</strong> ${escapeHtml(b.publisher || '—')} (${b.published_year || '—'})</div>
          <div><strong>Copies:</strong> ${b.available_copies} available / ${b.total_copies} total</div>
          <div><strong>Hold Queue:</strong> ${data.waitlistCount} waiting</div>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:10px;padding-top:6px">
          ${actionBlock}
          <button type="button" class="btn btn-outline" id="modal-dismiss-btn">Close</button>
        </div>
      </div>
      `
    );

    document.getElementById('modal-dismiss-btn')?.addEventListener('click', closeModal);
    document.getElementById('modal-borrow-btn')?.addEventListener('click', async () => {
      await handleBorrowBook(b.id);
      closeModal();
    });
    document.getElementById('modal-pay-dues-btn')?.addEventListener('click', () => {
      closeModal();
      state.activeTab = 'payments';
      renderSidebarNav();
      loadActiveTab();
    });
    document.getElementById('modal-reserve-btn')?.addEventListener('click', async () => {
      await handleReserveBook(b.id);
      closeModal();
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleBorrowBook(bookId) {
  try {
    await api('/api/loans/borrow', {
      method: 'POST',
      body: JSON.stringify({ bookId }),
    });
    showToast('Book checked out for 14 days!', 'success');
    await loadActiveTab();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleReserveBook(bookId) {
  try {
    await api('/api/reservations', {
      method: 'POST',
      body: JSON.stringify({ bookId }),
    });
    showToast('Hold reservation placed!', 'success');
    await loadActiveTab();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleReturnLoan(loanId) {
  try {
    const res = await api(`/api/loans/${loanId}/return`, { method: 'POST', body: '{}' });
    const fine = Number(res.loan?.fine_amount || 0);
    showToast(
      fine > 0
        ? `Book returned. Overdue fine recorded: ₹${fine.toFixed(2)}.`
        : 'Book returned successfully!',
      'success'
    );
    await loadActiveTab();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleRenewLoan(loanId) {
  try {
    await api(`/api/loans/${loanId}/renew`, { method: 'POST', body: '{}' });
    showToast('Loan extended by 7 days.', 'success');
    await loadActiveTab();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function renderMemberLoans() {
  const data = await api('/api/loans/my');
  state.myLoans = data.loans;
  state.myReservations = data.reservations;
  state.unpaidDues = Number(data.unpaid_dues || 0);

  const activeLoans = state.myLoans.filter((l) => l.status === 'borrowed');
  const pastLoans = state.myLoans.filter((l) => l.status === 'returned');

  const container = document.getElementById('view-content');
  container.innerHTML = `
    ${
      state.unpaidDues > 0
        ? `<div class="alert alert-error" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <span><strong>Unpaid Dues (₹${state.unpaidDues.toFixed(2)}):</strong> Borrowing further books is disabled until your dues are cleared.</span>
            <button type="button" class="btn btn-primary btn-sm" id="loans-pay-dues-btn">Pay Dues Now &rarr;</button>
          </div>`
        : ''
    }
    <section class="panel">
      <div class="panel-header">
        <h3>Active Borrowed Books (${activeLoans.length})</h3>
      </div>
      ${
        activeLoans.length === 0
          ? '<div class="empty-state">No active loans. Visit Browse Catalog to borrow a book.</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Title &amp; Author</th>
                    <th>Borrowed</th>
                    <th>Due Date</th>
                    <th>Status</th>
                    <th>Est. Fine</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${activeLoans
                    .map(
                      (l) => `
                    <tr>
                      <td>
                        <strong>${escapeHtml(l.title)}</strong>
                        <div style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(l.author)} &bull; <code>${escapeHtml(l.shelf_location)}</code></div>
                      </td>
                      <td>${formatDate(l.issued_at)}</td>
                      <td>${formatDate(l.due_at)}</td>
                      <td>
                        <span class="status-badge ${l.is_overdue ? 'status-overdue' : 'status-borrowed'}">
                          ${escapeHtml(daysRemainingLabel(l.due_at))}
                        </span>
                      </td>
                      <td>${
                        l.unpaid_due > 0
                          ? `<strong style="color:var(--crimson-700)">₹${Number(l.unpaid_due).toFixed(2)}</strong>`
                          : l.live_fine > 0
                          ? `<span class="status-badge status-available">₹${Number(l.live_fine).toFixed(2)} (Paid)</span>`
                          : '₹0.00'
                      }</td>
                      <td>
                        <div class="table-actions">
                          <button type="button" class="btn btn-sage btn-xs" data-return-loan="${l.id}">Return</button>
                          <button type="button" class="btn btn-outline btn-xs" data-renew-loan="${l.id}" ${l.is_overdue || l.renewed_count >= 2 ? 'disabled' : ''}>
                            Renew (+7d)
                          </button>
                        </div>
                      </td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </section>

    <section class="panel">
      <div class="panel-header">
        <h3>Active Reservations / Holds (${state.myReservations.length})</h3>
      </div>
      ${
        state.myReservations.length === 0
          ? '<div class="empty-state">No active hold reservations.</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Book</th>
                    <th>Reserved On</th>
                    <th>Availability</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.myReservations
                    .map(
                      (r) => `
                    <tr>
                      <td><strong>${escapeHtml(r.title)}</strong><div style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(r.author)}</div></td>
                      <td>${formatDate(r.created_at)}</td>
                      <td>
                        <span class="status-badge ${r.available_copies > 0 ? 'status-available' : 'status-neutral'}">
                          ${r.available_copies > 0 ? 'Copy Available!' : 'Waiting on return'}
                        </span>
                      </td>
                      <td>
                        <button type="button" class="btn btn-outline btn-xs" data-cancel-res="${r.id}">Cancel Hold</button>
                      </td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </section>

    <section class="panel">
      <div class="panel-header">
        <h3>Borrowing History (${pastLoans.length})</h3>
      </div>
      ${
        pastLoans.length === 0
          ? '<div class="empty-state">No completed loans yet.</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Book</th>
                    <th>Borrowed</th>
                    <th>Returned</th>
                    <th>Fine</th>
                  </tr>
                </thead>
                <tbody>
                  ${pastLoans
                    .map(
                      (l) => `
                    <tr>
                      <td><strong>${escapeHtml(l.title)}</strong></td>
                      <td>${formatDate(l.issued_at)}</td>
                      <td>${formatDate(l.returned_at)}</td>
                      <td>
                        ${
                          l.fine_amount > 0
                            ? `<span class="status-badge ${l.unpaid_due === 0 ? 'status-available' : 'status-overdue'}">₹${Number(l.fine_amount).toFixed(2)} ${l.unpaid_due === 0 ? '(Paid)' : '(Unpaid)'}</span>`
                            : '<span class="status-badge status-neutral">None</span>'
                        }
                      </td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </section>
  `;

  document.getElementById('loans-pay-dues-btn')?.addEventListener('click', () => {
    state.activeTab = 'payments';
    renderSidebarNav();
    loadActiveTab();
  });

  container.querySelectorAll('[data-return-loan]').forEach((btn) => {
    btn.addEventListener('click', () => handleReturnLoan(Number(btn.dataset.returnLoan)));
  });

  container.querySelectorAll('[data-renew-loan]').forEach((btn) => {
    btn.addEventListener('click', () => handleRenewLoan(Number(btn.dataset.renewLoan)));
  });

  container.querySelectorAll('[data-cancel-res]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/reservations/${btn.dataset.cancelRes}`, { method: 'DELETE' });
        showToast('Reservation cancelled.', 'success');
        renderMemberLoans();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function openBookWormsCheckout({
  amountInr,
  memberName,
  memberEmail,
  cardId,
  loanIds = [],
  userId = null,
  onSuccess,
}) {
  let activeMethod = 'card';

  const methodTitles = {
    card: 'Pay using Credit / Debit Card',
    upi: 'Pay using UPI / QR',
    netbanking: 'Pay using Netbanking',
    wallet: 'Pay using Wallet',
  };

  openModal(
    'Razorpay Checkout — BookWorms Library',
    `
    <div id="bw-checkout-root" class="rzp-shell">
      <aside class="rzp-sidebar">
        <div class="rzp-brand-row">
          <div class="rzp-brand-logo">BW</div>
          <div>
            <div class="rzp-merchant-name">BookWorms Library</div>
            <span class="rzp-trusted-badge">Razorpay Trusted Business</span>
          </div>
        </div>

        <div class="rzp-summary-card">
          <div class="rzp-summary-label">Total Payable</div>
          <div class="rzp-summary-amount">₹${Number(amountInr).toFixed(2)}</div>
          <div class="rzp-summary-user">
            ${escapeHtml(memberName || 'Library Member')}<br/>
            ${escapeHtml(cardId || '')}${memberEmail ? ` &bull; ${escapeHtml(memberEmail)}` : ''}
          </div>
        </div>

        <div class="rzp-nav" role="tablist" aria-label="Payment Options">
          <button type="button" class="rzp-nav-btn active" data-pay-method="card">
            <strong>Card</strong>
            <span>Visa, MasterCard, RuPay</span>
          </button>
          <button type="button" class="rzp-nav-btn" data-pay-method="upi">
            <strong>UPI / QR</strong>
            <span>GPay, PhonePe, Paytm, BHIM</span>
          </button>
          <button type="button" class="rzp-nav-btn" data-pay-method="netbanking">
            <strong>Netbanking</strong>
            <span>All Indian banks</span>
          </button>
          <button type="button" class="rzp-nav-btn" data-pay-method="wallet">
            <strong>Wallet</strong>
            <span>Amazon Pay, Mobikwik &amp; more</span>
          </button>
        </div>
      </aside>

      <div class="rzp-main">
        <form id="bw-checkout-form">
          <div id="rzp-panel-title" class="rzp-panel-title">Pay using Credit / Debit Card</div>

          <div id="method-panel-card">
            <div class="form-group">
              <label for="chk-card-number">Card Number</label>
              <input
                id="chk-card-number"
                type="text"
                inputmode="numeric"
                maxlength="19"
                placeholder="4532 8910 2345 6789"
                autocomplete="cc-number"
                required
              />
            </div>
            <div class="form-grid-2">
              <div class="form-group">
                <label for="chk-card-expiry">Expiry (MM/YY)</label>
                <input
                  id="chk-card-expiry"
                  type="text"
                  inputmode="numeric"
                  maxlength="5"
                  placeholder="08/29"
                  autocomplete="cc-exp"
                  required
                />
              </div>
              <div class="form-group">
                <label for="chk-card-cvv">CVV</label>
                <input
                  id="chk-card-cvv"
                  type="password"
                  inputmode="numeric"
                  maxlength="4"
                  placeholder="123"
                  autocomplete="cc-csc"
                  required
                />
              </div>
            </div>
            <div class="form-group">
              <label for="chk-card-name">Cardholder's Name</label>
              <input
                id="chk-card-name"
                type="text"
                value="${escapeHtml(memberName || '')}"
                placeholder="Name on card"
                autocomplete="cc-name"
                required
              />
            </div>
          </div>

          <div id="method-panel-upi" class="hidden">
            <div class="checkout-upi-apps">
              <button type="button" class="checkout-app-chip active" data-upi-suffix="@okicici">Google Pay</button>
              <button type="button" class="checkout-app-chip" data-upi-suffix="@ybl">PhonePe</button>
              <button type="button" class="checkout-app-chip" data-upi-suffix="@paytm">Paytm</button>
              <button type="button" class="checkout-app-chip" data-upi-suffix="@upi">BHIM UPI</button>
            </div>
            <div class="form-group">
              <label for="chk-upi-id">UPI ID / VPA</label>
              <input
                id="chk-upi-id"
                type="text"
                placeholder="username@okicici"
              />
            </div>
          </div>

          <div id="method-panel-netbanking" class="hidden">
            <div class="form-group">
              <label for="chk-bank-select">Select Bank</label>
              <select id="chk-bank-select">
                <option value="State Bank of India">State Bank of India (SBI)</option>
                <option value="HDFC Bank">HDFC Bank</option>
                <option value="ICICI Bank">ICICI Bank</option>
                <option value="Axis Bank">Axis Bank</option>
                <option value="Kotak Mahindra Bank">Kotak Mahindra Bank</option>
                <option value="Punjab National Bank">Punjab National Bank</option>
              </select>
            </div>
          </div>

          <div id="method-panel-wallet" class="hidden">
            <div class="form-group">
              <label for="chk-wallet-select">Select Wallet</label>
              <select id="chk-wallet-select">
                <option value="Amazon Pay">Amazon Pay</option>
                <option value="PhonePe Wallet">PhonePe Wallet</option>
                <option value="Mobikwik">Mobikwik</option>
                <option value="Freecharge">Freecharge</option>
              </select>
            </div>
          </div>

          <div id="chk-error" class="alert alert-error hidden" style="margin-bottom:12px"></div>

          <button type="submit" class="btn rzp-pay-btn btn-block" id="chk-submit-btn">
            Pay ₹${Number(amountInr).toFixed(2)}
          </button>

          <div class="rzp-footer">
            <span>256-bit TLS Encrypted</span>
            <span class="rzp-brand-mark">Secured by Razorpay</span>
          </div>
        </form>
      </div>
    </div>
    `,
    true
  );

  const root = document.getElementById('bw-checkout-root');
  const mainPane = root.querySelector('.rzp-main');
  const form = document.getElementById('bw-checkout-form');
  const panelTitle = document.getElementById('rzp-panel-title');
  const errorBox = document.getElementById('chk-error');
  const cardInput = document.getElementById('chk-card-number');
  const expInput = document.getElementById('chk-card-expiry');
  const cvvInput = document.getElementById('chk-card-cvv');
  const cardNameInput = document.getElementById('chk-card-name');
  const upiInput = document.getElementById('chk-upi-id');
  const bankSelect = document.getElementById('chk-bank-select');
  const walletSelect = document.getElementById('chk-wallet-select');

  cardInput.addEventListener('input', () => {
    const digits = cardInput.value.replace(/\D/g, '').slice(0, 16);
    cardInput.value = digits.replace(/(\d{4})(?=\d)/g, '$1 ');
  });

  expInput.addEventListener('input', () => {
    const digits = expInput.value.replace(/\D/g, '').slice(0, 4);
    expInput.value = digits.length > 2 ? `${digits.slice(0, 2)}/${digits.slice(2)}` : digits;
  });

  cvvInput.addEventListener('input', () => {
    cvvInput.value = cvvInput.value.replace(/\D/g, '').slice(0, 4);
  });

  const setMethodRequired = (method) => {
    cardInput.required = method === 'card';
    cardNameInput.required = method === 'card';
    expInput.required = method === 'card';
    cvvInput.required = method === 'card';
    upiInput.required = method === 'upi';
  };

  root.querySelectorAll('[data-pay-method]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeMethod = btn.dataset.payMethod;
      errorBox.classList.add('hidden');
      root.querySelectorAll('[data-pay-method]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      panelTitle.textContent = methodTitles[activeMethod] || 'Complete Payment';
      document.getElementById('method-panel-card').classList.toggle('hidden', activeMethod !== 'card');
      document.getElementById('method-panel-upi').classList.toggle('hidden', activeMethod !== 'upi');
      document.getElementById('method-panel-netbanking').classList.toggle('hidden', activeMethod !== 'netbanking');
      document.getElementById('method-panel-wallet').classList.toggle('hidden', activeMethod !== 'wallet');
      setMethodRequired(activeMethod);
    });
  });

  root.querySelectorAll('[data-upi-suffix]').forEach((chip) => {
    chip.addEventListener('click', () => {
      root.querySelectorAll('[data-upi-suffix]').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      const handleBase = (upiInput.value.split('@')[0] || (memberName || 'reader').toLowerCase().replace(/[^a-z0-9]/g, '')).slice(0, 20) || 'reader';
      upiInput.value = `${handleBase}${chip.dataset.upiSuffix}`;
    });
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorBox.classList.add('hidden');

    let summary = '';
    if (activeMethod === 'card') {
      const digits = cardInput.value.replace(/\D/g, '');
      const exp = expInput.value.trim();
      const cvv = cvvInput.value.trim();
      if (digits.length < 12) {
        errorBox.textContent = 'Please enter a valid card number (at least 12 digits).';
        errorBox.classList.remove('hidden');
        return;
      }
      if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(exp)) {
        errorBox.textContent = 'Please enter expiry in MM/YY format.';
        errorBox.classList.remove('hidden');
        return;
      }
      if (cvv.length < 3) {
        errorBox.textContent = 'Please enter a valid 3 or 4 digit CVV.';
        errorBox.classList.remove('hidden');
        return;
      }
      summary = `Card ending ${digits.slice(-4)}`;
    } else if (activeMethod === 'upi') {
      const upiId = upiInput.value.trim();
      if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(upiId)) {
        errorBox.textContent = 'Please enter a valid UPI ID (e.g. name@okicici).';
        errorBox.classList.remove('hidden');
        return;
      }
      summary = upiId;
    } else if (activeMethod === 'netbanking') {
      summary = bankSelect.value;
    } else {
      summary = walletSelect.value;
    }

    mainPane.innerHTML = `
      <div class="checkout-processing">
        <div class="checkout-spinner"></div>
        <h4 style="margin-bottom:6px;color:#072654">Authorizing Payment of ₹${Number(amountInr).toFixed(2)}</h4>
        <p style="font-size:0.86rem;color:var(--text-secondary)">Verifying transaction via Razorpay &amp; updating your library card...</p>
      </div>
    `;

    try {
      await new Promise((resolve) => setTimeout(resolve, 800));
      const payload = {
        method: activeMethod,
        paymentSummary: summary,
      };
      if (Array.isArray(loanIds) && loanIds.length > 0) {
        payload.loanIds = loanIds;
      }
      if (userId) {
        payload.userId = userId;
      }

      const res = await api('/api/payments/process', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      const p = res.payment;
      mainPane.innerHTML = `
        <div class="checkout-receipt" style="padding:10px 4px">
          <div class="checkout-check-badge">&#10003;</div>
          <h4 style="font-size:1.2rem;color:var(--sage-700);margin-bottom:4px">Payment Successful</h4>
          <p style="font-size:0.86rem;color:var(--text-secondary)">
            Your dues are settled and borrowing is now unlocked.
          </p>
          <div class="checkout-receipt-grid">
            <div class="checkout-receipt-row">
              <span>Amount Paid</span>
              <strong>₹${Number(res.settled_amount).toFixed(2)}</strong>
            </div>
            <div class="checkout-receipt-row">
              <span>Payment ID</span>
              <code>${escapeHtml(p.razorpay_payment_id)}</code>
            </div>
            <div class="checkout-receipt-row">
              <span>Order ID</span>
              <code>${escapeHtml(p.razorpay_order_id)}</code>
            </div>
            <div class="checkout-receipt-row">
              <span>Method</span>
              <span>${escapeHtml(summary)}</span>
            </div>
            <div class="checkout-receipt-row">
              <span>Status</span>
              <span class="status-badge status-available">Paid</span>
            </div>
          </div>
          <button type="button" class="btn rzp-pay-btn btn-block" id="chk-done-btn">Done</button>
        </div>
      `;

      showToast(`Payment of ₹${Number(res.settled_amount).toFixed(2)} successful!`, 'success');
      await onSuccess();
      document.getElementById('chk-done-btn')?.addEventListener('click', closeModal);
    } catch (err) {
      showToast(err.message, 'error');
      closeModal();
    }
  });
}

async function renderMemberPayments() {
  const data = await api('/api/payments/my');
  state.myPaymentsData = data;
  state.unpaidDues = Number(data.total_due || 0);

  const totalPaid = data.payments
    .filter((p) => p.status === 'paid')
    .reduce((sum, p) => sum + Number(p.amount_inr || 0), 0);

  const gatewayBadge = `<span class="status-badge status-available">Razorpay Checkout Active</span>`;

  const container = document.getElementById('view-content');
  container.innerHTML = `
    ${
      data.borrowing_blocked
        ? `<div class="alert alert-error" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <span><strong>Borrowing Locked:</strong> You have <strong>₹${data.total_due.toFixed(2)}</strong> in overdue dues. Pay your dues below to unlock book borrowing.</span>
          </div>`
        : `<div class="alert alert-success">
            <strong>Good Standing:</strong> You have zero unpaid dues and can borrow books freely from the catalog.
          </div>`
    }

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Total Unpaid Due</div>
        <div class="kpi-value ${data.total_due > 0 ? 'kpi-value-danger' : 'kpi-value-sage'}">₹${data.total_due.toFixed(2)}</div>
        <div class="kpi-meta">₹50.00 per started overdue week</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Borrowing Status</div>
        <div class="kpi-value" style="font-size:1.35rem;color:${data.borrowing_blocked ? 'var(--crimson-700)' : 'var(--sage-700)'}">
          ${data.borrowing_blocked ? 'Locked' : 'Eligible'}
        </div>
        <div class="kpi-meta">${data.borrowing_blocked ? 'Pay dues to unlock borrowing' : 'Up to 5 concurrent loans'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Paid</div>
        <div class="kpi-value">₹${totalPaid.toFixed(2)}</div>
        <div class="kpi-meta">${data.payments.filter((p) => p.status === 'paid').length} settled transaction(s)</div>
      </div>
    </div>

    <section class="panel">
      <div class="panel-header">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <h3>Outstanding Dues (${data.dues.length})</h3>
          ${gatewayBadge}
        </div>
        ${
          data.total_due > 0
            ? `<button type="button" class="btn btn-primary btn-sm" id="pay-all-dues-btn">Pay All Dues (₹${data.total_due.toFixed(2)}) via Razorpay</button>`
            : ''
        }
      </div>
      ${
        data.dues.length === 0
          ? '<div class="empty-state">You have no pending dues. Thank you for returning books on time!</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Loan #</th>
                    <th>Book Title</th>
                    <th>Due Date</th>
                    <th>Overdue</th>
                    <th>Total Fine</th>
                    <th>Remaining Due</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  ${data.dues
                    .map(
                      (d) => `
                    <tr>
                      <td><code>#${d.id}</code></td>
                      <td>
                        <strong>${escapeHtml(d.title)}</strong>
                        <div style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(d.author)} &bull; ${escapeHtml(d.status)}</div>
                      </td>
                      <td>${formatDate(d.due_at)}</td>
                      <td><span class="status-badge status-overdue">${d.overdue_days}d overdue</span></td>
                      <td>₹${Number(d.live_fine).toFixed(2)}</td>
                      <td><strong style="color:var(--crimson-700)">₹${Number(d.unpaid_due).toFixed(2)}</strong></td>
                      <td>
                        <button type="button" class="btn btn-brass btn-xs" data-pay-loan-due="${d.id}" data-pay-loan-amount="${Number(d.unpaid_due).toFixed(2)}">Pay ₹${Number(d.unpaid_due).toFixed(2)}</button>
                      </td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </section>

    <section class="panel">
      <div class="panel-header">
        <h3>Payment History (${data.payments.length})</h3>
      </div>
      ${
        data.payments.length === 0
          ? '<div class="empty-state">No payment transactions recorded yet.</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Order / Ref ID</th>
                    <th>Payment ID</th>
                    <th>Gateway</th>
                    <th>Amount</th>
                    <th>Status</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  ${data.payments
                    .map(
                      (p) => `
                    <tr>
                      <td><code>${escapeHtml(p.razorpay_order_id)}</code></td>
                      <td><code>${escapeHtml(p.razorpay_payment_id || '—')}</code></td>
                      <td>${escapeHtml(p.gateway)}</td>
                      <td><strong>₹${Number(p.amount_inr).toFixed(2)}</strong></td>
                      <td>
                        <span class="status-badge ${
                          p.status === 'paid'
                            ? 'status-available'
                            : p.status === 'failed'
                            ? 'status-overdue'
                            : 'status-neutral'
                        }">${escapeHtml(p.status)}</span>
                      </td>
                      <td>${formatDateTime(p.paid_at || p.created_at)}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </section>
  `;

  document.getElementById('pay-all-dues-btn')?.addEventListener('click', () => {
    openBookWormsCheckout({
      amountInr: data.total_due,
      memberName: state.user.full_name,
      memberEmail: state.user.email,
      cardId: state.user.library_card_id,
      onSuccess: renderMemberPayments,
    });
  });

  container.querySelectorAll('[data-pay-loan-due]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openBookWormsCheckout({
        amountInr: Number(btn.dataset.payLoanAmount),
        memberName: state.user.full_name,
        memberEmail: state.user.email,
        cardId: state.user.library_card_id,
        loanIds: [Number(btn.dataset.payLoanDue)],
        onSuccess: renderMemberPayments,
      });
    });
  });
}

function renderMemberProfile() {
  const u = state.user;
  const container = document.getElementById('view-content');
  container.innerHTML = `
    <div class="grid-2">
      <section class="panel">
        <div class="panel-header">
          <h3>Digital Library Card</h3>
        </div>
        <div class="library-card-visual">
          <div class="library-card-top">
            <div>
              <span class="brand-kicker">BookWorms Central Library</span>
              <h3 style="color:#ffffff;font-size:1.3rem;margin-top:4px">${escapeHtml(u.full_name)}</h3>
            </div>
            <span class="status-badge status-available">Active Card</span>
          </div>
          <div class="library-card-number">${escapeHtml(u.library_card_id)}</div>
          <div class="library-card-grid">
            <div><span>Department</span>${escapeHtml(u.department || 'General')}</div>
            <div><span>Member Since</span>${formatDate(u.created_at)}</div>
            <div><span>Max Loans</span>5 Books</div>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <h3>Update Profile &amp; Password</h3>
        </div>
        <form id="profile-update-form">
          <div class="form-group">
            <label for="prof-name">Full Name</label>
            <input id="prof-name" type="text" value="${escapeHtml(u.full_name)}" required />
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label for="prof-dept">Department</label>
              <input id="prof-dept" type="text" value="${escapeHtml(u.department || '')}" />
            </div>
            <div class="form-group">
              <label for="prof-phone">Phone</label>
              <input id="prof-phone" type="tel" value="${escapeHtml(u.phone || '')}" />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label for="prof-cur-pw">Current Password (if changing)</label>
              <input id="prof-cur-pw" type="password" placeholder="Leave blank to keep" />
            </div>
            <div class="form-group">
              <label for="prof-new-pw">New Password</label>
              <input id="prof-new-pw" type="password" placeholder="Min. 6 characters" />
            </div>
          </div>
          <button type="submit" class="btn btn-primary">Save Changes</button>
        </form>
      </section>
    </div>
  `;

  document.getElementById('profile-update-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      full_name: document.getElementById('prof-name').value.trim(),
      department: document.getElementById('prof-dept').value.trim(),
      phone: document.getElementById('prof-phone').value.trim(),
    };
    const newPw = document.getElementById('prof-new-pw').value;
    const curPw = document.getElementById('prof-cur-pw').value;
    if (newPw) {
      payload.current_password = curPw;
      payload.new_password = newPw;
    }
    try {
      const res = await api('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      state.user = res.user;
      document.getElementById('sidebar-user-name').textContent = res.user.full_name;
      document.getElementById('sidebar-user-avatar').textContent = getInitials(res.user.full_name);
      showToast('Profile updated successfully.', 'success');
      renderMemberProfile();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

/* ==================== ADMIN PORTAL VIEWS ==================== */

async function renderAdminDashboard() {
  const data = await api('/api/admin/dashboard');
  state.adminDashboard = data;
  const m = data.metrics;
  const maxCopies = Math.max(1, ...data.categoryBreakdown.map((c) => c.copies));

  const container = document.getElementById('view-content');
  container.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Catalog Holdings</div>
        <div class="kpi-value">${m.total_titles} <span style="font-size:1rem;font-weight:500;color:var(--text-muted)">titles</span></div>
        <div class="kpi-meta">${m.available_copies} of ${m.total_copies} copies on shelf</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Active Circulation</div>
        <div class="kpi-value">${m.active_loans}</div>
        <div class="kpi-meta">${m.checked_out_copies} copies currently checked out</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Overdue Loans</div>
        <div class="kpi-value ${m.overdue_loans > 0 ? 'kpi-value-danger' : 'kpi-value-sage'}">${m.overdue_loans}</div>
        <div class="kpi-meta">
          ₹${m.unpaid_fines.toFixed(2)} unpaid dues (₹50/week) &bull;
          <button type="button" class="link-btn" id="adm-goto-payments" style="font-size:inherit">Manage Dues &rarr;</button>
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Registered Members</div>
        <div class="kpi-value">${m.total_members}</div>
        <div class="kpi-meta">Active library cardholders</div>
      </div>
    </div>

    <div class="grid-2">
      <section class="panel">
        <div class="panel-header">
          <h3>Holdings by Category</h3>
          <button type="button" class="btn btn-outline btn-sm" id="adm-goto-catalog">Manage Catalog</button>
        </div>
        <div class="category-bar-list">
          ${data.categoryBreakdown
            .map(
              (c) => `
            <div class="category-bar-row">
              <div class="category-bar-label">
                <span>${escapeHtml(c.category)} (${c.titles} ${c.titles === 1 ? 'title' : 'titles'})</span>
                <span>${c.available}/${c.copies} avail</span>
              </div>
              <div class="category-bar-track">
                <div class="category-bar-fill" style="width:${Math.round((c.copies / maxCopies) * 100)}%"></div>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <h3>Recent Library Activity</h3>
          <button type="button" class="btn btn-outline btn-sm" id="adm-goto-activity">Full Ledger</button>
        </div>
        ${
          data.recentActivity.length === 0
            ? '<div class="empty-state">Activity ledger is clean. No recent events recorded.</div>'
            : `<div class="activity-list">
                ${data.recentActivity
                  .slice(0, 7)
                  .map(
                    (log) => `
                  <div class="activity-item ${log.actor_role === 'admin' ? 'activity-item-admin' : ''}">
                    <div>
                      <strong>${escapeHtml(log.action)}</strong>
                      <div style="font-size:0.83rem;color:var(--text-secondary)">${escapeHtml(log.details)}</div>
                    </div>
                    <span class="activity-time">${formatDateTime(log.created_at)}</span>
                  </div>
                `
                  )
                  .join('')}
              </div>`
        }
      </section>
    </div>
  `;

  document.getElementById('adm-goto-catalog').addEventListener('click', () => {
    state.activeTab = 'admin-catalog';
    renderSidebarNav();
    loadActiveTab();
  });
  document.getElementById('adm-goto-activity').addEventListener('click', () => {
    state.activeTab = 'admin-activity';
    renderSidebarNav();
    loadActiveTab();
  });
  document.getElementById('adm-goto-payments')?.addEventListener('click', () => {
    state.activeTab = 'admin-payments';
    renderSidebarNav();
    loadActiveTab();
  });
}

async function renderAdminCatalog() {
  const params = new URLSearchParams();
  if (state.catalogFilters.q) params.set('q', state.catalogFilters.q);
  const data = await api(`/api/books?${params.toString()}`);
  state.books = data.books;

  const container = document.getElementById('view-content');
  container.innerHTML = `
    <div class="panel">
      <div class="toolbar" style="margin-bottom:0">
        <div class="search-controls">
          <input
            type="search"
            id="admin-book-search"
            class="search-input"
            placeholder="Filter catalog by title, author, ISBN..."
            value="${escapeHtml(state.catalogFilters.q)}"
          />
        </div>
        <button type="button" class="btn btn-brass" id="add-book-btn">+ Add New Book</button>
      </div>
    </div>

    <section class="panel">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Title &amp; Author</th>
              <th>ISBN</th>
              <th>Category</th>
              <th>Shelf</th>
              <th>Copies</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${state.books
              .map(
                (b) => `
              <tr>
                <td>
                  <strong>${escapeHtml(b.title)}</strong>
                  <div style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(b.author)} (${b.published_year || '—'})</div>
                </td>
                <td><code>${escapeHtml(b.isbn)}</code></td>
                <td>${escapeHtml(b.category)}</td>
                <td><code>${escapeHtml(b.shelf_location || '—')}</code></td>
                <td>
                  <span class="status-badge ${b.available_copies > 0 ? 'status-available' : 'status-overdue'}">
                    ${b.available_copies} / ${b.total_copies}
                  </span>
                </td>
                <td>
                  <div class="table-actions">
                    <button type="button" class="btn btn-outline btn-xs" data-edit-book="${b.id}">Edit</button>
                    <button type="button" class="btn btn-danger btn-xs" data-delete-book="${b.id}">Delete</button>
                  </div>
                </td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;

  const searchInput = document.getElementById('admin-book-search');
  let timer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.catalogFilters.q = searchInput.value.trim();
      renderAdminCatalog();
    }, 220);
  });

  document.getElementById('add-book-btn').addEventListener('click', () => openBookFormModal(null));

  container.querySelectorAll('[data-edit-book]').forEach((btn) => {
    const book = state.books.find((b) => b.id === Number(btn.dataset.editBook));
    btn.addEventListener('click', () => openBookFormModal(book));
  });

  container.querySelectorAll('[data-delete-book]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const bookId = Number(btn.dataset.deleteBook);
      const book = state.books.find((b) => b.id === bookId);
      if (!confirm(`Remove "${book?.title}" from the catalog?`)) return;
      try {
        await api(`/api/books/${bookId}`, { method: 'DELETE' });
        showToast('Book removed from catalog.', 'success');
        renderAdminCatalog();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function openBookFormModal(book) {
  const isEdit = Boolean(book);
  openModal(
    isEdit ? `Edit: ${book.title}` : 'Add New Book to Catalog',
    `
    <form id="book-crud-form">
      <div class="form-group">
        <label for="bf-title">Book Title</label>
        <input id="bf-title" type="text" value="${escapeHtml(book?.title || '')}" required />
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label for="bf-author">Author</label>
          <input id="bf-author" type="text" value="${escapeHtml(book?.author || '')}" required />
        </div>
        <div class="form-group">
          <label for="bf-isbn">ISBN</label>
          <input id="bf-isbn" type="text" value="${escapeHtml(book?.isbn || '')}" required />
        </div>
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label for="bf-category">Category</label>
          <input id="bf-category" type="text" value="${escapeHtml(book?.category || 'Computer Science')}" required />
        </div>
        <div class="form-group">
          <label for="bf-copies">Total Copies</label>
          <input id="bf-copies" type="number" min="1" value="${book?.total_copies ?? 3}" required />
        </div>
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label for="bf-publisher">Publisher</label>
          <input id="bf-publisher" type="text" value="${escapeHtml(book?.publisher || '')}" />
        </div>
        <div class="form-group">
          <label for="bf-year">Published Year</label>
          <input id="bf-year" type="number" value="${book?.published_year || ''}" />
        </div>
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label for="bf-shelf">Shelf Location</label>
          <input id="bf-shelf" type="text" placeholder="e.g. CS-A12" value="${escapeHtml(book?.shelf_location || '')}" />
        </div>
        <div class="form-group">
          <label for="bf-tone">Cover Binding Tone</label>
          <select id="bf-tone">
            ${COVER_TONES.map(
              (t) =>
                `<option value="${t.value}" ${(book?.cover_tone || '#1B2E4B') === t.value ? 'selected' : ''}>${t.label}</option>`
            ).join('')}
          </select>
        </div>
      </div>
      <div class="form-group">
        <label for="bf-desc">Synopsis / Description</label>
        <textarea id="bf-desc" rows="3">${escapeHtml(book?.description || '')}</textarea>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:10px">
        <button type="button" class="btn btn-outline" id="bf-cancel">Cancel</button>
        <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Add Book'}</button>
      </div>
    </form>
    `
  );

  document.getElementById('bf-cancel').addEventListener('click', closeModal);
  document.getElementById('book-crud-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      title: document.getElementById('bf-title').value.trim(),
      author: document.getElementById('bf-author').value.trim(),
      isbn: document.getElementById('bf-isbn').value.trim(),
      category: document.getElementById('bf-category').value.trim(),
      total_copies: Number(document.getElementById('bf-copies').value),
      publisher: document.getElementById('bf-publisher').value.trim(),
      published_year: document.getElementById('bf-year').value ? Number(document.getElementById('bf-year').value) : null,
      shelf_location: document.getElementById('bf-shelf').value.trim(),
      cover_tone: document.getElementById('bf-tone').value,
      description: document.getElementById('bf-desc').value.trim(),
    };

    try {
      if (isEdit) {
        await api(`/api/books/${book.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('Catalog item updated.', 'success');
      } else {
        await api('/api/books', { method: 'POST', body: JSON.stringify(payload) });
        showToast('New book added to catalog.', 'success');
      }
      closeModal();
      renderAdminCatalog();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function renderAdminCirculation() {
  const params = new URLSearchParams();
  if (state.adminLoanFilter.status !== 'all') params.set('status', state.adminLoanFilter.status);
  if (state.adminLoanFilter.q) params.set('q', state.adminLoanFilter.q);

  const [loansData, membersData, booksData] = await Promise.all([
    api(`/api/admin/loans?${params.toString()}`),
    api('/api/admin/members'),
    api('/api/books?availability=available'),
  ]);

  state.adminLoans = loansData.loans;
  const activeMembers = membersData.members.filter((m) => m.status === 'active');
  const availableBooks = booksData.books;

  const container = document.getElementById('view-content');
  container.innerHTML = `
    <section class="panel">
      <div class="panel-header">
        <h3>Issue Book to Member</h3>
      </div>
      <form id="admin-issue-form" style="display:grid;grid-template-columns:1.2fr 1.4fr 110px auto;gap:12px;align-items:end">
        <div class="form-group" style="margin-bottom:0">
          <label for="issue-member">Member</label>
          <select id="issue-member" required>
            <option value="">Select member...</option>
            ${activeMembers
              .map((m) => `<option value="${m.id}">${escapeHtml(m.full_name)} (${escapeHtml(m.library_card_id)})</option>`)
              .join('')}
          </select>
        </div>
        <div class="form-group" style="margin-bottom:0">
          <label for="issue-book">Available Book</label>
          <select id="issue-book" required>
            <option value="">Select book...</option>
            ${availableBooks
              .map((b) => `<option value="${b.id}">${escapeHtml(b.title)} (${b.available_copies} avail)</option>`)
              .join('')}
          </select>
        </div>
        <div class="form-group" style="margin-bottom:0">
          <label for="issue-days">Days</label>
          <input id="issue-days" type="number" min="1" max="60" value="14" required />
        </div>
        <button type="submit" class="btn btn-primary">Issue Book</button>
      </form>
    </section>

    <section class="panel">
      <div class="panel-header">
        <h3>Circulation Ledger (${state.adminLoans.length})</h3>
        <div class="search-controls" style="flex:0 1 auto">
          <input
            type="search"
            id="admin-loan-search"
            class="search-input"
            placeholder="Search member, card ID, or book..."
            value="${escapeHtml(state.adminLoanFilter.q)}"
          />
          <select id="admin-loan-status" class="filter-select">
            <option value="all" ${state.adminLoanFilter.status === 'all' ? 'selected' : ''}>All Loans</option>
            <option value="borrowed" ${state.adminLoanFilter.status === 'borrowed' ? 'selected' : ''}>Active Borrowed</option>
            <option value="overdue" ${state.adminLoanFilter.status === 'overdue' ? 'selected' : ''}>Overdue Only</option>
            <option value="returned" ${state.adminLoanFilter.status === 'returned' ? 'selected' : ''}>Returned</option>
          </select>
        </div>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Book</th>
              <th>Member</th>
              <th>Issued / Due</th>
              <th>Status</th>
              <th>Fine</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${state.adminLoans
              .map(
                (l) => `
              <tr>
                <td>
                  <strong>${escapeHtml(l.book_title)}</strong>
                  <div style="font-size:0.8rem;color:var(--text-secondary)"><code>${escapeHtml(l.isbn)}</code></div>
                </td>
                <td>
                  <strong>${escapeHtml(l.member_name)}</strong>
                  <div style="font-size:0.8rem;color:var(--text-secondary)"><code>${escapeHtml(l.library_card_id)}</code></div>
                </td>
                <td>
                  <div>Out: ${formatDate(l.issued_at)}</div>
                  <div style="font-size:0.82rem;color:var(--text-secondary)">Due: ${formatDate(l.due_at)}</div>
                </td>
                <td>
                  ${
                    l.status === 'returned'
                      ? `<span class="status-badge status-neutral">Returned ${formatDate(l.returned_at)}</span>`
                      : `<span class="status-badge ${l.is_overdue ? 'status-overdue' : 'status-borrowed'}">${escapeHtml(daysRemainingLabel(l.due_at))}</span>`
                  }
                </td>
                <td>
                  ${
                    l.live_fine > 0
                      ? `<span class="status-badge ${l.unpaid_due === 0 ? 'status-available' : 'status-overdue'}">₹${Number(l.live_fine).toFixed(2)} ${l.unpaid_due === 0 ? '(Paid)' : l.status === 'returned' ? '(Unpaid)' : '(Accruing)'}</span>`
                      : '₹0.00'
                  }
                </td>
                <td>
                  <div class="table-actions">
                    ${
                      l.status === 'borrowed'
                        ? `<button type="button" class="btn btn-sage btn-xs" data-adm-return="${l.id}">Mark Returned</button>
                           <button type="button" class="btn btn-outline btn-xs" data-adm-renew="${l.id}">+7d</button>
                           ${l.unpaid_due > 0 ? `<button type="button" class="btn btn-brass btn-xs" data-adm-pay="${l.id}">Mark Paid</button>` : ''}`
                        : l.unpaid_due > 0
                        ? `<button type="button" class="btn btn-brass btn-xs" data-adm-pay="${l.id}">Mark Paid</button>`
                        : '—'
                    }
                  </div>
                </td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;

  document.getElementById('admin-issue-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/loans/issue', {
        method: 'POST',
        body: JSON.stringify({
          userId: Number(document.getElementById('issue-member').value),
          bookId: Number(document.getElementById('issue-book').value),
          days: Number(document.getElementById('issue-days').value),
        }),
      });
      showToast('Book issued to member.', 'success');
      renderAdminCirculation();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const loanSearch = document.getElementById('admin-loan-search');
  let timer = null;
  loanSearch.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.adminLoanFilter.q = loanSearch.value.trim();
      renderAdminCirculation();
    }, 220);
  });

  document.getElementById('admin-loan-status').addEventListener('change', (e) => {
    state.adminLoanFilter.status = e.target.value;
    renderAdminCirculation();
  });

  container.querySelectorAll('[data-adm-return]').forEach((btn) => {
    btn.addEventListener('click', () => handleReturnLoan(Number(btn.dataset.admReturn)));
  });

  container.querySelectorAll('[data-adm-renew]').forEach((btn) => {
    btn.addEventListener('click', () => handleRenewLoan(Number(btn.dataset.admRenew)));
  });

  container.querySelectorAll('[data-adm-pay]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/admin/loans/${btn.dataset.admPay}/pay-fine`, { method: 'POST', body: '{}' });
        showToast('Fine marked as paid.', 'success');
        renderAdminCirculation();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

async function renderAdminMembers() {
  const params = new URLSearchParams();
  if (state.adminMemberSearch) params.set('q', state.adminMemberSearch);
  const data = await api(`/api/admin/members?${params.toString()}`);
  state.adminMembers = data.members;

  const container = document.getElementById('view-content');
  container.innerHTML = `
    <div class="panel">
      <div class="toolbar" style="margin-bottom:0">
        <div class="search-controls">
          <input
            type="search"
            id="admin-member-search"
            class="search-input"
            placeholder="Search members by name, email, card ID, or department..."
            value="${escapeHtml(state.adminMemberSearch)}"
          />
        </div>
        <span style="font-size:0.86rem;color:var(--text-secondary)">Total Members: <strong>${state.adminMembers.length}</strong></span>
      </div>
    </div>

    <section class="panel">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Library Card</th>
              <th>Member Name</th>
              <th>Department</th>
              <th>Loans</th>
              <th>Unpaid Fines</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${state.adminMembers
              .map(
                (m) => `
              <tr>
                <td><code>${escapeHtml(m.library_card_id)}</code></td>
                <td>
                  <strong>${escapeHtml(m.full_name)}</strong>
                  <div style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(m.email)}</div>
                </td>
                <td>${escapeHtml(m.department || 'General')}</td>
                <td class="nowrap">${m.active_loans} active (${m.total_loans} total)</td>
                <td class="nowrap">
                  ${
                    m.borrowing_blocked
                      ? `<span class="status-badge status-overdue">₹${Number(m.unpaid_fines || 0).toFixed(2)} (Locked)</span>`
                      : '₹0.00'
                  }
                </td>
                <td>
                  <span class="status-badge ${m.status === 'active' ? 'status-available' : 'status-suspended'}">
                    ${escapeHtml(m.status)}
                  </span>
                </td>
                <td>
                  <div class="table-actions">
                    ${
                      m.borrowing_blocked
                        ? '<button type="button" class="btn btn-brass btn-xs" data-goto-adm-payments>Settle Dues</button>'
                        : ''
                    }
                    <button
                      type="button"
                      class="btn ${m.status === 'active' ? 'btn-danger' : 'btn-sage'} btn-xs"
                      data-toggle-member="${m.id}"
                      data-next-status="${m.status === 'active' ? 'suspended' : 'active'}"
                    >
                      ${m.status === 'active' ? 'Suspend' : 'Activate'}
                    </button>
                  </div>
                </td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;

  const searchInput = document.getElementById('admin-member-search');
  let timer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.adminMemberSearch = searchInput.value.trim();
      renderAdminMembers();
    }, 220);
  });

  container.querySelectorAll('[data-goto-adm-payments]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = 'admin-payments';
      renderSidebarNav();
      loadActiveTab();
    });
  });

  container.querySelectorAll('[data-toggle-member]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/admin/members/${btn.dataset.toggleMember}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: btn.dataset.nextStatus }),
        });
        showToast(`Member account ${btn.dataset.nextStatus}.`, 'success');
        renderAdminMembers();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

async function renderAdminPayments() {
  const data = await api('/api/admin/payments');
  state.adminPaymentsData = data;
  const s = data.summary;

  const gatewayBadge = `<span class="status-badge status-available">Razorpay Checkout Active</span>`;

  const container = document.getElementById('view-content');
  container.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Total Outstanding Dues</div>
        <div class="kpi-value ${s.total_outstanding > 0 ? 'kpi-value-danger' : 'kpi-value-sage'}">₹${Number(s.total_outstanding).toFixed(2)}</div>
        <div class="kpi-meta">Unpaid overdue fees across all members</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Members Borrowing-Locked</div>
        <div class="kpi-value ${s.blocked_members_count > 0 ? 'kpi-value-danger' : 'kpi-value-sage'}">${s.blocked_members_count}</div>
        <div class="kpi-meta">Blocked until dues are settled</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Collected</div>
        <div class="kpi-value kpi-value-sage">₹${Number(s.total_collected).toFixed(2)}</div>
        <div class="kpi-meta">${s.paid_transactions} paid settlement(s)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Payment Gateway</div>
        <div style="margin-top:8px">${gatewayBadge}</div>
        <div class="kpi-meta" style="margin-top:10px">Card, UPI, NetBanking &amp; Desk Cash (INR)</div>
      </div>
    </div>

    <section class="panel">
      <div class="panel-header">
        <h3>Members with Unpaid Dues (${data.member_dues.length})</h3>
      </div>
      ${
        data.member_dues.length === 0
          ? '<div class="empty-state">All members are clear of overdue dues!</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Library Card</th>
                    <th>Member</th>
                    <th>Overdue Loans</th>
                    <th>Total Due</th>
                    <th>Borrowing</th>
                    <th>Collect Payment</th>
                  </tr>
                </thead>
                <tbody>
                  ${data.member_dues
                    .map(
                      (m) => `
                    <tr>
                      <td><code>${escapeHtml(m.library_card_id)}</code></td>
                      <td>
                        <strong>${escapeHtml(m.full_name)}</strong>
                        <div style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(m.email)}</div>
                      </td>
                      <td>
                        ${m.due_loans
                          .map(
                            (l) =>
                              `<div style="font-size:0.83rem">#${l.id}: ${escapeHtml(l.book_title)} (<strong>₹${Number(l.unpaid_due).toFixed(2)}</strong>)</div>`
                          )
                          .join('')}
                      </td>
                      <td><strong style="color:var(--crimson-700)">₹${Number(m.total_due).toFixed(2)}</strong></td>
                      <td><span class="status-badge status-overdue">Locked</span></td>
                      <td>
                        <div class="table-actions">
                          <button type="button" class="btn btn-primary btn-xs" data-adm-rzp-member="${m.id}">Razorpay (₹${Number(m.total_due).toFixed(2)})</button>
                          <button type="button" class="btn btn-brass btn-xs" data-adm-cash-member="${m.id}" data-adm-cash-amount="${Number(m.total_due).toFixed(2)}">Desk Cash Paid</button>
                        </div>
                      </td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </section>

    <section class="panel">
      <div class="panel-header">
        <h3>Due Payment Transactions (${data.payments.length})</h3>
      </div>
      ${
        data.payments.length === 0
          ? '<div class="empty-state">No payment transactions recorded yet.</div>'
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Member</th>
                    <th>Order / Ref ID</th>
                    <th>Payment ID</th>
                    <th>Gateway</th>
                    <th>Amount</th>
                    <th>Status</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  ${data.payments
                    .map(
                      (p) => `
                    <tr>
                      <td>
                        <strong>${escapeHtml(p.member_name)}</strong>
                        <div style="font-size:0.8rem;color:var(--text-secondary)"><code>${escapeHtml(p.library_card_id)}</code></div>
                      </td>
                      <td><code>${escapeHtml(p.razorpay_order_id)}</code></td>
                      <td><code>${escapeHtml(p.razorpay_payment_id || '—')}</code></td>
                      <td>${escapeHtml(p.gateway)}</td>
                      <td><strong>₹${Number(p.amount_inr).toFixed(2)}</strong></td>
                      <td>
                        <span class="status-badge ${
                          p.status === 'paid'
                            ? 'status-available'
                            : p.status === 'failed'
                            ? 'status-overdue'
                            : 'status-neutral'
                        }">${escapeHtml(p.status)}</span>
                      </td>
                      <td>${formatDateTime(p.paid_at || p.created_at)}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </section>
  `;

  container.querySelectorAll('[data-adm-rzp-member]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const member = data.member_dues.find((m) => m.id === Number(btn.dataset.admRzpMember));
      if (!member) return;
      openBookWormsCheckout({
        amountInr: member.total_due,
        memberName: member.full_name,
        memberEmail: member.email,
        cardId: member.library_card_id,
        userId: member.id,
        onSuccess: renderAdminPayments,
      });
    });
  });

  container.querySelectorAll('[data-adm-cash-member]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const amount = btn.dataset.admCashAmount;
      if (!confirm(`Mark ₹${amount} in dues as paid via Desk Cash and unlock borrowing?`)) return;
      try {
        await api(`/api/admin/members/${btn.dataset.admCashMember}/mark-dues-paid`, {
          method: 'POST',
          body: '{}',
        });
        showToast('Member dues settled and borrowing unlocked.', 'success');
        await renderAdminPayments();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

async function renderAdminActivity() {
  const data = await api('/api/admin/activity');
  state.adminActivity = data.logs;

  const container = document.getElementById('view-content');
  container.innerHTML = `
    <section class="panel">
      <div class="panel-header">
        <h3>Audit &amp; Activity Ledger</h3>
        ${
          state.adminActivity.length > 0
            ? '<button type="button" class="btn btn-danger btn-sm" id="clear-activity-btn">Clear Ledger</button>'
            : ''
        }
      </div>
      ${
        state.adminActivity.length === 0
          ? '<div class="empty-state">Activity ledger is clean. No entries found.</div>'
          : `<div class="activity-list">
              ${state.adminActivity
                .map(
                  (log) => `
                <div class="activity-item ${log.actor_role === 'admin' ? 'activity-item-admin' : ''}">
                  <div>
                    <strong>${escapeHtml(log.action)}</strong> &bull; <span style="color:var(--text-secondary)">${escapeHtml(log.actor_name)} (${escapeHtml(log.actor_role)})</span>
                    <div style="font-size:0.86rem;margin-top:2px">${escapeHtml(log.details)}</div>
                  </div>
                  <span class="activity-time">${formatDateTime(log.created_at)}</span>
                </div>
              `
                )
                .join('')}
            </div>`
      }
    </section>
  `;

  const clearBtn = document.getElementById('clear-activity-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', async () => {
      if (!confirm('Clear all entries from the Audit & Activity Ledger?')) return;
      try {
        await api('/api/admin/activity', { method: 'DELETE' });
        showToast('Activity ledger cleared.', 'success');
        await renderAdminActivity();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
}

/* ==================== PUBLIC CATALOG PREVIEW & AUTH INIT ==================== */

async function loadPublicSummary() {
  try {
    const data = await api('/api/books');
    const totalCopies = data.books.reduce((s, b) => s + b.total_copies, 0);
    const availableCopies = data.books.reduce((s, b) => s + b.available_copies, 0);
    document.getElementById('auth-catalog-summary').textContent =
      `${data.books.length} Titles · ${availableCopies} of ${totalCopies} Copies Available`;
  } catch {
    document.getElementById('auth-catalog-summary').textContent = 'BookWorms Central Archives';
  }
}

async function openPublicCatalogPreview() {
  try {
    const data = await api('/api/books');
    openModal(
      'Public Catalog Preview',
      `
      <p style="font-size:0.9rem;color:var(--text-secondary);margin-bottom:14px">
        Previewing current library holdings. Sign in as a Member or create a new account to borrow books.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Title &amp; Author</th>
              <th>Category</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            ${data.books
              .map(
                (b) => `
              <tr>
                <td><strong>${escapeHtml(b.title)}</strong><div style="font-size:0.8rem;color:var(--text-secondary)">${escapeHtml(b.author)}</div></td>
                <td>${escapeHtml(b.category)}</td>
                <td>
                  <span class="status-badge ${b.available_copies > 0 ? 'status-available' : 'status-overdue'}">
                    ${b.available_copies > 0 ? `${b.available_copies} avail` : 'Checked out'}
                  </span>
                </td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
      `
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function bindAuthEvents() {
  document.querySelectorAll('.auth-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchAuthTab(btn.dataset.authTab));
  });

  document.querySelectorAll('[data-switch-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchAuthTab(btn.dataset.switchTab));
  });

  document.getElementById('open-guest-catalog-btn').addEventListener('click', openPublicCatalogPreview);

  document.getElementById('user-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAuthAlert('');
    try {
      const res = await api('/api/auth/user-login', {
        method: 'POST',
        body: JSON.stringify({
          identifier: document.getElementById('user-identifier').value.trim(),
          password: document.getElementById('user-password').value,
        }),
      });
      showToast(`Welcome back, ${res.user.full_name}!`, 'success');
      enterAuthenticatedApp(res.user);
    } catch (err) {
      setAuthAlert(err.message, 'error');
    }
  });

  document.getElementById('admin-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAuthAlert('');
    try {
      const res = await api('/api/auth/admin-login', {
        method: 'POST',
        body: JSON.stringify({
          identifier: document.getElementById('admin-identifier').value.trim(),
          password: document.getElementById('admin-password').value,
        }),
      });
      showToast(`Signed into Admin Desk as ${res.user.full_name}.`, 'success');
      enterAuthenticatedApp(res.user);
    } catch (err) {
      setAuthAlert(err.message, 'error');
    }
  });

  document.getElementById('signup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAuthAlert('');
    const password = document.getElementById('signup-password').value;
    const confirmPassword = document.getElementById('signup-confirm').value;

    if (password !== confirmPassword) {
      setAuthAlert('Passwords do not match. Please re-enter.', 'error');
      return;
    }

    try {
      const res = await api('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify({
          full_name: document.getElementById('signup-name').value.trim(),
          department: document.getElementById('signup-department').value.trim(),
          email: document.getElementById('signup-email').value.trim(),
          phone: document.getElementById('signup-phone').value.trim(),
          password,
        }),
      });
      showToast(`Account created! Library Card ID: ${res.user.library_card_id}`, 'success');
      enterAuthenticatedApp(res.user);
    } catch (err) {
      setAuthAlert(err.message, 'error');
    }
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      // Proceed to clear local state
    }
    showToast('Signed out.');
    exitToAuthPortal();
  });

  document.getElementById('mobile-menu-btn').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('open');
  });

  document.getElementById('modal-close-btn').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });
}

async function bootstrap() {
  bindAuthEvents();
  await loadPublicSummary();

  try {
    const res = await api('/api/auth/me');
    if (res.user) {
      enterAuthenticatedApp(res.user);
    }
  } catch {
    // User is not signed in; stay on auth view
  }
}

bootstrap();
