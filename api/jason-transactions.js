const crypto = require('node:crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function tokenMatches(received, expected) {
  if (!received || !expected) return false;
  const a = crypto.createHash('sha256').update(received).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function validDate(value) {
  if (!DATE_RE.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function supabaseRequest(path, options = {}) {
  const baseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const response = await fetch(`${baseUrl.replace(/\/$/, '')}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  return { response, data };
}


function formatTransaction(row) {
  return {
    id: row.id,
    type: row.type,
    description: row.description,
    amount: Number(row.amount),
    date: row.date,
    category: row.category,
    note: row.note || '',
    forecast: Boolean(row.forecast),
    rule_id: row.rule_id || null,
    rule_idx: row.rule_idx ?? null,
    overridden: Boolean(row.overridden),
    ignore_balance: Boolean(row.ignore_balance),
  };
}

async function categoryExists(userId, type, category) {
  const query = new URLSearchParams({
    select: 'name',
    user_id: `eq.${userId}`,
    type: `eq.${type}`,
    name: `eq.${category}`,
    limit: '1',
  });
  const result = await supabaseRequest(`categories?${query}`);
  if (!result.response.ok) return null;
  return Array.isArray(result.data) && result.data.length > 0;
}

async function updateTransaction(userId, update) {
  const id = cleanText(update && update.id, 36);
  const changes = update && update.changes;
  if (!UUID_RE.test(id) || !changes || typeof changes !== 'object' || Array.isArray(changes)) {
    return { id: id || null, ok: false, error: 'invalid_update' };
  }

  const allowed = ['type', 'description', 'amount', 'date', 'category', 'note'];
  const keys = Object.keys(changes);
  if (keys.length === 0 || keys.some((key) => !allowed.includes(key))) {
    return { id, ok: false, error: 'invalid_changes' };
  }

  const existingQuery = new URLSearchParams({
    select: 'id,type,description,amount,date,category,note,forecast,rule_id,rule_idx,overridden,ignore_balance',
    id: `eq.${id}`,
    user_id: `eq.${userId}`,
    limit: '1',
  });
  const existingResult = await supabaseRequest(`transactions?${existingQuery}`);
  if (!existingResult.response.ok) return { id, ok: false, error: 'lookup_failed' };
  if (!Array.isArray(existingResult.data) || existingResult.data.length === 0) {
    return { id, ok: false, error: 'transaction_not_found' };
  }
  const existing = existingResult.data[0];
  const patch = {};

  if ('type' in changes) {
    if (!['income', 'expense'].includes(changes.type)) return { id, ok: false, error: 'invalid_type' };
    patch.type = changes.type;
  }
  if ('description' in changes) {
    patch.description = cleanText(changes.description, 200);
    if (!patch.description) return { id, ok: false, error: 'invalid_description' };
  }
  if ('category' in changes) {
    patch.category = cleanText(changes.category, 80);
    if (!patch.category) return { id, ok: false, error: 'invalid_category' };
  }
  if ('note' in changes) patch.note = cleanText(changes.note, 500);
  if ('date' in changes) {
    patch.date = cleanText(changes.date, 10);
    if (!validDate(patch.date)) return { id, ok: false, error: 'invalid_date' };
  }
  if ('amount' in changes) {
    const amount = Number(changes.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
      return { id, ok: false, error: 'invalid_amount' };
    }
    patch.amount = Math.round(amount * 100) / 100;
  }

  const finalType = patch.type || existing.type;
  const finalCategory = patch.category || existing.category;
  if ('type' in patch || 'category' in patch) {
    const exists = await categoryExists(userId, finalType, finalCategory);
    if (exists === null) return { id, ok: false, error: 'category_check_failed' };
    if (!exists) return { id, ok: false, error: 'category_not_found' };
  }

  if (existing.rule_id) patch.overridden = true;

  const updateQuery = new URLSearchParams({
    id: `eq.${id}`,
    user_id: `eq.${userId}`,
    select: 'id,type,description,amount,date,category,note,forecast,rule_id,rule_idx,overridden,ignore_balance',
  });
  const updateResult = await supabaseRequest(`transactions?${updateQuery}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });
  if (!updateResult.response.ok || !Array.isArray(updateResult.data) || !updateResult.data[0]) {
    return { id, ok: false, error: 'update_failed' };
  }
  return { id, ok: true, transaction: formatTransaction(updateResult.data[0]) };
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
    return send(res, 405, { error: 'method_not_allowed' });
  }

  const {
    JASON_API_TOKEN,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    FINANCE_USER_ID,
  } = process.env;

  if (!JASON_API_TOKEN || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !FINANCE_USER_ID) {
    return send(res, 500, { error: 'server_not_configured' });
  }

  const authorization = req.headers.authorization || '';
  const receivedToken = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : '';
  if (!tokenMatches(receivedToken, JASON_API_TOKEN)) {
    return send(res, 401, { error: 'unauthorized' });
  }

  if (req.method === 'GET') {
    if (!UUID_RE.test(FINANCE_USER_ID)) return send(res, 400, { error: 'invalid_id' });
    const url = new URL(req.url || '/', 'https://placeholder.local');
    const from = cleanText(url.searchParams.get('from') || '', 10);
    const to = cleanText(url.searchParams.get('to') || '', 10);
    const requestedLimit = Number(url.searchParams.get('limit') || 200);
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 500)
      : 200;
    if ((from && !validDate(from)) || (to && !validDate(to))) {
      return send(res, 400, { error: 'invalid_date_range' });
    }
    try {
      const query = new URLSearchParams({
        select: 'id,type,description,amount,date,category,note,forecast,rule_id,rule_idx,overridden,ignore_balance',
        user_id: `eq.${FINANCE_USER_ID}`,
        order: 'date.asc,id.asc',
        limit: String(limit),
        offset: String(Math.max(0, Number(url.searchParams.get('offset') || 0) || 0)),
      });
      if (from) query.append('date', `gte.${from}`);
      if (to) query.append('date', `lte.${to}`);
      let result = await supabaseRequest(`transactions?${query}`);
      if (!result.response.ok) { query.set('select', 'id,type,description,amount,date,category,note,forecast,rule_id,rule_idx,overridden'); result = await supabaseRequest(`transactions?${query}`); }
      if (!result.response.ok || !Array.isArray(result.data)) {
        return send(res, 502, { error: 'list_failed' });
      }
      return send(res, 200, { transactions: result.data.map(formatTransaction) });
    } catch {
      return send(res, 502, { error: 'upstream_unavailable' });
    }
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return send(res, 400, { error: 'invalid_json' });
  }

  if (req.method === 'PATCH') {
    if (!UUID_RE.test(FINANCE_USER_ID)) return send(res, 400, { error: 'invalid_id' });
    const updates = Array.isArray(body.updates) ? body.updates : [body];
    if (updates.length === 0 || updates.length > 50) {
      return send(res, 400, { error: 'invalid_updates' });
    }
    try {
      const results = [];
      for (const update of updates) {
        results.push(await updateTransaction(FINANCE_USER_ID, update));
      }
      const failed = results.filter((result) => !result.ok).length;
      return send(res, failed === 0 ? 200 : 207, {
        updated: results.length - failed,
        failed,
        results,
      });
    } catch {
      return send(res, 502, { error: 'upstream_unavailable' });
    }
  }

  if (req.method === 'DELETE') {
    const deleteId = cleanText(body.id, 36);
    if (!UUID_RE.test(deleteId) || !UUID_RE.test(FINANCE_USER_ID)) {
      return send(res, 400, { error: 'invalid_id' });
    }
    try {
      const deleteQuery = new URLSearchParams({
        id: `eq.${deleteId}`,
        user_id: `eq.${FINANCE_USER_ID}`,
        select: 'id,type,description,amount,date,category',
      });
      const deleteResult = await supabaseRequest(`transactions?${deleteQuery}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' },
      });
      if (!deleteResult.response.ok) {
        return send(res, 502, { error: 'delete_failed' });
      }
      if (!Array.isArray(deleteResult.data) || deleteResult.data.length === 0) {
        return send(res, 404, { error: 'transaction_not_found', id: deleteId });
      }
      const deleted = deleteResult.data[0];
      return send(res, 200, {
        deleted: true,
        id: deleted.id,
        type: deleted.type,
        description: deleted.description,
        amount: Number(deleted.amount),
        date: deleted.date,
        category: deleted.category,
      });
    } catch {
      return send(res, 502, { error: 'upstream_unavailable' });
    }
  }


  if (Array.isArray(body.transactions)) {
    if (!UUID_RE.test(FINANCE_USER_ID) || body.transactions.length === 0 || body.transactions.length > 500) {
      return send(res, 400, { error: 'invalid_transactions' });
    }
    const rows = [];
    const categories = new Map();
    for (const item of body.transactions) {
      const type = item && item.type;
      const description = cleanText(item && item.description, 200);
      const category = cleanText(item && item.category, 80);
      const note = cleanText(item && item.note, 500);
      const date = cleanText(item && item.date, 10);
      const amount = Number(item && item.amount);
      const id = cleanText(item && item.id, 36);
      if (!['income', 'expense'].includes(type) || !description || !category || !validDate(date) ||
          !Number.isFinite(amount) || amount <= 0 || amount > 10000000 || !UUID_RE.test(id)) {
        return send(res, 400, { error: 'invalid_transaction', id: id || null });
      }
      categories.set(`${type}\u0000${category}`, { user_id: FINANCE_USER_ID, type, name: category });
      rows.push({
        id, user_id: FINANCE_USER_ID, type, description,
        amount: Math.round(amount * 100) / 100, date, category, note,
        rule_id: null, rule_idx: null, overridden: false, forecast: false,
        ignore_balance: Boolean(item.ignore_balance),
      });
    }
    try {
      if (body.create_categories) {
        const catResult = await supabaseRequest('categories?on_conflict=user_id,type,name', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify([...categories.values()]),
        });
        if (!catResult.response.ok) return send(res, 502, { error: 'category_create_failed' });
      } else {
        for (const cat of categories.values()) {
          const exists = await categoryExists(FINANCE_USER_ID, cat.type, cat.name);
          if (!exists) return send(res, 422, { error: 'category_not_found', category: cat.name });
        }
      }
      let insertResult = await supabaseRequest('transactions?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify(rows),
      });
      let ignoreBalanceSupported = true;
      if (!insertResult.response.ok) {
        ignoreBalanceSupported = false;
        const fallbackRows = rows.map(({ ignore_balance, ...row }) => row);
        insertResult = await supabaseRequest('transactions?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
          body: JSON.stringify(fallbackRows),
        });
      }
      if (!insertResult.response.ok || !Array.isArray(insertResult.data)) {
        return send(res, 502, { error: 'bulk_insert_failed', upstream_status: insertResult.response.status, upstream: insertResult.data });
      }
      return send(res, 201, {
        requested: rows.length,
        inserted: insertResult.data.length,
        skipped_existing: rows.length - insertResult.data.length,
        ids: insertResult.data.map((row) => row.id),
        ignore_balance_supported: ignoreBalanceSupported,
      });
    } catch {
      return send(res, 502, { error: 'upstream_unavailable' });
    }
  }

  const type = body.type;
  const description = cleanText(body.description, 200);
  const category = cleanText(body.category, 80);
  const note = cleanText(body.note, 500);
  const date = cleanText(body.date, 10);
  const amount = Number(body.amount);
  const id = body.id ? cleanText(body.id, 36) : crypto.randomUUID();

  if (!['income', 'expense'].includes(type)) {
    return send(res, 400, { error: 'invalid_type' });
  }
  if (!description || !category || !validDate(date)) {
    return send(res, 400, { error: 'invalid_transaction' });
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    return send(res, 400, { error: 'invalid_amount' });
  }
  if (!UUID_RE.test(id) || !UUID_RE.test(FINANCE_USER_ID)) {
    return send(res, 400, { error: 'invalid_id' });
  }

  try {
    const categoryQuery = new URLSearchParams({
      select: 'name',
      user_id: `eq.${FINANCE_USER_ID}`,
      type: `eq.${type}`,
      name: `eq.${category}`,
      limit: '1',
    });
    const categoryResult = await supabaseRequest(`categories?${categoryQuery}`);
    if (!categoryResult.response.ok) {
      return send(res, 502, { error: 'category_check_failed' });
    }
    if (!Array.isArray(categoryResult.data) || categoryResult.data.length === 0) {
      return send(res, 422, { error: 'category_not_found' });
    }

    const transaction = {
      id,
      user_id: FINANCE_USER_ID,
      type,
      description,
      amount: Math.round(amount * 100) / 100,
      date,
      category,
      note,
      rule_id: null,
      rule_idx: null,
      overridden: false,
      forecast: false,
      ignore_balance: Boolean(body.ignore_balance),
    };

    const insertResult = await supabaseRequest('transactions', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(transaction),
    });

    if (insertResult.response.status === 409) {
      return send(res, 409, { error: 'transaction_already_exists', id });
    }
    if (!insertResult.response.ok || !Array.isArray(insertResult.data) || !insertResult.data[0]) {
      return send(res, 502, { error: 'insert_failed' });
    }

    const created = insertResult.data[0];
    return send(res, 201, {
      id: created.id,
      type: created.type,
      description: created.description,
      amount: Number(created.amount),
      date: created.date,
      category: created.category,
    });
  } catch {
    return send(res, 502, { error: 'upstream_unavailable' });
  }
};
