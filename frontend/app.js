/**
 * Self Finance — household ledger & NEPSE market watch
 */
(function () {
  'use strict';

  const PALETTE = {
    brass: '#a96312',
    forest: '#147d55',
    ink: '#286b78',
    amber: '#a96312',
    plum: '#397887',
    rose: '#b42318',
    teal: '#397887',
    blush: '#6b8f98'
  };

  const state = {
    user: null,
    accounts: [],
    categories: [],
    lastSyncedAt: null,
    currentView: 'overview',
    currentCurrency: 'NPR',
    activeTimeframe: '1Y',
    analyticsRange: 'ytd',
    exchangeRates: { NPR: { rate: 1, symbol: 'Rs ', code: 'NPR' } },
    metrics: { netWorthNPR: 0, monthlyIncomeNPR: 0, monthlyExpenseNPR: 0, savingsRate: 0 },
    assetAllocations: [],
    expenseCategories: [],
    cashflow: {
      ytd: { labels: [], inflow: [], outflow: [] },
      t12: { labels: [], inflow: [], outflow: [] }
    },
    timeframeData: Object.fromEntries(['1W', '1M', '6M', '1Y', 'ALL'].map((key) => [key, { labels: [], values: [] }])),
    marketAssets: [],
    transactions: [],
    recentTransactions: [],
    transactionCount: 0,
    goals: [],
    recurrings: [],
    txPagination: { currentPage: 1, pageSize: 8 },
    txFilters: { search: '', category: 'all', type: 'all', status: 'all' },
    marketSearch: '',
    marketCategory: 'all'
  };

  let portfolioChartInstance = null;
  let assetDonutChartInstance = null;
  let cashflowChartInstance = null;
  let expenseCatChartInstance = null;
  let lastModalTrigger = null;
  let tickTimer = null;
  let marketTickTimer = null;
  let ledgerLoadPromise = null;
  let marketLoadInFlight = false;
  let ledgerChannel = null;
  let ledgerEventSource = null;
  try {
    if ('BroadcastChannel' in window) ledgerChannel = new BroadcastChannel('finsight-ledger-updates');
  } catch (error) {
    ledgerChannel = null;
  }

  function apiRequest(path, options) {
    const requestOptions = Object.assign({ credentials: 'same-origin' }, options || {});
    if ((!requestOptions.method || requestOptions.method === 'GET') && typeof AbortSignal.timeout === 'function') {
      requestOptions.signal = AbortSignal.timeout(15000);
    }
    const headers = Object.assign({ 'Content-Type': 'application/json' }, requestOptions.headers || {});
    return fetch(path, Object.assign({}, requestOptions, { headers })).then(async (response) => {
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const detail = Array.isArray(body.detail)
          ? body.detail.map((issue) => issue.msg).join(' ')
          : body.detail;
        const error = new Error(detail || `Request failed (${response.status})`);
        error.status = response.status;
        throw error;
      }
      return response.status === 204 ? null : response.json();
    });
  }

  function debounce(callback, delay = 250) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => callback(...args), delay);
    };
  }

  async function loadAllTransactions() {
    const pages = [];
    for (let offset = 0; ; offset += 500) {
      const page = await apiRequest(`/api/transactions?limit=500&offset=${offset}`);
      pages.push(...page);
      if (page.length < 500) return pages;
    }
  }

  function transactionView(transaction) {
    const accountNames = new Map(state.accounts.map((account) => [account.id, account.name]));
    const categoryNames = new Map(state.categories.map((category) => [category.id, category.name]));
    return {
      id: String(transaction.id), date: transaction.transaction_date, desc: transaction.description,
      category: transaction.type === 'transfer' ? 'Transfer' : (categoryNames.get(transaction.category_id) || 'Uncategorized'),
      account: transaction.type === 'transfer'
        ? `${accountNames.get(transaction.account_id) || 'Account'} → ${accountNames.get(transaction.destination_account_id) || 'Account'}`
        : (accountNames.get(transaction.account_id) || 'Account'),
      amountNPR: Number(transaction.amount),
      type: transaction.type === 'income' ? 'credit' : transaction.type === 'expense' ? 'debit' : 'transfer',
      status: transaction.status === 'posted' ? 'Completed' : 'Pending'
    };
  }

  let pageRequest = 0;
  async function loadTransactionPage() {
    const request = ++pageRequest;
    const filters = state.txFilters;
    const params = new URLSearchParams({
      limit: String(state.txPagination.pageSize),
      offset: String((state.txPagination.currentPage - 1) * state.txPagination.pageSize)
    });
    if (filters.search.trim()) params.set('search', filters.search.trim());
    if (filters.category !== 'all') {
      const category = state.categories.find((item) => item.name === filters.category);
      if (category) params.set('category_id', category.id);
    }
    if (filters.type !== 'all') params.set('transaction_type', ({ credit: 'income', debit: 'expense', transfer: 'transfer' })[filters.type]);
    if (filters.status !== 'all') params.set('status', filters.status === 'Completed' ? 'posted' : 'pending');
    const response = await fetch(`/api/transactions?${params}`, { credentials: 'same-origin' });
    if (!response.ok) throw new Error('Could not load transactions');
    const rows = await response.json();
    if (request !== pageRequest) return;
    state.transactionCount = Number(response.headers.get('X-Total-Count') || rows.length);
    state.transactions = rows.map(transactionView);
    renderFullTransactionsTable();
  }

  function buildNetActivityHistory(transactions) {
    const posted = transactions.filter((transaction) =>
      transaction.status === 'Completed' && (transaction.type === 'credit' || transaction.type === 'debit')
    );
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const todayKey = today.toISOString().slice(0, 10);
    const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    const cashflowRanges = {
      ytd: new Date(Date.UTC(today.getUTCFullYear(), 0, 1)),
      t12: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 11, 1))
    };
    Object.entries(cashflowRanges).forEach(([range, start]) => {
      const months = [];
      const cursor = new Date(start);
      while (cursor <= monthStart) {
        months.push(cursor.toISOString().slice(0, 7));
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }
      const inflow = Array(months.length).fill(0);
      const outflow = Array(months.length).fill(0);
      const indexes = new Map(months.map((month, index) => [month, index]));
      posted.forEach((transaction) => {
        const index = indexes.get(transaction.date.slice(0, 7));
        if (index === undefined) return;
        if (transaction.type === 'credit') inflow[index] += transaction.amountNPR;
        else outflow[index] += transaction.amountNPR;
      });
      state.cashflow[range] = {
        labels: months.map((month) => new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' }).format(new Date(`${month}-01T00:00:00Z`))),
        inflow,
        outflow
      };
    });
    const firstPostedDate = posted.reduce((earliest, transaction) =>
      !earliest || transaction.date < earliest ? transaction.date : earliest, '');

    const dailyDays = { '1W': 7, '1M': 30 };
    const monthlyPeriods = { '6M': 6, '1Y': 12 };
    const nextHistory = {};
    for (const timeframe of ['1W', '1M', '6M', '1Y', 'ALL']) {
      const useMonths = timeframe === 'ALL' || timeframe in monthlyPeriods;
      const firstMonth = firstPostedDate ? firstPostedDate.slice(0, 7) : todayKey.slice(0, 7);
      let start;
      if (timeframe === 'ALL') {
        const earliestMonth = firstMonth.split('-').map(Number);
        start = new Date(Date.UTC(earliestMonth[0], earliestMonth[1] - 1, 1));
        const longestWindow = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 119, 1));
        if (start < longestWindow) start = longestWindow;
      } else if (useMonths) {
        const count = monthlyPeriods[timeframe];
        start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - count + 1, 1));
      } else {
        const count = dailyDays[timeframe];
        start = new Date(today);
        start.setUTCDate(start.getUTCDate() - count + 1);
      }

      const keys = [];
      const cursor = new Date(start);
      while (cursor <= today) {
        keys.push(useMonths ? cursor.toISOString().slice(0, 7) : cursor.toISOString().slice(0, 10));
        if (useMonths) cursor.setUTCMonth(cursor.getUTCMonth() + 1);
        else cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
      const indexByKey = new Map(keys.map((key, index) => [key, index]));
      const deltas = Array(keys.length).fill(0);
      posted.forEach((transaction) => {
        const key = useMonths ? transaction.date.slice(0, 7) : transaction.date;
        const index = indexByKey.get(key);
        if (index !== undefined) deltas[index] += transaction.type === 'credit' ? transaction.amountNPR : -transaction.amountNPR;
      });
      let cumulative = 0;
      const values = deltas.map((delta) => {
        cumulative += delta;
        return cumulative;
      });
      const labels = keys.map((key) => {
        const date = new Date(`${key}${useMonths ? '-01' : ''}T00:00:00Z`);
        return new Intl.DateTimeFormat('en', useMonths
          ? { month: 'short', year: timeframe === 'ALL' ? '2-digit' : undefined, timeZone: 'UTC' }
          : { weekday: 'short', day: 'numeric', timeZone: 'UTC' }
        ).format(date);
      });
      nextHistory[timeframe] = { labels, values, hasActivity: deltas.some((delta) => delta !== 0) };
    }
    state.timeframeData = nextHistory;
  }


  async function loadMarketData() {
    if (marketLoadInFlight) return;
    marketLoadInFlight = true;
    try {
      const assets = await apiRequest('/api/market');
      if (Array.isArray(assets) && assets.length) {
        state.marketAssets = assets.map((asset) => ({
          ...asset,
          history: Array.isArray(asset.history) && asset.history.length ? asset.history.slice() : [Number(asset.priceNPR) || 0]
        }));
        const marketStatus = document.getElementById('market-feed-status');
        const marketFreshness = document.getElementById('market-freshness');
        if (marketStatus) {
          const asset = assets[0];
          const sourceTime = asset.sourceTimestamp ? `as of ${asset.sourceTimestamp} NPT` : 'source time unavailable';
          const fetchedTime = asset.fetchedAt ? ` · checked ${new Date(asset.fetchedAt).toLocaleTimeString()}` : '';
          marketStatus.textContent = `${asset.marketStatus || 'Market status unavailable'} · ${sourceTime}${fetchedTime}`;
        }
        if (marketFreshness) {
          marketFreshness.textContent = asset.fetchedAt
            ? `Updated ${new Date(asset.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
            : 'Market data updated';
          marketFreshness.dataset.state = 'fresh';
        }
        renderMiniMarketTable();
        renderFullMarketTable();
      } else {
        throw new Error('Market source returned no securities');
      }
    } catch (error) {
      const marketStatus = document.getElementById('market-feed-status');
      if (marketStatus) marketStatus.textContent = 'Market feed unavailable · retrying';
      const marketFreshness = document.getElementById('market-freshness');
      if (marketFreshness) {
        marketFreshness.textContent = 'Market data unavailable';
        marketFreshness.dataset.state = 'stale';
      }
      renderMiniMarketTable();
      renderFullMarketTable();
    } finally {
      marketLoadInFlight = false;
    }
  }

  function loadLiveLedger() {
    if (ledgerLoadPromise) return ledgerLoadPromise;
    ledgerLoadPromise = loadLiveLedgerData().finally(() => {
      ledgerLoadPromise = null;
    });
    return ledgerLoadPromise;
  }

  async function loadLiveLedgerData() {
    const [summary, accounts, categories, recent, analytics] = await Promise.all([
      apiRequest('/api/summary'), apiRequest('/api/accounts'), apiRequest('/api/categories'),
      apiRequest('/api/transactions?limit=6'), apiRequest('/api/ledger-analytics')
    ]);
    state.accounts = accounts;
    state.categories = categories;
    state.recurrings = loadPersistedRecurrings();
    state.recentTransactions = recent.map(transactionView);
    await loadTransactionPage();
    buildNetActivityHistory(analytics.daily.map((row) => ({
      date: row.date, type: row.type === 'income' ? 'credit' : 'debit',
      status: 'Completed', amountNPR: Number(row.amount)
    })));
    state.metrics.netWorthNPR = Number(summary.account_balance);
    state.metrics.monthlyIncomeNPR = Number(summary.monthly_income);
    state.metrics.monthlyExpenseNPR = Number(summary.monthly_expense);
    recalcSavings();
    const spendingByCategory = new Map();
    analytics.monthly_categories.forEach((row) => {
      const category = categories.find((item) => item.id === row.category_id);
      if (category) spendingByCategory.set(category.name, Number(row.amount));
    });
    const savedBudgets = loadPersistedBudgets();
    state.expenseCategories = state.categories.filter((category) => category.type === 'expense').map((category, index) => ({
      id: String(category.id), name: category.name, icon: 'receipt',
      colorClass: 'bg-food', hexColor: [PALETTE.teal, PALETTE.forest, PALETTE.amber, PALETTE.ink][index % 4],
      spentNPR: spendingByCategory.get(category.name) || 0,
      capNPR: Math.max(0, Number(savedBudgets[category.name]) || 0), subitems: []
    }));
    const positiveAccounts = accounts.filter((account) => Number(account.current_balance) > 0);
    const positiveTotal = positiveAccounts.reduce((sum, account) => sum + Number(account.current_balance), 0);
    state.assetAllocations = positiveAccounts.map((account, index) => ({
      name: account.name,
      amountNPR: Number(account.current_balance),
      color: [PALETTE.brass, PALETTE.forest, PALETTE.ink, PALETTE.amber][index % 4],
      pct: positiveTotal ? Number((Number(account.current_balance) / positiveTotal * 100).toFixed(1)) : 0
    }));
    const categoryFilter = document.getElementById('tx-category-filter');
    if (categoryFilter) {
      const selected = state.txFilters.category;
      categoryFilter.replaceChildren(new Option('All', 'all'), ...categories.map((category) => new Option(category.name, category.name)));
      categoryFilter.value = [...categoryFilter.options].some((option) => option.value === selected) ? selected : 'all';
    }
    populateLedgerOptions();
    state.lastSyncedAt = new Date();
    const syncStatus = document.getElementById('sync-status');
    if (syncStatus) {
      syncStatus.textContent = `Updated ${state.lastSyncedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
      syncStatus.parentElement?.setAttribute('data-state', 'fresh');
      syncStatus.parentElement?.removeAttribute('aria-busy');
    }
    updateKpiCards();
    renderRecentTransactions();
    renderFullTransactionsTable();
    loadPersistedGoals();
    renderGoalsAndBudgets();
    renderRecurringForecast();
    renderAccounts();
    refreshAllCharts();
  }

  function updateTxCategoryOptions() {
    const transactionCategory = document.getElementById('tx-category');
    if (!transactionCategory) return;
    const currentUiType = document.getElementById('tx-type')?.value || 'debit';
    const targetKind = currentUiType === 'credit' ? 'income' : 'expense';
    const relevantCategories = state.categories.filter((c) => c.type === targetKind);
    const displayCategories = relevantCategories.length ? relevantCategories : state.categories;
    const selected = transactionCategory.value;
    transactionCategory.innerHTML = displayCategories.map((category) => `<option value="${category.id}">${escapeHtml(category.name)}</option>`).join('');
    if (displayCategories.some((c) => String(c.id) === selected)) {
      transactionCategory.value = selected;
    }
  }

  function populateLedgerOptions() {
    const selectedCategory = document.getElementById('tx-category-filter')?.value || 'all';
    updateTxCategoryOptions();
    const filterCategory = document.getElementById('tx-category-filter');
    if (filterCategory) {
      filterCategory.innerHTML = '<option value="all">All</option>' + state.categories.map((category) => `<option value="${escapeHtml(category.name)}">${escapeHtml(category.name)}</option>`).join('');
      filterCategory.value = selectedCategory;
    }
    const accountOptions = state.accounts.map((account) => `<option value="${account.id}">${escapeHtml(account.name)} (${formatCurrency(Number(account.current_balance))})</option>`).join('');
    ['tx-account', 'transfer-from', 'transfer-to'].forEach((id) => {
      const select = document.getElementById(id);
      if (select) {
        const selected = select.value;
        select.innerHTML = accountOptions;
        if (state.accounts.some((account) => String(account.id) === selected)) select.value = selected;
      }
    });
    const transferTo = document.getElementById('transfer-to');
    if (transferTo && state.accounts.length > 1) transferTo.selectedIndex = 1;
  }

  function renderAccounts() {
    const tbody = document.getElementById('accounts-tbody');
    const empty = document.getElementById('accounts-empty');
    if (!tbody) return;
    tbody.innerHTML = state.accounts.map((account) => `
      <tr><td><strong>${escapeHtml(account.name)}</strong></td><td>${escapeHtml(account.account_type.replace('_', ' '))}</td>
      <td>${escapeHtml(account.institution || '—')}</td><td class="tabular font-bold">${formatCurrency(Number(account.current_balance))}</td></tr>
    `).join('');
    if (empty) empty.classList.toggle('hidden', state.accounts.length > 0);
  }

  function removeLegacyLocalAuthData() {
    try {
      localStorage.removeItem('self_finance_users');
      localStorage.removeItem('self_finance_session');
    } catch (e) {
      // Storage can be unavailable in private or restricted browser contexts.
    }
  }

  function readBrowserStorage(storageName, key, fallback = '') {
    try {
      return window[storageName].getItem(key) ?? fallback;
    } catch (error) {
      return fallback;
    }
  }

  function writeBrowserStorage(storageName, key, value) {
    try {
      window[storageName].setItem(key, value);
    } catch {}
  }

  function loadPersistedGoals() {
    const userId = state.user?.id || 'default';
    try {
      const raw = readBrowserStorage('localStorage', `finsight_goals_${userId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) state.goals = parsed;
      }
    } catch (e) {
      state.goals = [];
    }
  }

  function savePersistedGoals() {
    const userId = state.user?.id || 'default';
    try {
      writeBrowserStorage('localStorage', `finsight_goals_${userId}`, JSON.stringify(state.goals));
    } catch (e) {}
  }

  function loadPersistedBudgets() {
    const userId = state.user?.id || 'default';
    try {
      const raw = readBrowserStorage('localStorage', `finsight_budgets_${userId}`);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function savePersistedBudgets(budgets) {
    const userId = state.user?.id || 'default';
    writeBrowserStorage('localStorage', `finsight_budgets_${userId}`, JSON.stringify(budgets));
  }

  function loadPersistedRecurrings() {
    const userId = state.user?.id || 'default';
    try {
      const raw = readBrowserStorage('localStorage', `finsight_recurrings_${userId}`);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.name === 'string' && Number.isFinite(Number(item.amount)) && item.date) : [];
    } catch { return []; }
  }

  function savePersistedRecurrings() {
    const userId = state.user?.id || 'default';
    writeBrowserStorage('localStorage', `finsight_recurrings_${userId}`, JSON.stringify(state.recurrings));
  }

  function nextOccurrence(item, afterDate) {
    const next = new Date(`${item.date}T12:00:00`);
    const limit = new Date(afterDate);
    while (next < limit) {
      if (item.cadence === 'weekly') next.setDate(next.getDate() + 7);
      else if (item.cadence === 'yearly') next.setFullYear(next.getFullYear() + 1);
      else {
        const targetDay = next.getDate();
        next.setMonth(next.getMonth() + 1, 1);
        const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
        next.setDate(Math.min(targetDay, lastDay));
      }
    }
    return next;
  }

  function renderRecurringForecast() {
    const form = document.getElementById('recurring-form');
    const list = document.getElementById('recurring-list');
    const summary = document.getElementById('forecast-summary');
    const accountSelect = document.getElementById('recurring-account');
    if (!form || !list || !summary || !accountSelect) return;
    const liquid = state.accounts.filter((account) => ['cash', 'bank', 'wallet'].includes(account.account_type));
    const selected = accountSelect.value;
    accountSelect.innerHTML = liquid.map((account) => `<option value="${account.id}">${escapeHtml(account.name)} · ${formatCurrency(Number(account.current_balance))}</option>`).join('');
    if (liquid.some((account) => String(account.id) === selected)) accountSelect.value = selected;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const horizon = new Date(today); horizon.setDate(horizon.getDate() + 30);
    let projected = liquid.reduce((sum, account) => sum + Number(account.current_balance), 0);
    let plannedIn = 0; let plannedOut = 0;
    const occurrences = [];
    state.recurrings.forEach((item) => {
      let date = nextOccurrence(item, today);
      while (date < horizon) {
        const amount = Number(item.amount);
        if (item.type === 'income') { projected += amount; plannedIn += amount; }
        else { projected -= amount; plannedOut += amount; }
        occurrences.push({ ...item, occurrenceDate: new Date(date) });
        if (item.cadence === 'weekly') date.setDate(date.getDate() + 7);
        else if (item.cadence === 'yearly') date.setFullYear(date.getFullYear() + 1);
        else {
          const day = date.getDate(); date.setMonth(date.getMonth() + 1, 1);
          date.setDate(Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()));
        }
      }
    });
    summary.innerHTML = `<div class="forecast-stat"><span>Liquid today</span><strong>${formatCurrency(liquid.reduce((sum, account) => sum + Number(account.current_balance), 0))}</strong></div><div class="forecast-stat"><span>Planned in</span><strong class="text-emerald">+${formatCurrency(plannedIn)}</strong></div><div class="forecast-stat"><span>Planned out</span><strong class="text-rose">−${formatCurrency(plannedOut)}</strong></div><div class="forecast-stat forecast-total"><span>Projected in 30 days</span><strong>${formatCurrency(projected)}</strong></div>`;
    occurrences.sort((a, b) => a.occurrenceDate - b.occurrenceDate);
    list.innerHTML = occurrences.length ? occurrences.map((item) => `<div class="recurring-row"><span class="recurring-date">${item.occurrenceDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</span><span class="recurring-name">${escapeHtml(item.name)} <small>${item.cadence} · ${escapeHtml(state.accounts.find((account) => account.id === Number(item.accountId))?.name || 'Account')}</small></span><strong class="${item.type === 'income' ? 'text-emerald' : 'text-rose'}">${item.type === 'income' ? '+' : '−'}${formatCurrency(Number(item.amount))}</strong><button type="button" class="icon-btn-ghost" data-remove-recurring="${escapeHtml(item.id)}" aria-label="Remove ${escapeHtml(item.name)}"><i data-lucide="trash-2" aria-hidden="true"></i></button></div>`).join('') : '<p class="empty-hint">No recurring plans yet. Add a bill or expected income to build your forecast.</p>';
    form.querySelector('button[type="submit"]').disabled = liquid.length === 0;
    refreshIcons(list);
  }

  function initialsFromName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function applyUserToUi() {
    const user = state.user;
    const nameEl = document.getElementById('user-name');
    const emailEl = document.getElementById('user-email');
    const avatarEl = document.getElementById('user-avatar');
    const greetEl = document.getElementById('overview-greeting');
    if (!user) {
      if (nameEl) nameEl.textContent = 'Signed out';
      if (emailEl) emailEl.textContent = '';
      if (avatarEl) avatarEl.textContent = '—';
      if (greetEl) greetEl.textContent = 'Your financial snapshot, all in one place.';
      return;
    }
    if (nameEl) nameEl.textContent = user.name;
    if (emailEl) emailEl.textContent = user.email;
    if (avatarEl) avatarEl.textContent = initialsFromName(user.name);
    if (greetEl) {
      const firstName = String(user.name || '').trim().split(/\s+/)[0];
      greetEl.textContent = firstName ? `Welcome back, ${firstName}. Here’s your financial snapshot.` : 'Here’s your financial snapshot.';
    }
  }

  function showApp() {
    const auth = document.getElementById('auth-screen');
    const app = document.getElementById('app-layout');
    if (auth) auth.hidden = true;
    if (app) {
      app.hidden = false;
      app.classList.remove('is-locked');
    }
    applyUserToUi();
  }

  function showAuth() {
    document.getElementById('dashboard-skeleton')?.remove();
    const auth = document.getElementById('auth-screen');
    const app = document.getElementById('app-layout');
    state.user = null;
    if (!auth) {
      window.location.replace('/login');
      return;
    }
    if (auth) auth.hidden = false;
    if (app) {
      app.hidden = true;
      app.classList.add('is-locked');
    }
    applyUserToUi();
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCurrency(amountInNPR, customCurrency = state.currentCurrency) {
    const curr = state.exchangeRates[customCurrency] || state.exchangeRates.NPR;
    const converted = amountInNPR * curr.rate;
    if (curr.code === 'NPR') {
      return `${curr.symbol}${converted.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
    if (curr.code === 'JPY') {
      return `${curr.symbol}${Math.round(converted).toLocaleString('en-US')}`;
    }
    return `${curr.symbol}${converted.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function formatAssetPrice(asset) {
    if (asset.isIndex) {
      return `${asset.priceNPR.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} pts`;
    }
    return formatCurrency(asset.priceNPR);
  }

  function formatAssetChange(asset) {
    const sign = asset.changeNPR >= 0 ? '+' : '';
    if (asset.isIndex) return `${sign}${asset.changeNPR.toFixed(2)} pts`;
    return `${sign}${formatCurrency(Math.abs(asset.changeNPR))}`;
  }

  function refreshIcons(root) {
    if (!window.lucide) return;
    if (root) lucide.createIcons({ nodes: [root].filter(Boolean) });
    else lucide.createIcons();
  }

  function showToast(message, type) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast ${type || 'info'}`;
    let icon = 'info';
    if (type === 'success') icon = 'check';
    if (type === 'warning') icon = 'alert-triangle';
    toast.innerHTML = `<i data-lucide="${icon}"></i><span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);
    refreshIcons(toast);
    setTimeout(() => {
      toast.classList.add('removing');
      setTimeout(() => toast.remove(), 300);
    }, 3200);
  }

  function recalcSavings() {
    const inc = state.metrics.monthlyIncomeNPR;
    const exp = state.metrics.monthlyExpenseNPR;
    state.metrics.savingsRate = inc > 0 ? parseFloat((((inc - exp) / inc) * 100).toFixed(1)) : 0;
  }

  function setFormError(id, msg, isSuccess = false) {
    const el = document.getElementById(id);
    if (!el) return;
    if (!msg) {
      el.textContent = '';
      el.classList.add('hidden');
      el.classList.remove('success');
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
    if (isSuccess) {
      el.classList.add('success');
    } else {
      el.classList.remove('success');
    }
  }

  function updateKpiCards() {
    const totalOutflow = state.expenseCategories.reduce((sum, c) => sum + c.spentNPR, 0);
    recalcSavings();

    const netWorthEl = document.getElementById('kpi-net-worth-val');
    const incomeEl = document.getElementById('kpi-income-val');
    const expenseEl = document.getElementById('kpi-expense-val');
    const savingsEl = document.getElementById('kpi-savings-val');
    const donutTotalEl = document.getElementById('donut-center-total');
    const accountCount = document.getElementById('account-count-badge');
    const overviewOutflowBadge = document.getElementById('overview-outflow-badge');
    const budgetBadge = document.getElementById('budget-total-spend-badge');
    const budgetStatus = document.getElementById('overall-budget-status');

    if (netWorthEl) netWorthEl.textContent = formatCurrency(state.metrics.netWorthNPR);
    if (incomeEl) incomeEl.textContent = formatCurrency(state.metrics.monthlyIncomeNPR);
    if (expenseEl) expenseEl.textContent = formatCurrency(state.metrics.monthlyExpenseNPR);
    if (savingsEl) savingsEl.textContent = `${state.metrics.savingsRate}%`;
    if (donutTotalEl) donutTotalEl.textContent = formatCurrency(state.metrics.netWorthNPR);
    if (accountCount) accountCount.textContent = String(state.accounts.length);
    if (overviewOutflowBadge) overviewOutflowBadge.textContent = `Outflow ${formatCurrency(totalOutflow)}`;

    const totalCap = state.expenseCategories.reduce((s, c) => s + c.capNPR, 0);
    const usedPct = totalCap ? Math.round((totalOutflow / totalCap) * 100) : 0;
    if (budgetBadge) {
      budgetBadge.textContent = totalCap ? `${formatCurrency(totalOutflow)} / ${formatCurrency(totalCap)} (${usedPct}%)` : 'No budgets set';
    }
    if (budgetStatus) {
      budgetStatus.textContent = totalCap ? (usedPct >= 90 ? 'Tight' : 'On track') : 'No budgets';
      budgetStatus.className = `badge ${usedPct >= 90 ? 'badge-warning' : 'badge-success'}`;
    }

    renderAssetLegend();
    renderExpenseBreakdownMatrix();
  }

  function renderAssetLegend() {
    const container = document.getElementById('asset-legend-grid');
    if (!container) return;
    container.innerHTML = state.assetAllocations.map((asset) => `
      <div class="legend-item">
        <div class="legend-meta">
          <span class="legend-color-dot" style="background-color:${asset.color}"></span>
          <span class="legend-name">${escapeHtml(asset.name)}</span>
        </div>
        <span class="legend-pct">${asset.pct}%</span>
      </div>
    `).join('');
  }

  function renderExpenseBreakdownMatrix() {
    const stackedBar = document.getElementById('expense-stacked-bar');
    const matrixGrid = document.getElementById('category-matrix-grid');
    if (!stackedBar || !matrixGrid) return;

    const totalOutflow = state.expenseCategories.reduce((sum, c) => sum + c.spentNPR, 0) || 1;

    stackedBar.innerHTML = state.expenseCategories.map((cat) => {
      const pct = ((cat.spentNPR / totalOutflow) * 100).toFixed(1);
      return `<div class="stacked-segment" style="width:${pct}%;background:${cat.hexColor}" title="${escapeHtml(cat.name)} ${pct}%"></div>`;
    }).join('');

    matrixGrid.innerHTML = state.expenseCategories.map((cat) => {
      const pctOfTotal = ((cat.spentNPR / totalOutflow) * 100).toFixed(1);
      const budgetPct = cat.capNPR ? Math.min(100, Math.round((cat.spentNPR / cat.capNPR) * 100)) : 0;
      const subitemsHtml = cat.subitems.map((sub) => `
        <span class="subitem-chip">${escapeHtml(sub.name)}: <strong>${formatCurrency(sub.amountNPR)}</strong></span>
      `).join('');
      return `
        <button type="button" class="expense-cat-card" data-category="${escapeHtml(cat.name)}">
          <div class="cat-card-top">
            <div class="cat-card-title-wrap">
              <div class="cat-icon-badge ${cat.colorClass}"><i data-lucide="${cat.icon}"></i></div>
              <span class="cat-name">${escapeHtml(cat.name)}</span>
            </div>
            <span class="cat-pct-badge ${cat.colorClass}">${pctOfTotal}%</span>
          </div>
          <div class="cat-amount-row">
            <span class="cat-main-amount tabular">${formatCurrency(cat.spentNPR)}</span>
            <span class="cat-cap-limit">${cat.capNPR ? `Cap ${formatCurrency(cat.capNPR)}` : 'No budget'}</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:${budgetPct}%;background:${cat.hexColor}"></div>
          </div>
          <div class="cat-subitems-wrap">${subitemsHtml}</div>
        </button>
      `;
    }).join('');

    refreshIcons(matrixGrid);

    matrixGrid.querySelectorAll('.expense-cat-card').forEach((card) => {
      card.addEventListener('click', () => {
        const catName = card.dataset.category;
        document.querySelector('.sidebar-nav [data-view="transactions"]')?.click();
        const txCat = document.getElementById('tx-category-filter');
        if (txCat) {
          txCat.value = catName;
          state.txFilters.category = catName;
          state.txPagination.currentPage = 1;
          renderFullTransactionsTable();
          showToast(`Ledger filtered: ${catName}`, 'info');
        }
      });
    });
  }

  function renderMiniMarketTable() {
    const tbody = document.getElementById('mini-market-tbody');
    if (!tbody) return;
    if (!state.marketAssets.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-muted">Market data is not available right now.</td></tr>';
      return;
    }
    const topAssets = state.marketAssets.slice(0, 6);
    tbody.innerHTML = topAssets.map((asset) => {
      const isPositive = asset.changePct >= 0;
      const sign = isPositive ? '+' : '';
      return `
        <tr>
          <td>
            <div class="ticker-cell">
              <span class="ticker-symbol">${escapeHtml(asset.symbol)}</span>
              ${asset.name !== asset.symbol ? `<span class="ticker-name">${escapeHtml(asset.name)}</span>` : ''}
            </div>
          </td>
          <td class="price tabular" id="ticker-price-${asset.id}">${formatAssetPrice(asset)}</td>
          <td>
            <span class="trend-badge ${isPositive ? 'positive' : 'negative'}" id="ticker-pct-${asset.id}">
              <i data-lucide="${isPositive ? 'trending-up' : 'trending-down'}"></i> ${sign}${asset.changePct.toFixed(2)}%
            </span>
          </td>
          <td class="tabular">${Number(asset.volume || 0).toLocaleString('en-US')}</td>
        </tr>
      `;
    }).join('');
    refreshIcons(tbody);
  }

  function renderFullMarketTable() {
    const tbody = document.getElementById('full-market-tbody');
    const heroContainer = document.getElementById('market-hero-indices');
    const empty = document.getElementById('market-empty');
    if (!tbody) return;

    let filtered = state.marketAssets;
    if (state.marketCategory !== 'all') {
      filtered = filtered.filter((a) => a.category === state.marketCategory);
    }
    if (state.marketSearch.trim()) {
      const q = state.marketSearch.toLowerCase();
      filtered = filtered.filter((a) => a.symbol.toLowerCase().includes(q) || a.name.toLowerCase().includes(q));
    }

    if (heroContainer) {
      const indices = state.marketAssets.filter((a) => a.isIndex);
      heroContainer.innerHTML = indices.map((idx) => {
        const isPos = idx.changePct >= 0;
        return `
          <div class="index-card">
            <span class="index-title">${escapeHtml(idx.symbol)}</span>
            <span class="index-val">${formatAssetPrice(idx)}</span>
            <span class="trend-badge ${isPos ? 'positive' : 'negative'}">
              <i data-lucide="${isPos ? 'trending-up' : 'trending-down'}"></i>
              ${isPos ? '+' : ''}${idx.changePct.toFixed(2)}% (${formatAssetChange(idx)})
            </span>
          </div>
        `;
      }).join('');
      refreshIcons(heroContainer);
    }

    if (empty) {
      empty.textContent = state.marketAssets.length ? 'No scrips match that filter.' : 'Market data is not available right now.';
      empty.classList.toggle('hidden', filtered.length > 0);
    }

    tbody.innerHTML = filtered.map((asset) => {
      const isPositive = asset.changePct >= 0;
      const sign = isPositive ? '+' : '';
      const range = asset.isIndex
        ? `${asset.dayLow.toFixed(1)} – ${asset.dayHigh.toFixed(1)}`
        : `${formatCurrency(asset.dayLow)} – ${formatCurrency(asset.dayHigh)}`;
      return `
        <tr>
          <td>
            <div class="ticker-cell">
              <span class="ticker-symbol">${escapeHtml(asset.symbol)}</span>
              ${asset.name !== asset.symbol ? `<span class="ticker-name">${escapeHtml(asset.name)}</span>` : ''}
            </div>
          </td>
          <td class="tabular text-muted">${state.marketAssets.indexOf(asset) + 1}</td>
          <td class="price tabular font-bold" id="full-price-${asset.id}">${formatAssetPrice(asset)}</td>
          <td class="tabular ${isPositive ? 'positive' : 'negative'}">${formatAssetChange(asset)}</td>
          <td>
            <span class="trend-badge ${isPositive ? 'positive' : 'negative'}" id="full-pct-${asset.id}">
              <i data-lucide="${isPositive ? 'trending-up' : 'trending-down'}"></i> ${sign}${asset.changePct.toFixed(2)}%
            </span>
          </td>
          <td class="tabular text-muted">${range}</td>
          <td class="tabular">${Number(asset.volume || 0).toLocaleString('en-US')}</td>
        </tr>
      `;
    }).join('');

    refreshIcons(tbody);
  }

  function renderRecentTransactions() {
    const tbody = document.getElementById('recent-transactions-tbody');
    if (!tbody) return;
    const recent = state.recentTransactions;
    tbody.innerHTML = recent.length ? recent.map((tx) => {
      const isCredit = tx.type === 'credit';
      const isTransfer = tx.type === 'transfer';
      return `
        <tr>
          <td><strong>${escapeHtml(tx.desc)}</strong></td>
          <td><span class="badge badge-accent">${escapeHtml(tx.category)}</span></td>
          <td class="text-muted">${escapeHtml(tx.date)}</td>
          <td class="tabular ${isCredit ? 'text-emerald' : ''}">${isTransfer ? '↔ ' : isCredit ? '+' : '-'}${formatCurrency(tx.amountNPR)}</td>
          <td><span class="badge ${tx.status === 'Completed' ? 'badge-success' : 'badge-warning'}">${escapeHtml(tx.status)}</span></td>
        </tr>
      `;
    }).join('') : '<tr><td colspan="5" class="text-muted">No transactions yet. Add a transaction to get started.</td></tr>';
  }

  function renderFullTransactionsTable() {
    const tbody = document.getElementById('full-transactions-tbody');
    const paginationContainer = document.getElementById('tx-pagination-btns');
    const countDisplay = document.getElementById('tx-count-display');
    if (!tbody) return;

    const total = state.transactionCount;
    const pageSize = state.txPagination.pageSize;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (state.txPagination.currentPage > totalPages) state.txPagination.currentPage = totalPages;
    const currentPage = state.txPagination.currentPage;
    const startIdx = (currentPage - 1) * pageSize;
    const pagedList = state.transactions;

    if (countDisplay) {
      const endIdx = Math.min(startIdx + pageSize, total);
      countDisplay.textContent = total > 0
        ? `${startIdx + 1}–${endIdx} of ${total}`
        : 'No entries match those filters';
    }

    tbody.innerHTML = pagedList.length ? pagedList.map((tx) => {
      const isCredit = tx.type === 'credit';
      const isTransfer = tx.type === 'transfer';
      return `
        <tr>
          <td class="tabular text-muted">${escapeHtml(tx.date)}</td>
          <td><strong>${escapeHtml(tx.desc)}</strong></td>
          <td><span class="badge badge-accent">${escapeHtml(tx.category)}</span></td>
          <td class="text-muted">${escapeHtml(tx.account)}</td>
          <td class="tabular font-bold ${isCredit ? 'text-emerald' : ''}">${isTransfer ? '↔ ' : isCredit ? '+' : '-'}${formatCurrency(tx.amountNPR)}</td>
          <td><span class="badge ${tx.status === 'Completed' ? 'badge-success' : 'badge-warning'}">${escapeHtml(tx.status)}</span></td>
          <td>
            <button type="button" class="icon-btn-ghost btn-delete-tx" data-id="${escapeHtml(tx.id)}" aria-label="Delete transaction">
              <i data-lucide="trash-2"></i>
            </button>
          </td>
        </tr>
      `;
    }).join('') : '<tr><td colspan="7" class="table-empty">No transactions found. Try changing your filters or add a transaction.</td></tr>';

    if (paginationContainer) {
      let btns = '';
      const visiblePages = [...new Set([1, totalPages, currentPage - 1, currentPage, currentPage + 1])]
        .filter((page) => page >= 1 && page <= totalPages).sort((a, b) => a - b);
      for (const p of visiblePages) {
        btns += `<button type="button" class="page-btn ${p === currentPage ? 'active' : ''}" data-page="${p}">${p}</button>`;
      }
      paginationContainer.innerHTML = btns;
      paginationContainer.querySelectorAll('.page-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.txPagination.currentPage = parseInt(btn.dataset.page, 10);
          loadTransactionPage().catch(() => showToast('Could not load transactions', 'error'));
        });
      });
    }

    refreshIcons(tbody);
    tbody.querySelectorAll('.btn-delete-tx').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!window.confirm('Delete this transaction? It will no longer appear in your ledger.')) return;
        apiRequest(`/api/transactions/${btn.dataset.id}`, { method: 'DELETE' })
          .then(() => {
            notifyOtherTabs();
            return loadLiveLedger();
          })
          .then(() => showToast('Transaction deleted', 'info'))
          .catch((error) => showToast(error.message, 'warning'));
      });
    });
  }

  function renderGoalsAndBudgets() {
    const goalsOverviewContainer = document.getElementById('goals-list-container');
    if (goalsOverviewContainer) {
      goalsOverviewContainer.innerHTML = state.goals.length ? state.goals.map((goal) => {
        const pct = Math.min(100, Math.round((goal.currentNPR / goal.targetNPR) * 100));
        return `
          <div class="goal-item">
            <div class="goal-meta">
              <span class="goal-title">${escapeHtml(goal.title)}</span>
              <span class="goal-numbers">${formatCurrency(goal.currentNPR)} / ${formatCurrency(goal.targetNPR)} (${pct}%)</span>
            </div>
            <div class="progress-track"><div class="progress-fill ${goal.color}" style="width:${pct}%"></div></div>
          </div>
        `;
      }).join('') : '<p class="empty-hint">No goals saved yet.</p>';
    }

    const budgetBarsContainer = document.getElementById('budget-bars-container');
    if (budgetBarsContainer) {
      const configuredBudgets = state.expenseCategories.filter((b) => b.capNPR > 0).slice(0, 5);
      budgetBarsContainer.innerHTML = configuredBudgets.length ? configuredBudgets.map((b) => {
        const pct = Math.min(100, Math.round((b.spentNPR / b.capNPR) * 100));
        const color = pct >= 85 ? 'amber' : 'emerald';
        return `
          <div class="budget-bar-item">
            <div class="budget-bar-header">
              <span class="budget-bar-title">${escapeHtml(b.name)}</span>
              <span class="budget-bar-amt">${formatCurrency(b.spentNPR)} / ${formatCurrency(b.capNPR)} (${pct}%)</span>
            </div>
            <div class="progress-track"><div class="progress-fill ${color}" style="width:${pct}%"></div></div>
          </div>
        `;
      }).join('') : '<p class="empty-hint">No budgets are configured yet.</p>';
    }

    const detailedBudgetGrid = document.getElementById('detailed-budget-container');
    if (detailedBudgetGrid) {
      detailedBudgetGrid.innerHTML = state.expenseCategories.length ? state.expenseCategories.map((b) => {
        const pct = b.capNPR ? Math.min(100, Math.round((b.spentNPR / b.capNPR) * 100)) : 0;
        const remaining = b.capNPR - b.spentNPR;
        return `
          <div class="detailed-budget-card">
            <div class="detailed-budget-top">
              <span class="budget-cat-name">${escapeHtml(b.name)}</span>
              <span class="badge ${!b.capNPR ? 'badge-accent' : pct >= 85 ? 'badge-warning' : 'badge-success'}">${b.capNPR ? `${pct}% used` : 'No budget'}</span>
            </div>
            <div class="tabular font-bold" style="font-size:1.1rem">
              ${formatCurrency(b.spentNPR)}
              <span class="text-muted" style="font-size:0.8rem;font-weight:400"> spent${b.capNPR ? ` / ${formatCurrency(b.capNPR)}` : ''}</span>
            </div>
            <div class="progress-track"><div class="progress-fill" style="width:${b.capNPR ? pct : 0}%;background:${b.hexColor}"></div></div>
            <label class="budget-cap-label" for="budget-cap-${escapeHtml(b.id)}">Monthly budget (NPR)</label>
            <div class="budget-cap-controls">
              <input id="budget-cap-${escapeHtml(b.id)}" type="number" min="0" step="100" inputmode="decimal" value="${b.capNPR || ''}" placeholder="Set amount" aria-label="Monthly budget for ${escapeHtml(b.name)}">
              <button type="button" class="btn btn-sm btn-outline" data-save-budget="${escapeHtml(b.name)}">Save</button>
            </div>
            <span class="text-muted budget-cap-note" aria-live="polite">${b.capNPR ? (remaining >= 0 ? formatCurrency(remaining) + ' remaining' : 'Over by ' + formatCurrency(Math.abs(remaining))) : 'Set a budget to track this category.'}</span>
          </div>
        `;
      }).join('') : '<p class="empty-hint">Add an expense category to start setting monthly caps.</p>';
      detailedBudgetGrid.querySelectorAll('[data-save-budget]').forEach((button) => {
        button.addEventListener('click', () => {
          const categoryName = button.dataset.saveBudget;
          const category = state.expenseCategories.find((item) => item.name === categoryName);
          const input = category && detailedBudgetGrid.querySelector(`#budget-cap-${CSS.escape(category.id)}`);
          const amount = input?.value === '' ? 0 : Number(input?.value);
          if (!input || !Number.isFinite(amount) || amount < 0) {
            showToast('Enter a valid budget of zero or more.', 'error');
            input?.focus();
            return;
          }
          const budgets = loadPersistedBudgets();
          if (amount === 0) delete budgets[categoryName];
          else budgets[categoryName] = amount;
          savePersistedBudgets(budgets);
          state.expenseCategories = state.expenseCategories.map((item) => item.name === categoryName ? { ...item, capNPR: amount } : item);
          renderGoalsAndBudgets();
          updateKpiCards();
          showToast(amount ? 'Monthly budget saved.' : 'Monthly budget removed.', 'success');
        });
      });
    }

    const goalsCardGrid = document.getElementById('goals-card-grid');
    if (goalsCardGrid) {
      goalsCardGrid.innerHTML = state.goals.length ? state.goals.map((goal) => {
        const pct = Math.min(100, Math.round((goal.currentNPR / Math.max(goal.targetNPR, 1)) * 100));
        return `
          <div class="goal-card-box">
            <div class="flex-align-center" style="justify-content:space-between">
              <span class="badge badge-accent">${escapeHtml(goal.date)}</span>
              <span class="badge ${pct >= 100 ? 'badge-success' : 'badge-accent'}">${pct}%</span>
            </div>
            <h3 style="font-size:1rem;font-weight:650">${escapeHtml(goal.title)}</h3>
            <div class="tabular font-bold" style="font-size:1.2rem">
              ${formatCurrency(goal.currentNPR)}
              <span class="text-muted" style="font-size:0.8rem;font-weight:400"> / ${formatCurrency(goal.targetNPR)}</span>
            </div>
            <div class="progress-track"><div class="progress-fill ${goal.color}" style="width:${pct}%"></div></div>
          </div>
        `;
      }).join('') : '<p class="empty-hint">No savings goals yet. Add a goal to start tracking progress.</p>';
    }
  }

  function getThemeColors() {
    const theme = getComputedStyle(document.documentElement);
    return {
      textColor: theme.getPropertyValue('--text-secondary').trim(),
      gridColor: 'rgba(29,41,53,0.1)',
      cardBg: theme.getPropertyValue('--bg-surface-elevated').trim(),
      tooltipBg: theme.getPropertyValue('--bg-surface').trim(),
      tooltipText: theme.getPropertyValue('--text-primary').trim(),
      borderColor: theme.getPropertyValue('--border-medium').trim()
    };
  }

  function setChartEmptyState(canvas, message) {
    if (!canvas) return;
    canvas.hidden = Boolean(message);
    let placeholder = canvas.parentElement.querySelector('.chart-empty-state');
    if (message && !placeholder) {
      placeholder = document.createElement('p');
      placeholder.className = 'chart-empty-state';
      canvas.parentElement.appendChild(placeholder);
    }
    if (placeholder) {
      if (message) placeholder.textContent = message;
      else placeholder.remove();
    }
  }

  function chartAnimationOptions() {
    return {
      duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 520,
      easing: 'easeOutQuart'
    };
  }

  function initPortfolioChart() {
    const ctx = document.getElementById('portfolioChart');
    if (!ctx || !window.Chart) return;
    if (portfolioChartInstance) portfolioChartInstance.destroy();
    const tc = getThemeColors();
    const activeData = state.timeframeData[state.activeTimeframe];
    if (!activeData.values.length || !activeData.hasActivity) {
      portfolioChartInstance = null;
      setChartEmptyState(ctx, 'No posted income or expenses in this period yet. Transfers are excluded.');
      return;
    }
    setChartEmptyState(ctx, '');
    const convertedValues = activeData.values.map((v) => v * state.exchangeRates[state.currentCurrency].rate);
    const canvasCtx = ctx.getContext('2d');
    const gradient = canvasCtx.createLinearGradient(0, 0, 0, 280);
    gradient.addColorStop(0, 'rgba(196, 165, 116, 0.28)');
    gradient.addColorStop(1, 'rgba(196, 165, 116, 0)');

    portfolioChartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels: activeData.labels,
        datasets: [{
          label: 'Net activity',
          data: convertedValues,
          borderColor: PALETTE.brass,
          borderWidth: 2,
          pointBackgroundColor: PALETTE.brass,
          pointBorderColor: tc.cardBg,
          pointRadius: 2,
          pointHoverRadius: 5,
          fill: true,
          backgroundColor: gradient,
          tension: 0.25
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: chartAnimationOptions(),
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: tc.tooltipBg,
            titleColor: tc.tooltipText,
            bodyColor: tc.tooltipText,
            borderColor: tc.borderColor,
            borderWidth: 1,
            callbacks: {
              label: function (context) {
                const sym = state.exchangeRates[state.currentCurrency].symbol;
                return `${sym}${Number(context.raw).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
              }
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { color: tc.textColor, font: { family: 'IBM Plex Sans', size: 11 } } },
          y: {
            grid: { color: tc.gridColor },
            ticks: {
              color: tc.textColor,
              font: { family: 'IBM Plex Mono', size: 11 },
              callback: function (val) {
                const sym = state.exchangeRates[state.currentCurrency].symbol;
                if (state.currentCurrency === 'NPR') {
                  if (val >= 10000000) return `${sym}${(val / 10000000).toFixed(1)} Cr`;
                  if (val >= 100000) return `${sym}${(val / 100000).toFixed(0)} L`;
                }
                if (val >= 1000000) return `${sym}${(val / 1000000).toFixed(1)}M`;
                if (val >= 1000) return `${sym}${(val / 1000).toFixed(0)}k`;
                return `${sym}${val}`;
              }
            }
          }
        }
      }
    });
  }

  function initAssetDonutChart() {
    const ctx = document.getElementById('assetDonutChart');
    if (!ctx || !window.Chart) return;
    if (assetDonutChartInstance) assetDonutChartInstance.destroy();
    if (!state.assetAllocations.length) {
      assetDonutChartInstance = null;
      setChartEmptyState(ctx, 'Add an account balance to see your account mix.');
      return;
    }
    setChartEmptyState(ctx, '');
    const tc = getThemeColors();
    assetDonutChartInstance = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: state.assetAllocations.map((a) => a.name),
        datasets: [{
          data: state.assetAllocations.map((a) => a.amountNPR * state.exchangeRates[state.currentCurrency].rate),
          backgroundColor: state.assetAllocations.map((a) => a.color),
          borderWidth: 2,
          borderColor: tc.cardBg,
          hoverOffset: 4
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: chartAnimationOptions(),
        cutout: '74%',
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: tc.tooltipBg,
            titleColor: tc.tooltipText,
            bodyColor: tc.tooltipText,
            callbacks: {
              label: function (context) {
                const sym = state.exchangeRates[state.currentCurrency].symbol;
                return ` ${context.label}: ${sym}${Number(context.raw).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
              }
            }
          }
        }
      }
    });
  }

  function initAnalyticsCharts() {
    if (!window.Chart) return;
    const tc = getThemeColors();
    const cfCtx = document.getElementById('cashflowChart');
    const cashflowSubtitle = document.getElementById('cashflow-chart-subtitle');
    if (cashflowSubtitle) cashflowSubtitle.textContent = state.analyticsRange === 't12' ? 'Trailing 12 months' : 'Year to date';
    if (cfCtx) {
      if (cashflowChartInstance) cashflowChartInstance.destroy();
      const pack = state.cashflow[state.analyticsRange] || state.cashflow.ytd;
      const hasCashflow = pack.inflow.some((value) => value !== 0) || pack.outflow.some((value) => value !== 0);
      if (!pack.labels.length || !hasCashflow) {
        cashflowChartInstance = null;
        setChartEmptyState(cfCtx, 'No posted income or expenses in this period yet.');
      } else {
        setChartEmptyState(cfCtx, '');
      const curr = state.exchangeRates[state.currentCurrency].rate;
      cashflowChartInstance = new Chart(cfCtx, {
        type: 'bar',
        data: {
          labels: pack.labels,
          datasets: [
            { label: 'Inflow', data: pack.inflow.map((v) => v * curr), backgroundColor: PALETTE.forest, borderRadius: 3 },
            { label: 'Outflow', data: pack.outflow.map((v) => v * curr), backgroundColor: PALETTE.rose, borderRadius: 3 }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: chartAnimationOptions(),
          plugins: {
            legend: { labels: { color: tc.textColor, font: { family: 'IBM Plex Sans', size: 12 } } },
            tooltip: { backgroundColor: tc.tooltipBg, titleColor: tc.tooltipText, bodyColor: tc.tooltipText }
          },
          scales: {
            x: { grid: { display: false }, ticks: { color: tc.textColor } },
            y: {
              grid: { color: tc.gridColor },
              ticks: {
                color: tc.textColor,
                callback: (v) => {
                  const sym = state.exchangeRates[state.currentCurrency].symbol;
                  if (state.currentCurrency === 'NPR') return `${sym}${(v / 100000).toFixed(0)} L`;
                  return `${sym}${(v / 1000).toFixed(0)}k`;
                }
              }
            }
          }
        }
      });
      }
    }

    const expCatCtx = document.getElementById('expenseCategoryChart');
    if (expCatCtx) {
      if (expenseCatChartInstance) expenseCatChartInstance.destroy();
      const activeExpenseCategories = state.expenseCategories.filter((category) => category.spentNPR > 0);
      if (!activeExpenseCategories.length) {
        expenseCatChartInstance = null;
        setChartEmptyState(expCatCtx, 'No posted expenses in this month yet.');
      } else {
        setChartEmptyState(expCatCtx, '');
      expenseCatChartInstance = new Chart(expCatCtx, {
        type: 'doughnut',
        data: {
          labels: activeExpenseCategories.map((c) => c.name),
          datasets: [{
            data: activeExpenseCategories.map((c) => c.spentNPR * state.exchangeRates[state.currentCurrency].rate),
            backgroundColor: activeExpenseCategories.map((c) => c.hexColor),
            borderColor: tc.cardBg,
            borderWidth: 2
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: chartAnimationOptions(),
          plugins: {
            legend: { position: 'right', labels: { color: tc.textColor, font: { size: 10 }, boxWidth: 10 } },
            tooltip: {
              backgroundColor: tc.tooltipBg,
              titleColor: tc.tooltipText,
              bodyColor: tc.tooltipText
            }
          }
        }
      });
      }
    }


  }

  function refreshAllCharts() {
    initPortfolioChart();
    initAssetDonutChart();
    if (state.currentView === 'analytics') initAnalyticsCharts();
  }

  function startLiveMarketFeed() {
    if (marketTickTimer) clearInterval(marketTickTimer);
    marketTickTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      loadMarketData().catch(() => {});
    }, 15000);
  }

  function handleLedgerRefreshFailure(error) {
    if (error?.status === 401) {
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      stopLiveMarketFeed();
      ledgerEventSource?.close();
      ledgerEventSource = null;
      showAuth();
      return;
    }
    const status = document.getElementById('sync-status');
    if (status) {
      const offline = navigator.onLine === false;
      status.textContent = offline ? 'Offline · showing last update' : 'Update failed · retrying';
      status.parentElement?.setAttribute('data-state', offline ? 'offline' : 'stale');
      status.parentElement?.removeAttribute('aria-busy');
    }
  }

  async function refreshDataNow() {
    if (document.visibilityState !== 'visible' || !state.user) return;
    const status = document.getElementById('sync-status');
    const refreshButton = document.getElementById('btn-refresh-data');
    if (refreshButton) {
      refreshButton.disabled = true;
      refreshButton.classList.add('is-refreshing');
      refreshButton.setAttribute('aria-busy', 'true');
    }
    if (status) {
      status.textContent = 'Checking for updates…';
      status.parentElement?.setAttribute('data-state', 'updating');
    }
    try {
      await Promise.all([loadLiveLedger(), loadMarketData()]);
    } catch (error) {
      handleLedgerRefreshFailure(error);
    } finally {
      if (refreshButton) {
        refreshButton.disabled = false;
        refreshButton.classList.remove('is-refreshing');
        refreshButton.removeAttribute('aria-busy');
      }
    }
  }

  function notifyOtherTabs() {
    if (ledgerChannel) {
      ledgerChannel.postMessage({ type: 'ledger-changed' });
      return;
    }
    writeBrowserStorage('localStorage', 'finsight_ledger_updated', String(Date.now()));
  }

  function stopLiveMarketFeed() {
    if (marketTickTimer) {
      clearInterval(marketTickTimer);
      marketTickTimer = null;
    }
  }

  function startLedgerEvents() {
    ledgerEventSource?.close();
    if (!("EventSource" in window)) return;
    ledgerEventSource = new EventSource('/api/events');
    ledgerEventSource.addEventListener('ledger', () => {
      if (state.user && document.visibilityState === 'visible') {
        loadLiveLedger().catch(handleLedgerRefreshFailure);
      }
    });
    ledgerEventSource.onerror = () => {
      const status = document.getElementById('sync-status');
      if (status && state.user && navigator.onLine === false) {
        status.textContent = 'Offline · showing last update';
        status.parentElement?.setAttribute('data-state', 'offline');
      }
    };
  }
  async function exportTransactionsToCSV() {
    let transactions;
    try { transactions = (await loadAllTransactions()).map(transactionView); }
    catch (error) { showToast('Could not export transactions', 'error'); return; }
    const headers = ['id', 'date', 'description', 'category', 'account', 'amount_npr', 'type', 'status'];
    const lines = [headers.join(',')];
    // CSV quoting protects delimiters; neutralizing a leading formula marker
    // also prevents spreadsheet applications from evaluating user supplied text.
    function csvCell(value) {
      let text = String(value ?? '');
      if (/^[\u0000-\u0020]*[=+@-]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    }
    transactions.forEach((t) => {
      const cells = [
        t.id, t.date, t.desc, t.category, t.account, t.amountNPR.toFixed(2), t.type, t.status
      ].map(csvCell);
      lines.push(cells.join(','));
    });
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `finsight-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('CSV downloaded', 'success');
  }

  function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    lastModalTrigger = document.activeElement;
    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');
    const first = modal.querySelector('input, select, button');
    if (first) first.focus();
  }

  function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal?.classList.contains('active')) return;
    modal.classList.remove('active');
    modal.setAttribute('aria-hidden', 'true');
    if (lastModalTrigger?.isConnected) lastModalTrigger.focus();
    lastModalTrigger = null;
  }

  function closeAllModals() {
    const modal = document.querySelector('.modal-overlay.active');
    if (modal) closeModal(modal.id);
  }

  function setupAuthListeners() {
    // SECURITY: Removed URL-based mode detection to prevent session confusion
    // Registration is now handled on the login page via toggle button
    // This prevents the vulnerability where clicking "create account" would
    // redirect to dashboard with existing session instead of showing registration form
    let registering = false;
    const nameGroup = document.getElementById('auth-name-group');
    const nameInput = document.getElementById('auth-name');
    const passwordInput = document.getElementById('auth-password');
    const heading = document.getElementById('auth-heading');
    const lead = document.getElementById('auth-lead');
    const submit = document.getElementById('auth-submit');
    const modeToggle = document.getElementById('auth-mode-toggle');

    function applyAuthMode(nextRegistering) {
      registering = nextRegistering;
      nameGroup?.classList.toggle('hidden', !registering);
      if (nameInput) nameInput.required = registering;
      if (passwordInput) passwordInput.autocomplete = registering ? 'new-password' : 'current-password';
      if (heading) heading.textContent = registering ? 'Create your workspace' : 'Sign in to your workspace';
      if (lead) lead.textContent = registering ? 'Start with an empty, private ledger. You can add accounts and transactions next.' : 'Your financial records are stored in your own account.';
      if (submit) submit.textContent = registering ? 'Create account' : 'Sign in';
      if (modeToggle) modeToggle.textContent = registering ? 'Already have an account? Sign in' : 'Create a new account';
      setFormError('auth-error', '');
    }

    applyAuthMode(registering);

    modeToggle?.addEventListener('click', () => {
      applyAuthMode(!registering);
    });
    document.getElementById('auth-form')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      setFormError('auth-error', '');
      const payload = {
        email: document.getElementById('auth-email').value.trim(),
        password: passwordInput.value
      };
      if (registering) payload.name = nameInput.value.trim();
      submit.disabled = true;
      try {
        const session = await apiRequest(registering ? '/api/auth/register' : '/api/auth/login', {
          method: 'POST', body: JSON.stringify(payload)
        });

        if (registering) {
          // SECURITY: Registration no longer auto-logs in user
          // Show success message and switch to login mode
          setFormError('auth-error', 'Account created successfully! Please sign in with your credentials.', true);
          applyAuthMode(false); // Switch to login mode
          // Clear the error after 3 seconds
          setTimeout(() => setFormError('auth-error', ''), 3000);
        } else {
          // Login - proceed to app
          state.user = session.user;
          await enterApp();
        }
      } catch (error) {
        setFormError('auth-error', error.message || 'Unable to sign in. Check your details and try again.');
      } finally {
        submit.disabled = false;
      }
    });
    document.getElementById('btn-logout')?.addEventListener('click', async () => {
      try {
        await apiRequest('/api/auth/logout', { method: 'POST' });
      } catch (error) {
        if (error.status !== 401) {
          showToast('Sign out could not be confirmed. Check your connection and retry.', 'warning');
          return;
        }
      }
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      stopLiveMarketFeed();
      ledgerEventSource?.close();
      ledgerEventSource = null;
      showAuth();
    });
  }

  async function enterApp() {
    showApp();
    try {
      await loadLiveLedger();
    } catch (error) {
      handleLedgerRefreshFailure(error);
      if (error?.status === 401) return;
    } finally {
      document.getElementById('dashboard-skeleton')?.remove();
    }
    loadMarketData().catch(() => {});
    refreshIcons();
    animateKpiCards();
    renderMiniMarketTable();
    renderFullMarketTable();
    startLiveMarketFeed();
    startLedgerEvents();
    whenChartReady(() => {
      initPortfolioChart();
      initAssetDonutChart();
    });
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !state.user) return;
      loadLiveLedger().catch(handleLedgerRefreshFailure);
    }, 60000);
  }

  function setupEventListeners() {
    const navItems = document.querySelectorAll('.sidebar-nav .nav-item[data-view]');
    const sidebar = document.getElementById('sidebar');
    const sidebarToggle = document.getElementById('sidebar-toggle');
    document.getElementById('btn-refresh-data')?.addEventListener('click', refreshDataNow);
    document.getElementById('recurring-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = document.getElementById('recurring-name').value.trim();
      const amount = Number(document.getElementById('recurring-amount').value);
      const date = document.getElementById('recurring-date').value;
      if (!name || !Number.isFinite(amount) || amount <= 0 || !date) return;
      state.recurrings.push({
        id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, name, amount,
        type: document.getElementById('recurring-type').value,
        cadence: document.getElementById('recurring-cadence').value,
        date, accountId: Number(document.getElementById('recurring-account').value)
      });
      savePersistedRecurrings();
      event.target.reset();
      const dateInput = document.getElementById('recurring-date');
      if (dateInput) dateInput.value = new Date().toISOString().slice(0, 10);
      renderRecurringForecast();
      showToast('Recurring plan added', 'success');
    });
    document.getElementById('recurring-list')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-remove-recurring]');
      if (!button) return;
      state.recurrings = state.recurrings.filter((item) => item.id !== button.dataset.removeRecurring);
      savePersistedRecurrings();
      renderRecurringForecast();
      showToast('Recurring plan removed', 'success');
    });
    ledgerChannel?.addEventListener('message', (event) => {
      if (event.data?.type !== 'ledger-changed' || !state.user) return;
      loadLiveLedger().catch(handleLedgerRefreshFailure);
    });
    window.addEventListener('storage', (event) => {
      if (event.key === 'finsight_ledger_updated' && state.user) loadLiveLedger().catch(handleLedgerRefreshFailure);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.user) refreshDataNow();
    });
    window.addEventListener('online', refreshDataNow);
    window.addEventListener('offline', () => {
      const status = document.getElementById('sync-status');
      if (status && state.user) {
        status.textContent = 'Offline · showing last update';
        status.parentElement?.setAttribute('data-state', 'offline');
      }
    });
    const closeSidebar = () => {
      sidebar?.classList.remove('open');
      sidebarToggle?.setAttribute('aria-expanded', 'false');
      sidebarToggle?.setAttribute('aria-label', 'Open menu');
      if (sidebarToggle) {
        sidebarToggle.innerHTML = '<i data-lucide="menu" aria-hidden="true"></i>';
        refreshIcons(sidebarToggle);
      }
    };
    navItems.forEach((item) => {
      item.addEventListener('click', () => {
        const targetView = item.dataset.view;
        if (targetView === 'transfer-modal-trigger') {
          openModal('transfer-modal');
          return;
        }
        if (targetView === 'reports') {
          exportTransactionsToCSV();
          return;
        }
        navItems.forEach((n) => {
          if (n.dataset.view !== 'transfer-modal-trigger' && n.dataset.view !== 'reports') {
            n.classList.remove('active');
            n.removeAttribute('aria-current');
          }
        });
        item.classList.add('active');
        item.setAttribute('aria-current', 'page');
        document.querySelectorAll('.view-panel').forEach((panel) => panel.classList.remove('active'));
        const activePanel = document.getElementById(`view-${targetView}`);
        if (activePanel) {
          activePanel.classList.add('active');
          state.currentView = targetView;
          if (targetView === 'analytics') initAnalyticsCharts();
          if (targetView === 'markets') renderFullMarketTable();
          if (targetView === 'transactions') renderFullTransactionsTable();
          if (targetView === 'accounts') renderAccounts();
          if (targetView === 'budgets') {
            renderGoalsAndBudgets();
            updateKpiCards();
          }
        }
        closeSidebar();
      });
    });

    document.getElementById('btn-view-all-markets')?.addEventListener('click', () => {
      document.querySelector('.sidebar-nav [data-view="markets"]')?.click();
    });
    document.getElementById('btn-view-budgets')?.addEventListener('click', () => {
      document.querySelector('.sidebar-nav [data-view="budgets"]')?.click();
    });
    document.getElementById('btn-view-all-transactions')?.addEventListener('click', () => {
      document.querySelector('.sidebar-nav [data-view="transactions"]')?.click();
    });

    document.querySelectorAll('#timeframe-selector .time-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#timeframe-selector .time-btn').forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-pressed', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
        state.activeTimeframe = btn.dataset.time;
        initPortfolioChart();
      });
    });

    document.querySelectorAll('#analytics-range .btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#analytics-range .btn').forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-pressed', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
        state.analyticsRange = btn.dataset.range;
        initAnalyticsCharts();
      });
    });

    sidebarToggle?.addEventListener('click', () => {
      const open = !sidebar?.classList.contains('open');
      sidebar?.classList.toggle('open', open);
      sidebarToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      sidebarToggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
      sidebarToggle.innerHTML = `<i data-lucide="${open ? 'x' : 'menu'}" aria-hidden="true"></i>`;
      refreshIcons(sidebarToggle);
    });
    document.addEventListener('click', (event) => {
      if (sidebar?.classList.contains('open') && !sidebar.contains(event.target) && !sidebarToggle?.contains(event.target)) closeSidebar();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && sidebar?.classList.contains('open')) {
        closeSidebar();
        sidebarToggle?.focus();
      }
    });

    document.getElementById('btn-open-add-modal')?.addEventListener('click', () => openModal('add-tx-modal'));
    document.getElementById('btn-add-transaction-ledger')?.addEventListener('click', () => openModal('add-tx-modal'));
    document.getElementById('btn-close-tx-modal')?.addEventListener('click', () => closeModal('add-tx-modal'));
    document.getElementById('btn-cancel-tx-modal')?.addEventListener('click', () => closeModal('add-tx-modal'));
    document.getElementById('btn-add-account')?.addEventListener('click', () => openModal('add-account-modal'));
    document.getElementById('btn-close-account-modal')?.addEventListener('click', () => closeModal('add-account-modal'));
    document.getElementById('btn-cancel-account-modal')?.addEventListener('click', () => closeModal('add-account-modal'));
    const startTransfer = () => {
      if (state.accounts.length < 2) {
        document.querySelector('.sidebar-nav [data-view="accounts"]')?.click();
        showToast('Add another account before moving funds between accounts.', 'info');
        return;
      }
      openModal('transfer-modal');
    };
    document.getElementById('btn-quick-transfer')?.addEventListener('click', startTransfer);
    document.getElementById('btn-quick-transfer-nav')?.addEventListener('click', startTransfer);
    document.getElementById('btn-export-statement-nav')?.addEventListener('click', exportTransactionsToCSV);
    document.getElementById('btn-close-transfer-modal')?.addEventListener('click', () => closeModal('transfer-modal'));
    document.getElementById('btn-cancel-transfer-modal')?.addEventListener('click', () => closeModal('transfer-modal'));
    document.getElementById('btn-add-goal')?.addEventListener('click', () => openModal('goal-modal'));
    document.getElementById('btn-open-create-goal')?.addEventListener('click', () => openModal('goal-modal'));
    document.getElementById('btn-close-goal-modal')?.addEventListener('click', () => closeModal('goal-modal'));
    document.getElementById('btn-cancel-goal-modal')?.addEventListener('click', () => closeModal('goal-modal'));

    document.querySelectorAll('.modal-overlay').forEach((overlay) => {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeModal(overlay.id);
      });
    });
    document.addEventListener('keydown', (e) => {
      const activeModal = document.querySelector('.modal-overlay.active');
      if (!activeModal) return;
      if (e.key === 'Escape') {
        closeAllModals();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusable = [...activeModal.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')]
        .filter((element) => element.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });

    document.getElementById('add-tx-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      setFormError('tx-form-error', '');
      const desc = document.getElementById('tx-desc').value.trim();
      const amount = document.getElementById('tx-amount').value;
      const uiType = document.getElementById('tx-type').value;
      const categoryId = Number(document.getElementById('tx-category').value);
      const accountId = Number(document.getElementById('tx-account').value);
      const date = document.getElementById('tx-date').value || new Date().toISOString().slice(0, 10);
      const status = document.getElementById('tx-status').value;
      const category = state.categories.find((item) => item.id === categoryId);

      if (!desc) return setFormError('tx-form-error', 'Add a description.');
      if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(amount) || Number(amount) <= 0) {
        return setFormError('tx-form-error', 'Enter an amount greater than zero with no more than two decimal places.');
      }
      if (uiType === 'credit' && category?.type !== 'income') {
        return setFormError('tx-form-error', 'Choose an income category for this transaction.');
      }
      if (uiType === 'debit' && category?.type !== 'expense') {
        return setFormError('tx-form-error', 'Choose an expense category for this transaction.');
      }
      const accountName = state.accounts.find((account) => account.id === accountId)?.name || 'Account';
      const optimistic = {
        id: `optimistic-${Date.now()}`,
        date,
        desc,
        category: category?.name || 'Uncategorized',
        account: accountName,
        amountNPR: Number(amount),
        type: uiType === 'credit' ? 'credit' : 'debit',
        status: status === 'Completed' ? 'Completed' : 'Pending'
      };
      state.transactions.unshift(optimistic);
      state.recentTransactions.unshift(optimistic);
      state.recentTransactions = state.recentTransactions.slice(0, 6);
      state.transactionCount += 1;
      state.txPagination.currentPage = 1;
      renderFullTransactionsTable();
      renderRecentTransactions();
      apiRequest('/api/transactions', {
        method: 'POST',
        body: JSON.stringify({
          account_id: accountId,
          category_id: categoryId,
          type: uiType === 'credit' ? 'income' : 'expense',
          amount,
          currency: state.accounts.find((account) => account.id === accountId)?.currency || 'NPR',
          description: desc,
          merchant: desc,
          transaction_date: date,
          status: status === 'Completed' ? 'posted' : 'pending'
        })
      }).then(async () => {
        notifyOtherTabs();
        await loadLiveLedger();
        closeModal('add-tx-modal');
        e.target.reset();
        document.getElementById('tx-date').value = new Date().toISOString().slice(0, 10);
        showToast('Transaction added', 'success');
      }).catch((error) => {
        state.transactions = state.transactions.filter((transaction) => transaction.id !== optimistic.id);
        state.recentTransactions = state.recentTransactions.filter((transaction) => transaction.id !== optimistic.id);
        state.transactionCount = Math.max(0, state.transactionCount - 1);
        renderFullTransactionsTable();
        renderRecentTransactions();
        setFormError('tx-form-error', error.message);
      });
    });

    document.getElementById('add-account-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      setFormError('account-form-error', '');
      const openingBalance = document.getElementById('account-opening-balance').value;
      if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(openingBalance)) {
        return setFormError('account-form-error', 'Enter a valid opening balance with no more than two decimal places.');
      }
      apiRequest('/api/accounts', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('account-name').value.trim(),
          account_type: document.getElementById('account-type').value,
          institution: document.getElementById('account-institution').value.trim() || null,
          opening_balance: openingBalance,
          currency: 'NPR'
        })
      }).then(async () => {
        notifyOtherTabs();
        await loadLiveLedger();
        closeModal('add-account-modal');
        e.target.reset();
        document.getElementById('account-opening-balance').value = '0.00';
        showToast('Account added', 'success');
      }).catch((error) => setFormError('account-form-error', error.message));
    });

    document.getElementById('transfer-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      setFormError('transfer-form-error', '');
      const from = Number(document.getElementById('transfer-from').value);
      const to = Number(document.getElementById('transfer-to').value);
      const amount = document.getElementById('transfer-amount').value;
      const note = document.getElementById('transfer-note').value.trim() || 'Internal move';
      if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(amount) || Number(amount) <= 0) {
        return setFormError('transfer-form-error', 'Enter an amount greater than zero with no more than two decimal places.');
      }
      if (from === to) {
        return setFormError('transfer-form-error', 'Pick two different accounts.');
      }
      apiRequest('/api/transactions', {
        method: 'POST',
        body: JSON.stringify({
          account_id: from, destination_account_id: to, type: 'transfer', amount,
          currency: state.accounts.find((account) => account.id === from)?.currency || 'NPR',
          description: note, transaction_date: new Date().toISOString().slice(0, 10)
        })
      }).then(async () => {
        notifyOtherTabs();
        await loadLiveLedger();
        closeModal('transfer-modal');
        e.target.reset();
        showToast('Transfer recorded without changing total balance', 'success');
      }).catch((error) => setFormError('transfer-form-error', error.message));
    });

    document.getElementById('goal-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      setFormError('goal-form-error', '');
      const title = document.getElementById('goal-name').value.trim();
      const targetNPR = parseFloat(document.getElementById('goal-target').value);
      const currentNPR = parseFloat(document.getElementById('goal-current').value);
      const date = document.getElementById('goal-target-date').value;
      if (!title) return setFormError('goal-form-error', 'Enter a name for this savings goal.');
      if (!Number.isFinite(targetNPR) || targetNPR <= 0) {
        return setFormError('goal-form-error', 'Target must be greater than zero.');
      }
      if (!Number.isFinite(currentNPR) || currentNPR < 0) {
        return setFormError('goal-form-error', 'Saved amount cannot be negative.');
      }
      if (currentNPR > targetNPR) {
        return setFormError('goal-form-error', 'Saved amount cannot exceed the target.');
      }
      state.goals.push({ id: `g-${Date.now()}`, title, targetNPR, currentNPR, date, color: 'emerald' });
      savePersistedGoals();
      renderGoalsAndBudgets();
      closeModal('goal-modal');
      e.target.reset();
      showToast('Milestone saved', 'success');
    });

    document.getElementById('tx-type')?.addEventListener('change', () => {
      updateTxCategoryOptions();
    });

    const txSearch = document.getElementById('tx-search-input');
    const txCat = document.getElementById('tx-category-filter');
    const txType = document.getElementById('tx-type-filter');
    const txStatus = document.getElementById('tx-status-filter');

    function applyTxFilters() {
      state.txFilters.search = txSearch?.value || '';
      state.txFilters.category = txCat?.value || 'all';
      state.txFilters.type = txType?.value || 'all';
      state.txFilters.status = txStatus?.value || 'all';
      state.txPagination.currentPage = 1;
      loadTransactionPage().catch(() => showToast('Could not load transactions', 'error'));
    }

    txSearch?.addEventListener('input', debounce(applyTxFilters));
    txCat?.addEventListener('change', applyTxFilters);
    txType?.addEventListener('change', applyTxFilters);
    txStatus?.addEventListener('change', applyTxFilters);
    document.getElementById('btn-reset-filters')?.addEventListener('click', () => {
      if (txSearch) txSearch.value = '';
      if (txCat) txCat.value = 'all';
      if (txType) txType.value = 'all';
      if (txStatus) txStatus.value = 'all';
      applyTxFilters();
    });

    const globalSearch = document.getElementById('global-search');
    const globalSearchToggle = document.getElementById('global-search-toggle');
    const topbar = document.querySelector('.topbar');
    globalSearch?.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        globalSearch.value = '';
        globalSearch.blur();
        topbar?.classList.remove('search-open');
        globalSearchToggle?.setAttribute('aria-expanded', 'false');
        globalSearchToggle?.setAttribute('aria-label', 'Open search');
        return;
      }
      if (event.key !== 'Enter') return;
      const q = globalSearch.value.toLowerCase().trim();
      if (!q) return;
      const looksLikeTicker = state.marketAssets.some(
        (asset) => asset.symbol.toLowerCase() === q || asset.name.toLowerCase().includes(q)
      );
      if (looksLikeTicker) {
        document.querySelector('.sidebar-nav [data-view="markets"]')?.click();
        const marketSearchInput = document.getElementById('market-search');
        if (marketSearchInput) {
          marketSearchInput.value = q;
          state.marketSearch = q;
          renderFullMarketTable();
          marketSearchInput.focus();
        }
      } else {
        document.querySelector('.sidebar-nav [data-view="transactions"]')?.click();
        if (txSearch) {
          txSearch.value = globalSearch.value.trim();
          applyTxFilters();
          txSearch.focus();
        }
      }
      topbar?.classList.remove('search-open');
      globalSearchToggle?.setAttribute('aria-expanded', 'false');
      globalSearchToggle?.setAttribute('aria-label', 'Open search');
    });
    globalSearchToggle?.addEventListener('click', () => {
      const open = !topbar?.classList.contains('search-open');
      topbar?.classList.toggle('search-open', open);
      globalSearchToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      globalSearchToggle.setAttribute('aria-label', open ? 'Close search' : 'Open search');
      if (open) globalSearch?.focus();
    });

    document.getElementById('market-search')?.addEventListener('input', debounce((e) => {
      state.marketSearch = e.target.value;
      renderFullMarketTable();
    }));

    document.querySelectorAll('#market-category-filters .filter-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('#market-category-filters .filter-pill').forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        state.marketCategory = pill.dataset.cat;
        renderFullMarketTable();
      });
    });

    document.getElementById('btn-export-transactions-csv')?.addEventListener('click', exportTransactionsToCSV);

    const dateEl = document.getElementById('current-date-display');
    if (dateEl) {
      dateEl.textContent = new Date().toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
    }
    const today = new Date().toISOString().slice(0, 10);
    const txDateInput = document.getElementById('tx-date');
    if (txDateInput) txDateInput.value = today;
    const goalDate = document.getElementById('goal-target-date');
    if (goalDate && !goalDate.value) goalDate.min = today;
    const recurringDate = document.getElementById('recurring-date');
    if (recurringDate && !recurringDate.value) recurringDate.value = today;
  }

  function whenChartReady(fn, tries) {
    if (window.Chart) {
      fn();
      return;
    }
    if ((tries || 0) > 40) return;
    setTimeout(() => whenChartReady(fn, (tries || 0) + 1), 50);
  }

  /* ═══════════════════════════════════════════════
     ANIMATED FINANCE BACKGROUND CANVAS
     ═══════════════════════════════════════════════ */

  function animateValue(el, start, end, duration, formatter) {
    if (!el) return;
    const startTime = performance.now();
    function tick(now) {
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = start + (end - start) * eased;
      el.textContent = formatter(current);
      if (progress < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  let kpiAnimated = false;

  function animateKpiCards() {
    if (kpiAnimated) {
      updateKpiCards();
      return;
    }
    kpiAnimated = true;
    const netWorthEl = document.getElementById('kpi-net-worth-val');
    const incomeEl = document.getElementById('kpi-income-val');
    const expenseEl = document.getElementById('kpi-expense-val');
    const savingsEl = document.getElementById('kpi-savings-val');

    if (netWorthEl) {
      animateValue(netWorthEl, 0, state.metrics.netWorthNPR, 1200, (v) => formatCurrency(v));
    }
    if (incomeEl) {
      animateValue(incomeEl, 0, state.metrics.monthlyIncomeNPR, 1000, (v) => formatCurrency(v));
    }
    if (expenseEl) {
      animateValue(expenseEl, 0, state.metrics.monthlyExpenseNPR, 1000, (v) => formatCurrency(v));
    }
    if (savingsEl) {
      animateValue(savingsEl, 0, state.metrics.savingsRate, 800, (v) => `${v.toFixed(1)}%`);
    }
  }

  function init() {
    removeLegacyLocalAuthData();
    setupAuthListeners();
    setupEventListeners();
    refreshIcons();
    initScrollFeatures();
    apiRequest('/api/auth/session').then((session) => {
      if (!session?.authenticated) {
        state.user = null;
        showAuth();
        return;
      }
      state.user = session.user;
      return enterApp();
    }).catch(() => {
      state.user = null;
      showAuth();
    });
  }

  function initScrollFeatures() {
    const scrollProgress = document.getElementById('scroll-progress');
    const backToTop = document.getElementById('back-to-top');
    const floatingContact = document.querySelector('.floating-contact-btn');

    // Scroll progress bar
    window.addEventListener('scroll', () => {
      const scrollTop = window.scrollY;
      const docHeight = document.documentElement.scrollHeight - window.innerHeight;
      const scrollPercent = docHeight > 0 ? (scrollTop / docHeight) * 100 : 0;
      scrollProgress.style.width = scrollPercent + '%';

      // Back to top button visibility
      if (scrollTop > 300) {
        backToTop.classList.add('visible');
        floatingContact.classList.add('visible');
      } else {
        backToTop.classList.remove('visible');
        floatingContact.classList.remove('visible');
      }
    });

    // Back to top click handler
    backToTop.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
