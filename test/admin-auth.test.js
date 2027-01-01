const test = require('node:test');
const assert = require('node:assert/strict');
const { google } = require('googleapis');

const api = require('../netlify/functions/api');

function withGoogleMocks(sheetsGet, fn) {
  const origCalendar = google.calendar;
  const origSheets = google.sheets;
  const prevEnv = {
    id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
    pin: process.env.ADMIN_VALIDATION_PIN,
  };
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'sec';
  process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'ref';
  google.calendar = () => ({});
  google.sheets = () => ({
    spreadsheets: { values: { get: sheetsGet } },
  });

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      google.calendar = origCalendar;
      google.sheets = origSheets;
      if (prevEnv.id === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID; else process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.id;
      if (prevEnv.secret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.secret;
      if (prevEnv.refresh === undefined) delete process.env.GOOGLE_OAUTH_REFRESH_TOKEN; else process.env.GOOGLE_OAUTH_REFRESH_TOKEN = prevEnv.refresh;
      if (prevEnv.pin === undefined) delete process.env.ADMIN_VALIDATION_PIN; else process.env.ADMIN_VALIDATION_PIN = prevEnv.pin;
    });
}

test('POST /api/clientes rejects requests without adminPin with 401 and does not read Sheets', async () => {
  let sheetsCalled = false;
  await withGoogleMocks(async () => {
    sheetsCalled = true;
    return { data: { values: [] } };
  }, async () => {
    process.env.ADMIN_VALIDATION_PIN = '5678';
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/clientes',
      headers: {},
      body: JSON.stringify({}),
    });
    assert.equal(res.statusCode, 401);
    assert.equal(sheetsCalled, false);
  });
});

test('isAdminPinValid fails closed for whitespace adminPin when ADMIN_VALIDATION_PIN is unset', async () => {
  let sheetsCalled = false;
  await withGoogleMocks(async () => {
    sheetsCalled = true;
    return { data: { values: [] } };
  }, async () => {
    delete process.env.ADMIN_VALIDATION_PIN;
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/clientes',
      headers: {},
      body: JSON.stringify({ adminPin: '   ' }),
    });
    assert.equal(res.statusCode, 401);
    assert.equal(sheetsCalled, false);
  });
});

test('POST /api/clientes succeeds with valid adminPin', async () => {
  await withGoogleMocks(async ({ range }) => {
    if (range.startsWith('Reservas!')) {
      return {
        data: {
          values: [
            ['created', 'name', 'email', 'phone', 'service', 'start', 'end', 'dur', 'extra', 'ev', 'link', 'code', 'att', 'val'],
            ['2026-05-01T10:00:00-04:00', 'Ana', 'ana@example.test', '+56911112222', 'Manicure', '2026-05-05T11:00:00-04:00', '2026-05-05T12:00:00-04:00', '60', 'NO', 'ev1', '', 'VAL-12345678', 'SI', ''],
          ],
        },
      };
    }
    return { data: { values: [] } };
  }, async () => {
    process.env.ADMIN_VALIDATION_PIN = '5678';
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/clientes',
      headers: {},
      body: JSON.stringify({ adminPin: '5678' }),
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.success, true);
    assert.equal(body.clients.length, 1);
    assert.equal(body.clients[0].email, 'ana@example.test');
  });
});
