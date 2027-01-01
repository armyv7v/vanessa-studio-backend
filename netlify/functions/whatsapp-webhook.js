// vanessa-studio-backend/netlify/functions/whatsapp-webhook.js
// Webhook para recibir y procesar mensajes de WhatsApp con Twilio

const crypto = require('crypto');
const { processUserMessage } = require('../../lib/faqs');

const RESPONSE_HEADERS = {
    'Content-Type': 'application/json',
};

function getHeaderCaseInsensitive(headers, name) {
    if (!headers || typeof headers !== 'object') return '';
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === target && typeof value === 'string') {
            return value;
        }
    }
    return '';
}

function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Calcula la firma X-Twilio-Signature (HMAC-SHA1 base64 de URL + params ordenados).
 */
function computeTwilioSignature(authToken, url, params = {}) {
    let data = url;
    const sortedKeys = Object.keys(params).sort();
    for (const key of sortedKeys) {
        data += key + String(params[key] ?? '');
    }
    return crypto
        .createHmac('sha1', authToken)
        .update(data, 'utf8')
        .digest('base64');
}

function getWebhookUrl(event) {
    const configuredUrl = (process.env.TWILIO_WEBHOOK_URL || '').trim();
    if (configuredUrl) {
        return configuredUrl;
    }

    if (event && typeof event.rawUrl === 'string' && event.rawUrl.trim()) {
        return event.rawUrl.trim();
    }

    const proto = getHeaderCaseInsensitive(event?.headers, 'x-forwarded-proto') || 'https';
    const host = getHeaderCaseInsensitive(event?.headers, 'host');
    const path = event?.path || '/.netlify/functions/whatsapp-webhook';
    const rawQuery = event?.rawQuery ? `?${event.rawQuery}` : '';
    return host ? `${proto}://${host}${path}${rawQuery}` : path;
}

function validateTwilioSignature(event, params) {
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    if (!authToken) {
        return { ok: false, statusCode: 503, error: 'Webhook not configured' };
    }

    const signature = getHeaderCaseInsensitive(event?.headers, 'x-twilio-signature').trim();
    if (!signature) {
        return { ok: false, statusCode: 403, error: 'Missing signature' };
    }

    const url = getWebhookUrl(event);
    const expected = computeTwilioSignature(authToken, url, params);
    if (!safeEqual(signature, expected)) {
        return { ok: false, statusCode: 403, error: 'Invalid signature' };
    }

    return { ok: true };
}

/**
 * Envía un mensaje de WhatsApp usando Twilio API
 * @param {string} to - Número de teléfono del destinatario (formato: whatsapp:+56991234567)
 * @param {string} message - Mensaje a enviar
 */
async function sendWhatsAppMessage(to, message) {
    const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
    const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
    const TWILIO_WHATSAPP_NUMBER = process.env.TWILIO_WHATSAPP_NUMBER;

    if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_WHATSAPP_NUMBER) {
        console.error('Missing Twilio credentials');
        return;
    }

    try {
        const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');

        const response = await fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Basic ${auth}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({
                    From: `whatsapp:${TWILIO_WHATSAPP_NUMBER}`,
                    To: to,
                    Body: message,
                }),
            }
        );

        if (!response.ok) {
            const error = await response.text();
            console.error('Error sending WhatsApp message:', error);
            throw new Error(`Twilio API error: ${response.status}`);
        }

        const data = await response.json();
        console.log('WhatsApp message sent successfully:', data.sid);
        return data;
    } catch (error) {
        console.error('Failed to send WhatsApp message:', error);
        throw error;
    }
}

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 204, headers: RESPONSE_HEADERS, body: '' };
    }

    if (event.httpMethod !== 'POST') {
        return {
            statusCode: 405,
            headers: RESPONSE_HEADERS,
            body: JSON.stringify({ error: 'Method not allowed' }),
        };
    }

    try {
        const rawBody = event.isBase64Encoded
            ? Buffer.from(event.body || '', 'base64').toString('utf8')
            : (event.body || '');
        const params = new URLSearchParams(rawBody);
        const body = Object.fromEntries(params);

        const sigCheck = validateTwilioSignature(event, body);
        if (!sigCheck.ok) {
            return {
                statusCode: sigCheck.statusCode,
                headers: RESPONSE_HEADERS,
                body: JSON.stringify({ error: sigCheck.error }),
            };
        }

        const from = body.From;
        const messageBody = body.Body;
        const messageSid = body.MessageSid;

        console.log('Received WhatsApp webhook:', {
            sid: messageSid || null,
            hasBody: Boolean(messageBody),
        });

        if (!messageBody || !from) {
            return {
                statusCode: 200,
                headers: RESPONSE_HEADERS,
                body: JSON.stringify({ status: 'ok' }),
            };
        }

        const response = processUserMessage(messageBody);
        await sendWhatsAppMessage(from, response.message);

        return {
            statusCode: 200,
            headers: RESPONSE_HEADERS,
            body: JSON.stringify({ status: 'ok', sid: messageSid }),
        };
    } catch (error) {
        console.error('Error processing webhook:', error);
        return {
            statusCode: 500,
            headers: RESPONSE_HEADERS,
            body: JSON.stringify({ error: 'Internal server error' }),
        };
    }
};

exports._internal = {
    computeTwilioSignature,
    getWebhookUrl,
    validateTwilioSignature,
};
