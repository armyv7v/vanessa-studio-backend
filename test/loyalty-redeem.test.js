const test = require('node:test');
const assert = require('node:assert/strict');
const { google } = require('googleapis');

const api = require('../netlify/functions/api');

function loyaltyRow({ email = 'ana@example.test', stamps = 6, reward = 'SI', redeemed = '' } = {}) {
  return [email, 'Ana', String(stamps), '2026-04-20T12:00:00-04:00', '2026-05-20T23:59:59-04:00', reward, 'NO', '2026-04-20T12:00:00-04:00', redeemed];
}

function withSheets(initialRows, fn) {
  const origCalendar = google.calendar;
  const origSheets = google.sheets;
  const prev = {
    id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
    pin: process.env.ADMIN_VALIDATION_PIN,
  };
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'sec';
  process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'ref';
  process.env.ADMIN_VALIDATION_PIN = '5678';

  const rows = initialRows.map((row) => [...row]);
  const updates = [];
  google.calendar = () => ({});
  google.sheets = () => ({
    spreadsheets: {
      values: {
        get: async () => ({ data: { values: rows.map((row) => [...row]) } }),
        update: async ({ range, requestBody }) => {
          updates.push({ range, values: requestBody.values });
          const match = /!A(\d+):/.exec(range);
          const index = match ? Number(match[1]) - 1 : -1;
          if (index >= 0) rows[index] = [...requestBody.values[0]];
          return {};
        },
      },
    },
  });

  return Promise.resolve()
    .then(() => fn({ rows, updates }))
    .finally(() => {
      google.calendar = origCalendar;
      google.sheets = origSheets;
      for (const [key, envKey] of [['id', 'GOOGLE_OAUTH_CLIENT_ID'], ['secret', 'GOOGLE_OAUTH_CLIENT_SECRET'], ['refresh', 'GOOGLE_OAUTH_REFRESH_TOKEN'], ['pin', 'ADMIN_VALIDATION_PIN']]) {
        if (prev[key] === undefined) delete process.env[envKey];
        else process.env[envKey] = prev[key];
      }
    });
}

function redeemEvent({ pin, body, headerName = 'X-Admin-Pin' } = {}) {
  const headers = {};
  if (pin !== undefined) headers[headerName] = pin;
  return {
    httpMethod: 'POST',
    path: '/.netlify/functions/api/loyalty/redeem',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
  };
}

test('POST /api/loyalty/redeem rejects missing or invalid X-Admin-Pin with 401', async () => {
  await withSheets([['email'], loyaltyRow()], async ({ updates }) => {
    const missing = await api.handler(redeemEvent({ body: { email: 'ana@example.test' } }));
    assert.equal(missing.statusCode, 401);

    const wrong = await api.handler(redeemEvent({ pin: '0000', body: { email: 'ana@example.test' } }));
    assert.equal(wrong.statusCode, 401);

    const blank = await api.handler(redeemEvent({ pin: '   ', headerName: 'x-admin-pin', body: { email: 'ana@example.test' } }));
    assert.equal(blank.statusCode, 401);
    assert.equal(updates.length, 0);
  });
});

test('POST /api/loyalty/redeem fails closed when ADMIN_VALIDATION_PIN is unset', async () => {
  await withSheets([['email'], loyaltyRow()], async ({ updates }) => {
    delete process.env.ADMIN_VALIDATION_PIN;
    const res = await api.handler(redeemEvent({ pin: '   ', body: { email: 'ana@example.test' } }));
    assert.equal(res.statusCode, 401);
    assert.equal(updates.length, 0);
  });
});

test('POST /api/loyalty/redeem returns 400 for missing or invalid email', async () => {
  await withSheets([['email'], loyaltyRow()], async ({ updates }) => {
    const missing = await api.handler(redeemEvent({ pin: '5678', body: {} }));
    assert.equal(missing.statusCode, 400);

    const invalid = await api.handler(redeemEvent({ pin: '5678', body: { email: 'no-es-email' } }));
    assert.equal(invalid.statusCode, 400);
    assert.equal(updates.length, 0);
  });
});

test('POST /api/loyalty/redeem returns 409 when stamps < 6', async () => {
  await withSheets([['email'], loyaltyRow({ stamps: 5, reward: 'NO' })], async ({ updates }) => {
    const res = await api.handler(redeemEvent({ pin: '5678', body: { email: '  ANA@example.test ' } }));
    assert.equal(res.statusCode, 409);
    assert.equal(JSON.parse(res.body).error, 'Cliente no tiene recompensa disponible para canjear');
    assert.equal(updates.length, 0);
  });
});

test('POST /api/loyalty/redeem persists redemption and second redeem returns 409', async () => {
  await withSheets([['email'], loyaltyRow({ stamps: 6 })], async ({ rows, updates }) => {
    const first = await api.handler(redeemEvent({
      pin: '5678',
      headerName: 'x-admin-pin',
      body: { email: 'ANA@example.test', reservationId: 'VAL-12345678' },
    }));
    assert.equal(first.statusCode, 200);
    const body = JSON.parse(first.body);
    assert.equal(body.ok, true);
    assert.equal(body.email, 'ana@example.test');
    assert.equal(body.redeemed, true);
    assert.equal(body.stamps, 0);
    assert.equal(body.rewardsAvailable, 0);
    assert.equal(body.progress, 0);
    assert.equal(body.redeemedCount, 1);
    assert.equal(body.message, 'Recompensa del 25% canjeada correctamente');
    assert.equal(updates.length, 1);
    assert.equal(String(rows[1][2]), '0');
    assert.equal(rows[1][5], 'NO');
    assert.equal(String(rows[1][8]), '1');
    assert.match(String(rows[1][7]), /CANJE:/);

    const second = await api.handler(redeemEvent({ pin: '5678', body: { email: 'ana@example.test' } }));
    assert.equal(second.statusCode, 409);
    assert.equal(JSON.parse(second.body).error, 'Cliente no tiene recompensa disponible para canjear');
    assert.equal(updates.length, 1);

    const getRes = await api.handler({
      httpMethod: 'GET',
      path: '/.netlify/functions/api/loyalty',
      headers: {},
      queryStringParameters: { email: 'ana@example.test' },
    });
    assert.equal(getRes.statusCode, 200);
    const card = JSON.parse(getRes.body).card;
    assert.ok(card, 'GET /api/loyalty must return the card');
    assert.equal(card.currentStamps, 0);
    assert.equal(card.rewardsAvailable, 0);
    assert.equal(card.progress, 0);
    assert.equal(card.redeemedCount, 1);
    assert.equal(card.rowIndex, undefined);
    assert.equal(card.row, undefined);
  });
});

test('legacy stamps above 6 keep leftover stamps after one redemption', async () => {
  await withSheets([['email'], loyaltyRow({ stamps: 8 })], async ({ rows }) => {
    const first = await api.handler(redeemEvent({ pin: '5678', body: { email: 'ana@example.test' } }));
    assert.equal(first.statusCode, 200);
    const body = JSON.parse(first.body);
    assert.equal(body.stamps, 2);
    assert.equal(body.rewardsAvailable, 0);
    assert.equal(String(rows[1][2]), '2');

    const second = await api.handler(redeemEvent({ pin: '5678', body: { email: 'ana@example.test' } }));
    assert.equal(second.statusCode, 409);
  });
});
