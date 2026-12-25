const test = require('node:test');
const assert = require('node:assert/strict');
const { google } = require('googleapis');

const api = require('../netlify/functions/api');

test('POST /api deletes inserted Calendar event when Sheets append fails', async () => {
  const origCalendar = google.calendar;
  const origSheets = google.sheets;
  const prevEnv = {
    id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
  };
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'sec';
  process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'ref';

  const deletedEvents = [];
  google.calendar = () => ({
    events: {
      list: async () => ({ data: { items: [] } }),
      insert: async () => ({
        data: { id: 'evt_orphan_candidate', htmlLink: 'https://calendar.google.com/event?eid=1' },
      }),
      delete: async ({ eventId }) => {
        deletedEvents.push(eventId);
        return {};
      },
    },
  });
  google.sheets = () => ({
    spreadsheets: {
      values: {
        append: async () => {
          throw new Error('Sheets 503 Unavailable');
        },
      },
    },
  });

  try {
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api',
      headers: {},
      body: JSON.stringify({
        client: { name: 'Ana Perez', email: 'ana@example.test', phone: '+56911112222' },
        serviceName: 'Manicure Rusa',
        date: '2026-06-15',
        start: '11:00',
        durationMin: 90,
        extraCupo: false,
      }),
    });

    assert.equal(res.statusCode, 500);
    assert.deepEqual(deletedEvents, ['evt_orphan_candidate']);
  } finally {
    google.calendar = origCalendar;
    google.sheets = origSheets;
    if (prevEnv.id === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID; else process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.id;
    if (prevEnv.secret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.secret;
    if (prevEnv.refresh === undefined) delete process.env.GOOGLE_OAUTH_REFRESH_TOKEN; else process.env.GOOGLE_OAUTH_REFRESH_TOKEN = prevEnv.refresh;
  }
});

test('POST /api still returns 500 cleanly if Calendar rollback itself fails', async () => {
  const origCalendar = google.calendar;
  const origSheets = google.sheets;
  const prevEnv = {
    id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
  };
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'sec';
  process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'ref';

  google.calendar = () => ({
    events: {
      list: async () => ({ data: { items: [] } }),
      insert: async () => ({
        data: { id: 'evt_orphan_2', htmlLink: 'https://calendar.google.com/event?eid=2' },
      }),
      delete: async () => {
        throw new Error('Calendar delete 500');
      },
    },
  });
  google.sheets = () => ({
    spreadsheets: {
      values: {
        append: async () => {
          throw new Error('Sheets 503 Unavailable');
        },
      },
    },
  });

  try {
    const res = await api.handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api',
      headers: {},
      body: JSON.stringify({
        client: { name: 'Ana Perez', email: 'ana@example.test', phone: '+56911112222' },
        serviceName: 'Manicure Rusa',
        date: '2026-06-15',
        start: '11:00',
        durationMin: 90,
        extraCupo: false,
      }),
    });

    assert.equal(res.statusCode, 500);
    assert.ok(JSON.parse(res.body).error.includes('Sheets 503 Unavailable'));
  } finally {
    google.calendar = origCalendar;
    google.sheets = origSheets;
    if (prevEnv.id === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID; else process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.id;
    if (prevEnv.secret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.secret;
    if (prevEnv.refresh === undefined) delete process.env.GOOGLE_OAUTH_REFRESH_TOKEN; else process.env.GOOGLE_OAUTH_REFRESH_TOKEN = prevEnv.refresh;
  }
});
