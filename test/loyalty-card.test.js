const test = require('node:test');
const assert = require('node:assert/strict');
const { google } = require('googleapis');

const api = require('../netlify/functions/api');

test('updateLoyaltyCard caps stamps at 6 and progress at 100% on 7th and 8th visits', async () => {
  const rows = [
    ['email', 'name', 'stamps', 'lastApptDate', 'deadlineDate', 'rewardAvailable', 'inPenalty', 'history'],
    ['ana@example.test', 'Ana', '6', '2026-04-20T12:00:00-04:00', '2026-05-20T23:59:59-04:00', 'SI', 'NO', '2026-04-20T12:00:00-04:00'],
  ];

  const mockSheets = {
    spreadsheets: {
      values: {
        get: async () => ({ data: { values: rows } }),
        update: async () => ({}),
        append: async () => ({}),
      },
    },
  };

  const visit7 = await api._internal.updateLoyaltyCard(
    mockSheets,
    'ana@example.test',
    'Ana',
    '2026-05-10T12:00:00-04:00',
    false,
  );

  assert.equal(visit7.currentStamps, 6);
  assert.equal(visit7.progress, 100);
  assert.equal(visit7.rewardAvailable, true);
  assert.equal(visit7.action, 'reward_ready');
});

test('buildEmailHtml clamps progress bar width to 0..100% even with legacy >6 stamps', () => {
  const html = api._internal.buildEmailHtml({
    clientName: 'Ana',
    fecha: '2026-05-10',
    hora: '12:00',
    duracion: 60,
    telefono: '+56911112222',
    serviceName: 'Manicure',
    htmlLink: 'https://calendar.google.com/event',
    loyaltyData: {
      currentStamps: 8,
      progress: 133,
      action: 'added',
      deadlineDate: '2026-06-09T23:59:59-04:00',
      daysElapsed: 20,
    },
    qrCodeDataURL: '',
    validationCode: 'VAL-12345678',
    isBooking: true,
  });

  assert.ok(html.includes('width:0%;margin-left:100%'), 'progress bar should clamp to width:0% and margin-left:100%');
  assert.ok(!html.includes('width:-'), 'progress bar must never have negative width');
});

test('GET /api/loyalty?email=... reaches loyalty handler instead of generic customer lookup', async () => {
  const origCalendar = google.calendar;
  const origSheets = google.sheets;

  google.calendar = () => ({});
  google.sheets = () => ({
    spreadsheets: {
      values: {
        get: async ({ range }) => {
          assert.ok(range.startsWith('TarjetasFidelidad!'), `expected TarjetasFidelidad range, got ${range}`);
          return {
            data: {
              values: [
                ['email', 'name', 'stamps', 'lastApptDate', 'deadlineDate', 'rewardAvailable', 'inPenalty', 'history'],
                ['ana@example.test', 'Ana', '5', '2026-04-20T12:00:00-04:00', '2026-05-20T23:59:59-04:00', 'NO', 'NO', '2026-04-20T12:00:00-04:00'],
              ],
            },
          };
        },
      },
    },
  });

  const prevEnv = {
    id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
  };
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'sec';
  process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'ref';

  try {
    const res = await api.handler({
      httpMethod: 'GET',
      path: '/.netlify/functions/api/loyalty',
      headers: {},
      queryStringParameters: { email: 'ana@example.test' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(body.card, 'response must return loyalty card');
    assert.equal(body.card.currentStamps, 5);
  } finally {
    google.calendar = origCalendar;
    google.sheets = origSheets;
    if (prevEnv.id === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID; else process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.id;
    if (prevEnv.secret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.secret;
    if (prevEnv.refresh === undefined) delete process.env.GOOGLE_OAUTH_REFRESH_TOKEN; else process.env.GOOGLE_OAUTH_REFRESH_TOKEN = prevEnv.refresh;
  }
});
