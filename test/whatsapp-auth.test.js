const test = require('node:test');
const assert = require('node:assert/strict');

const webhook = require('../netlify/functions/whatsapp-webhook');
const sendReminder = require('../netlify/functions/send-whatsapp-reminder');

function withEnv(overrides, fn) {
  const prev = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(overrides)) {
        if (prev[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prev[key];
        }
      }
    });
}

test('whatsapp-webhook fails closed (503) when TWILIO_AUTH_TOKEN is missing', async () => {
  await withEnv({ TWILIO_AUTH_TOKEN: undefined, TWILIO_WEBHOOK_URL: undefined }, async () => {
    const res = await webhook.handler({
      httpMethod: 'POST',
      headers: { host: 'api.example.test', 'x-twilio-signature': 'anything' },
      path: '/.netlify/functions/whatsapp-webhook',
      body: 'From=whatsapp%3A%2B56911112222&Body=precio',
    });
    assert.equal(res.statusCode, 503);
  });
});

test('whatsapp-webhook rejects missing or invalid X-Twilio-Signature with 403', async () => {
  await withEnv({ TWILIO_AUTH_TOKEN: 'test-token-123', TWILIO_WEBHOOK_URL: 'https://api.example.test/.netlify/functions/whatsapp-webhook' }, async () => {
    const resMissing = await webhook.handler({
      httpMethod: 'POST',
      headers: { host: 'api.example.test' },
      body: 'From=whatsapp%3A%2B56911112222&Body=precio',
    });
    assert.equal(resMissing.statusCode, 403);

    const resInvalid = await webhook.handler({
      httpMethod: 'POST',
      headers: { host: 'api.example.test', 'X-Twilio-Signature': 'bad-signature==' },
      body: 'From=whatsapp%3A%2B56911112222&Body=precio',
    });
    assert.equal(resInvalid.statusCode, 403);
  });
});

test('whatsapp-webhook accepts valid X-Twilio-Signature and sends reply', async () => {
  const url = 'https://api.example.test/.netlify/functions/whatsapp-webhook';
  const authToken = 'test-token-123';
  const params = { Body: 'precio', From: 'whatsapp:+56911112222', MessageSid: 'SM123' };
  const sig = webhook._internal.computeTwilioSignature(authToken, url, params);

  const originalFetch = global.fetch;
  let fetchCalled = false;
  global.fetch = async () => {
    fetchCalled = true;
    return { ok: true, json: async () => ({ sid: 'SM_OUT_1' }) };
  };

  try {
    await withEnv({
      TWILIO_AUTH_TOKEN: authToken,
      TWILIO_ACCOUNT_SID: 'AC123',
      TWILIO_WHATSAPP_NUMBER: '+14155238886',
      TWILIO_WEBHOOK_URL: url,
    }, async () => {
      const res = await webhook.handler({
        httpMethod: 'POST',
        headers: { 'X-Twilio-Signature': sig },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.statusCode, 200);
      assert.equal(fetchCalled, true);
    });
  } finally {
    global.fetch = originalFetch;
  }
});

test('send-whatsapp-reminder fails closed (503) when no auth env var is configured', async () => {
  await withEnv({ WHATSAPP_REMINDER_SECRET: undefined, ADMIN_VALIDATION_PIN: undefined }, async () => {
    const res = await sendReminder.handler({
      httpMethod: 'POST',
      headers: {},
      body: JSON.stringify({ phone: '56911112222', clientName: 'Ana', diffDays: 21, type: 'REMINDER21' }),
    });
    assert.equal(res.statusCode, 503);
  });
});

test('send-whatsapp-reminder rejects unauthenticated requests and foreign origins', async () => {
  await withEnv({ WHATSAPP_REMINDER_SECRET: 'sec-123', ADMIN_VALIDATION_PIN: '9999' }, async () => {
    const resOrigin = await sendReminder.handler({
      httpMethod: 'POST',
      headers: { Origin: 'https://evil.test', 'X-Reminder-Secret': 'sec-123' },
      body: JSON.stringify({ phone: '56911112222', clientName: 'Ana', diffDays: 21, type: 'REMINDER21' }),
    });
    assert.equal(resOrigin.statusCode, 403);

    const resNoAuth = await sendReminder.handler({
      httpMethod: 'POST',
      headers: {},
      body: JSON.stringify({ phone: '56911112222', clientName: 'Ana', diffDays: 21, type: 'REMINDER21' }),
    });
    assert.equal(resNoAuth.statusCode, 401);

    const resWrongAuth = await sendReminder.handler({
      httpMethod: 'POST',
      headers: { 'X-Reminder-Secret': 'wrong' },
      body: JSON.stringify({ phone: '56911112222', clientName: 'Ana', diffDays: 21, type: 'REMINDER21' }),
    });
    assert.equal(resWrongAuth.statusCode, 401);
  });
});

test('send-whatsapp-reminder rejects oversized clientName and accepts valid X-Reminder-Secret', async () => {
  const originalFetch = global.fetch;
  let fetchCalled = false;
  global.fetch = async () => {
    fetchCalled = true;
    return { ok: true, json: async () => ({ sid: 'SM_REM_1' }) };
  };

  try {
    await withEnv({
      WHATSAPP_REMINDER_SECRET: 'sec-123',
      TWILIO_ACCOUNT_SID: 'AC123',
      TWILIO_AUTH_TOKEN: 'tok-123',
      TWILIO_WHATSAPP_NUMBER: '+14155238886',
    }, async () => {
      const resLongName = await sendReminder.handler({
        httpMethod: 'POST',
        headers: { 'X-Reminder-Secret': 'sec-123' },
        body: JSON.stringify({
          phone: '56911112222',
          clientName: 'A'.repeat(101),
          diffDays: 21,
          type: 'REMINDER21',
        }),
      });
      assert.equal(resLongName.statusCode, 400);
      assert.equal(fetchCalled, false);

      const resOk = await sendReminder.handler({
        httpMethod: 'POST',
        headers: { 'X-Reminder-Secret': 'sec-123' },
        body: JSON.stringify({
          phone: '56911112222',
          clientName: 'Ana Perez',
          diffDays: 21,
          type: 'REMINDER21',
        }),
      });
      assert.equal(resOk.statusCode, 200);
      assert.equal(fetchCalled, true);
    });
  } finally {
    global.fetch = originalFetch;
  }
});
