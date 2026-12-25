const test = require('node:test');
const assert = require('node:assert/strict');
const { google } = require('googleapis');

const api = require('../netlify/functions/api');

function buildPendingExpiredRow(eventId = 'evt_own_123') {
  return [
    '2026-04-01T10:00:00-04:00',
    'Ana',
    'ana@example.test',
    '+56911112222',
    'Manicure',
    '2026-05-10T11:00:00-04:00',
    '2026-05-10T12:00:00-04:00',
    '60',
    'NO',
    eventId,
    'https://calendar.google.com/event?eid=own',
    'VAL-12345678',
    '',
    '',
    'PENDIENTE_PAGO',
    '',
    '2026-04-02T10:00:00-04:00', // Past expiration -> isExpired === true
    '',
    '',
  ];
}

function withMocks({ calendarItems, onInsert }, fn) {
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
  process.env.ADMIN_VALIDATION_PIN = '5678';

  const sheetUpdates = [];
  google.calendar = () => ({
    events: {
      list: async () => ({ data: { items: calendarItems } }),
      insert: async (args) => {
        if (onInsert) onInsert(args);
        return { data: { id: 'evt_restored_999', htmlLink: 'https://calendar.google.com/event?eid=restored' } };
      },
    },
  });
  google.sheets = () => ({
    spreadsheets: {
      values: {
        get: async () => ({ data: { values: [['header'], buildPendingExpiredRow('evt_own_123@google.com')] } }),
        update: async (args) => {
          sheetUpdates.push(args);
          return {};
        },
      },
    },
  });

  return Promise.resolve()
    .then(() => fn({ sheetUpdates }))
    .finally(() => {
      google.calendar = origCalendar;
      google.sheets = origSheets;
      if (prevEnv.id === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID; else process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.id;
      if (prevEnv.secret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.secret;
      if (prevEnv.refresh === undefined) delete process.env.GOOGLE_OAUTH_REFRESH_TOKEN; else process.env.GOOGLE_OAUTH_REFRESH_TOKEN = prevEnv.refresh;
      if (prevEnv.pin === undefined) delete process.env.ADMIN_VALIDATION_PIN; else process.env.ADMIN_VALIDATION_PIN = prevEnv.pin;
    });
}

test('confirm-payment confirms PENDIENTE_PAGO >24h without 409 or duplicate insert when own event is still in Calendar', async () => {
  let inserted = false;
  await withMocks({
    calendarItems: [{ id: 'evt_own_123', iCalUID: 'evt_own_123@google.com', htmlLink: 'https://calendar.google.com/event?eid=own' }],
    onInsert: () => { inserted = true; },
  }, async ({ sheetUpdates }) => {
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/confirm-payment',
      headers: {},
      body: JSON.stringify({ code: 'VAL-12345678', adminPin: '5678' }),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(inserted, false, 'must not insert a duplicate event when own event is still live');
    assert.ok(sheetUpdates.some((u) => u.range.includes('O2:S2') && u.requestBody.values[0][0] === 'PAGO_CONFIRMADO'));
  });
});

test('confirm-payment returns 409 when another reservation occupies the slot', async () => {
  let inserted = false;
  await withMocks({
    calendarItems: [{ id: 'evt_other_client', summary: 'Otra cita' }],
    onInsert: () => { inserted = true; },
  }, async () => {
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/confirm-payment',
      headers: {},
      body: JSON.stringify({ code: 'VAL-12345678', adminPin: '5678' }),
    });
    assert.equal(res.statusCode, 409);
    assert.equal(inserted, false);
  });
});

test('confirm-payment restores Calendar event when own event was already deleted and slot is free', async () => {
  let inserted = false;
  await withMocks({
    calendarItems: [],
    onInsert: () => { inserted = true; },
  }, async () => {
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/confirm-payment',
      headers: {},
      body: JSON.stringify({ code: 'VAL-12345678', adminPin: '5678' }),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(inserted, true);
  });
});
