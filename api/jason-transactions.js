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

module.exports = async function handler(req, res) {
  if (!['POST', 'DELETE'].includes(req.method)) {
    res.setHeader('Allow', 'POST, DELETE');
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

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return send(res, 400, { error: 'invalid_json' });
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
