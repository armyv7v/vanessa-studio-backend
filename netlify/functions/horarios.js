// netlify/functions/horarios.js

const crypto = require('crypto');
const { google } = require('googleapis');
const { getStore } = require('@netlify/blobs');
const fs = require('fs/promises');
const path = require('path');

const DEFAULT_HORARIOS = {
    horarioAtencion: {
        lunes: ['10:00', '21:00'],
        martes: ['10:00', '21:00'],
        miercoles: ['10:00', '21:00'],
        jueves: ['10:00', '21:00'],
        viernes: ['10:00', '21:00'],
        sabado: ['10:00', '21:00'],
        domingo: ['10:00', '21:00'],
    },
    disabledDays: [],
    disabledDates: [],
    blackoutRanges: [],
    extraCuposConfig: {
        enabled: true,
        start: '18:00',
        end: '20:00',
        daysToShow: 35,
        extraChargeClp: 5000,
    },
    autoCancelUnpaidConfig: {
        enabled: true,
        expireAfterHours: 24,
    },
    bookingLeadHours: 24,
};

const DEFAULT_ALLOWED_ORIGINS = [
    'https://nailsvanessa.cl',
    'https://www.nailsvanessa.cl',
    'https://vanessa-studio.vercel.app',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
];

const getAllowedOrigins = () => {
    const configured = [
        process.env.FRONTEND_URL,
        process.env.NEXT_PUBLIC_SITE_URL,
        process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
        process.env.ADMIN_ALLOWED_ORIGINS,
    ]
        .flatMap((value) => String(value || '').split(','))
        .map((value) => value.trim())
        .filter(Boolean);

    return Array.from(new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured]));
};

const isAllowedOrigin = (origin) => !origin || getAllowedOrigins().includes(origin);

const getCorsHeaders = (event) => {
    const origin = event?.headers?.origin || event?.headers?.Origin || '';
    const headers = {
        'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Credentials': 'true',
        'Vary': 'Origin',
    };

    if (origin && isAllowedOrigin(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
    }

    return headers;
};

const LOCAL_DATA_FILE = path.join(process.cwd(), 'data', 'horarios.json');
const BLOB_KEY = 'horarios/config.json';
const SHEET_ID = '1aE4dnWZQjEJWAMaDEfDRpACVUDU8_F9-fzd_2mSQQeM';
const CONFIG_SHEET_NAME = 'ConfiguracionHorarios';

function isValidTime(value) {
    return typeof value === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(value);
}

function normalizeDayName(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
}

function sanitizeHorarioAtencion(input) {
    const source = input && typeof input === 'object' ? input : {};
    const normalizedSource = Object.fromEntries(
        Object.entries(source).map(([day, range]) => [normalizeDayName(day), range])
    );
    const result = {};

    for (const dia of Object.keys(DEFAULT_HORARIOS.horarioAtencion)) {
        const rango = Array.isArray(normalizedSource[dia]) ? normalizedSource[dia] : DEFAULT_HORARIOS.horarioAtencion[dia];

        if (rango.length === 0) {
            result[dia] = [];
            continue;
        }

        if (rango.length !== 2 || !isValidTime(rango[0]) || !isValidTime(rango[1]) || rango[0] >= rango[1]) {
            throw new Error(`Horario invalido para ${dia}`);
        }

        result[dia] = [rango[0], rango[1]];
    }

    return result;
}

function sanitizeDisabledDays(input) {
    const allowed = new Set([
        'SAT1', 'SAT2', 'SAT3', 'SAT4', 'SAT5',
        'SUN1', 'SUN2', 'SUN3', 'SUN4', 'SUN5',
    ]);

    if (!Array.isArray(input)) {
        return [];
    }

    return Array.from(new Set(input.filter((value) => typeof value === 'string' && allowed.has(value)))).sort();
}

function isValidIsoDate(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function sanitizeDisabledDates(input) {
    if (!Array.isArray(input)) {
        return [];
    }

    return Array.from(new Set(input.filter((value) => isValidIsoDate(value)))).sort();
}

function sanitizeBlackoutRanges(input) {
    if (!Array.isArray(input)) {
        return [];
    }

    return input
        .filter((item) => item && typeof item === 'object')
        .map((item) => {
            const start = typeof item.start === 'string' ? item.start : '';
            const end = typeof item.end === 'string' ? item.end : '';
            const label = typeof item.label === 'string' ? item.label.trim() : '';

            if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) {
                throw new Error('Rango de bloqueo invalido');
            }

            return { start, end, label };
        })
        .sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}

function sanitizeExtraCuposConfig(input) {
    const source = input && typeof input === 'object' ? input : {};
    const start = typeof source.start === 'string' ? source.start : DEFAULT_HORARIOS.extraCuposConfig.start;
    const end = typeof source.end === 'string' ? source.end : DEFAULT_HORARIOS.extraCuposConfig.end;
    const daysToShow = Number(source.daysToShow);
    const extraChargeClp = Number(source.extraChargeClp);

    if (!isValidTime(start) || !isValidTime(end) || start >= end) {
        throw new Error('Configuracion de extra cupos invalida');
    }

    return {
        enabled: source.enabled !== false,
        start,
        end,
        daysToShow: Number.isFinite(daysToShow) && daysToShow > 0 ? daysToShow : DEFAULT_HORARIOS.extraCuposConfig.daysToShow,
        extraChargeClp: Number.isFinite(extraChargeClp) && extraChargeClp >= 0 ? extraChargeClp : DEFAULT_HORARIOS.extraCuposConfig.extraChargeClp,
    };
}

function sanitizeAutoCancelUnpaidConfig(input) {
    const source = input && typeof input === 'object' ? input : {};
    const expireAfterHours = Number(source.expireAfterHours);

    if (source.enabled !== undefined && typeof source.enabled !== 'boolean') {
        throw new Error('Configuracion de auto-cancelacion invalida');
    }

    if (source.expireAfterHours !== undefined && (!Number.isFinite(expireAfterHours) || expireAfterHours <= 0)) {
        throw new Error('Configuracion de auto-cancelacion invalida');
    }

    return {
        enabled: source.enabled !== false,
        expireAfterHours: Number.isFinite(expireAfterHours) && expireAfterHours > 0
            ? expireAfterHours
            : DEFAULT_HORARIOS.autoCancelUnpaidConfig.expireAfterHours,
    };
}

function sanitizeBookingLeadHours(input) {
    if (input === undefined || input === null || input === '') {
        return DEFAULT_HORARIOS.bookingLeadHours;
    }

    const hours = Number(input);

    if (!Number.isFinite(hours) || hours < 0 || hours > 168 || !Number.isInteger(hours)) {
        throw new Error('Anticipacion minima invalida');
    }

    return hours;
}

function sanitizeConfig(payload) {
    return {
        horarioAtencion: sanitizeHorarioAtencion(payload?.horarioAtencion),
        disabledDays: sanitizeDisabledDays(payload?.disabledDays),
        disabledDates: sanitizeDisabledDates(payload?.disabledDates),
        blackoutRanges: sanitizeBlackoutRanges(payload?.blackoutRanges),
        extraCuposConfig: sanitizeExtraCuposConfig(payload?.extraCuposConfig),
        autoCancelUnpaidConfig: sanitizeAutoCancelUnpaidConfig(payload?.autoCancelUnpaidConfig),
        bookingLeadHours: sanitizeBookingLeadHours(payload?.bookingLeadHours),
    };
}

function getGoogleClient() {
    const {
        GOOGLE_OAUTH_CLIENT_ID,
        GOOGLE_OAUTH_CLIENT_SECRET,
        GOOGLE_OAUTH_REFRESH_TOKEN,
    } = process.env;

    if (!GOOGLE_OAUTH_CLIENT_ID || !GOOGLE_OAUTH_CLIENT_SECRET || !GOOGLE_OAUTH_REFRESH_TOKEN) {
        throw new Error('Google OAuth env vars missing for horarios config persistence.');
    }

    const oauthClient = new google.auth.OAuth2(
        GOOGLE_OAUTH_CLIENT_ID,
        GOOGLE_OAUTH_CLIENT_SECRET,
    );

    oauthClient.setCredentials({ refresh_token: GOOGLE_OAUTH_REFRESH_TOKEN });
    return oauthClient;
}

async function getSheetsClient() {
    return google.sheets({ version: 'v4', auth: getGoogleClient() });
}

async function ensureConfigSheetExists(sheets) {
    const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
    const exists = (spreadsheet.data.sheets || []).some((sheet) => sheet.properties?.title === CONFIG_SHEET_NAME);

    if (!exists) {
        await sheets.spreadsheets.batchUpdate({
            spreadsheetId: SHEET_ID,
            requestBody: {
                requests: [{ addSheet: { properties: { title: CONFIG_SHEET_NAME } } }],
            },
        });
    }
}

async function readSheetConfig() {
    const sheets = await getSheetsClient();
    await ensureConfigSheetExists(sheets);

    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: SHEET_ID,
        range: `${CONFIG_SHEET_NAME}!A1`,
    });

    const raw = res.data.values?.[0]?.[0];
    if (!raw) {
        return null;
    }

    return JSON.parse(raw);
}

async function writeSheetConfig(data) {
    const sheets = await getSheetsClient();
    await ensureConfigSheetExists(sheets);

    await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: `${CONFIG_SHEET_NAME}!A1`,
        valueInputOption: 'RAW',
        requestBody: { values: [[JSON.stringify(data)]] },
    });
}

async function readLocalConfig() {
    try {
        const raw = await fs.readFile(LOCAL_DATA_FILE, 'utf8');
        return JSON.parse(raw);
    } catch {
        return DEFAULT_HORARIOS;
    }
}

async function writeLocalConfig(data) {
    try {
        await fs.mkdir(path.dirname(LOCAL_DATA_FILE), { recursive: true });
        await fs.writeFile(LOCAL_DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
        return { localError: null };
    } catch (error) {
        console.warn('Failed writing horarios locally:', error.message);
        return { localError: error };
    }
}

async function readConfig() {
    try {
        const data = await readSheetConfig();
        if (data) {
            return sanitizeConfig(data);
        }
    } catch (error) {
        console.warn('Falling back from Google Sheets horarios config:', error.message);
    }

    try {
        const store = getStore({ name: 'vanessa-studio-config' });
        const raw = await store.get(BLOB_KEY, { type: 'text' });
        if (raw) {
            return JSON.parse(raw);
        }
    } catch (error) {
        console.warn('Falling back to local horarios config:', error.message);
    }

    return readLocalConfig();
}

async function writeConfig(data) {
    let sheetError = null;
    let blobError = null;

    try {
        await writeSheetConfig(data);
    } catch (error) {
        sheetError = error;
        console.warn('Failed writing horarios to Google Sheets config store:', error.message);
    }

    try {
        const store = getStore({ name: 'vanessa-studio-config' });
        await store.set(BLOB_KEY, JSON.stringify(data, null, 2));
    } catch (error) {
        blobError = error;
        console.warn('Failed writing horarios to Netlify Blobs, saving locally instead:', error.message);
    }

    const { localError } = await writeLocalConfig(data);
    return { sheetError, blobError, localError };
}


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

function isAdminPinValid(adminPin) {
    const expected = String(process.env.ADMIN_VALIDATION_PIN || '').trim();
    if (!expected) return false;
    if (typeof adminPin !== 'string' && typeof adminPin !== 'number') return false;
    const provided = String(adminPin).trim();
    if (!provided) return false;
    const bufA = Buffer.from(provided, 'utf8');
    const bufB = Buffer.from(expected, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

exports.handler = async (event) => {
    const corsHeaders = getCorsHeaders(event);
    const origin = event?.headers?.origin || event?.headers?.Origin || '';

    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: isAllowedOrigin(origin) ? 204 : 403,
            headers: corsHeaders,
            body: '',
        };
    }

    if (!isAllowedOrigin(origin)) {
        return { statusCode: 403, headers: corsHeaders, body: JSON.stringify({ error: 'Forbidden origin' }) };
    }

    try {
        if (event.httpMethod === 'GET') {
            const data = await readConfig();
            return {
                statusCode: 200,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify(data || DEFAULT_HORARIOS),
            };
        }

        if (event.httpMethod === 'POST') {
            const providedPin = getHeaderCaseInsensitive(event.headers, 'x-admin-pin');
            if (!isAdminPinValid(providedPin)) {
                return {
                    statusCode: 401,
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ error: 'PIN de administrador requerido o inválido' }),
                };
            }

            const payload = event.body ? JSON.parse(event.body) : {};
            const sanitized = sanitizeConfig(payload);
            const { sheetError, blobError, localError } = await writeConfig(sanitized);

            if (sheetError) {
                throw sheetError;
            }

            return {
                statusCode: 200,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: true,
                    data: sanitized,
                    persistedToSheets: true,
                    persistedToBlobs: !blobError,
                    warning: localError
                            ? 'Persisted remotely, but local fallback write was skipped in this environment.'
                            : null,
                }),
            };
        }

        return {
            statusCode: 405,
            headers: corsHeaders,
            body: JSON.stringify({ error: 'Method Not Allowed' }),
        };
    } catch (error) {
        console.error('Error in horarios function:', error);
        return {
            statusCode: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ error: 'Internal Server Error: ' + error.message }),
        };
    }
};

// Usado por expire-pending-payments para respetar la pausa de auto-cancelacion.
exports.readConfig = readConfig;
