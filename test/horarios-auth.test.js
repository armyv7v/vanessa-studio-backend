const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const horarios = require('../netlify/functions/horarios');

const LOCAL_DATA_FILE = path.join(process.cwd(), 'data', 'horarios.json');

function withEnv(overrides, fn) {
  const prev = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const key of Object.keys(overrides)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });
}

test('GET /horarios stays public without X-Admin-Pin', async () => {
  const res = await horarios.handler({
    httpMethod: 'GET',
    headers: {},
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.ok(body.horarioAtencion);
});

test('POST /horarios without PIN returns 401 and does not write', async () => {
  await withEnv({ ADMIN_VALIDATION_PIN: '5678' }, async () => {
    let wrote = false;
    const origSheets = google.sheets;
    google.sheets = () => {
      wrote = true;
      throw new Error('should not write');
    };
    try {
      const res = await horarios.handler({
        httpMethod: 'POST',
        headers: {},
        body: JSON.stringify({ bookingLeadHours: 12 }),
      });
      assert.equal(res.statusCode, 401);
      assert.equal(JSON.parse(res.body).error, 'PIN de administrador requerido o inválido');
      assert.equal(wrote, false);
    } finally {
      google.sheets = origSheets;
    }
  });
});

test('POST /horarios with blank or wrong PIN returns 401', async () => {
  await withEnv({ ADMIN_VALIDATION_PIN: '5678' }, async () => {
    const blank = await horarios.handler({
      httpMethod: 'POST',
      headers: { 'X-Admin-Pin': '   ' },
      body: JSON.stringify({}),
    });
    assert.equal(blank.statusCode, 401);

    const wrong = await horarios.handler({
      httpMethod: 'POST',
      headers: { 'x-admin-pin': '0000' },
      body: JSON.stringify({}),
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(JSON.parse(wrong.body).error, 'PIN de administrador requerido o inválido');
  });
});

test('POST /horarios fails closed when ADMIN_VALIDATION_PIN is unset', async () => {
  await withEnv({ ADMIN_VALIDATION_PIN: undefined }, async () => {
    const res = await horarios.handler({
      httpMethod: 'POST',
      headers: { 'X-Admin-Pin': '   ' },
      body: JSON.stringify({}),
    });
    assert.equal(res.statusCode, 401);
    assert.equal(JSON.parse(res.body).error, 'PIN de administrador requerido o inválido');
  });
});

test('POST /horarios with valid X-Admin-Pin succeeds and CORS allows X-Admin-Pin', async () => {
  const originalLocal = fs.existsSync(LOCAL_DATA_FILE) ? fs.readFileSync(LOCAL_DATA_FILE, 'utf8') : null;
  const origSheets = google.sheets;
  let updated = false;

  google.sheets = () => ({
    spreadsheets: {
      get: async () => ({ data: { sheets: [{ properties: { title: 'ConfiguracionHorarios' } }] } }),
      values: {
        get: async () => ({ data: { values: [] } }),
        update: async () => {
          updated = true;
          return {};
        },
      },
      batchUpdate: async () => ({}),
    },
  });

  try {
    await withEnv({
      ADMIN_VALIDATION_PIN: '5678',
      GOOGLE_OAUTH_CLIENT_ID: 'id',
      GOOGLE_OAUTH_CLIENT_SECRET: 'sec',
      GOOGLE_OAUTH_REFRESH_TOKEN: 'ref',
    }, async () => {
      const preflight = await horarios.handler({
        httpMethod: 'OPTIONS',
        headers: { origin: 'https://www.nailsvanessa.cl' },
      });
      assert.equal(preflight.statusCode, 204);
      assert.match(preflight.headers['Access-Control-Allow-Headers'], /X-Admin-Pin/);

      const res = await horarios.handler({
        httpMethod: 'POST',
        headers: { 'X-Admin-Pin': '5678' },
        body: JSON.stringify({ bookingLeadHours: 24 }),
      });
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.success, true);
      assert.equal(updated, true);
    });
  } finally {
    google.sheets = origSheets;
    if (originalLocal === null) {
      if (fs.existsSync(LOCAL_DATA_FILE)) fs.unlinkSync(LOCAL_DATA_FILE);
    } else {
      fs.writeFileSync(LOCAL_DATA_FILE, originalLocal);
    }
  }
});
