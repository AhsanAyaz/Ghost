const crypto = require('crypto');

// Resend signs webhooks with the Svix scheme: HMAC-SHA256 over
// `${svix-id}.${svix-timestamp}.${rawBody}` keyed with the base64-decoded
// secret (the part after the `whsec_` prefix). Implemented inline with node
// crypto so we don't add an svix dependency for ~40 lines of verification.
// https://resend.com/docs/dashboard/webhooks/verify-webhooks-requests

const SECRET_PREFIX = 'whsec_';
const DEFAULT_TOLERANCE_SECONDS = 5 * 60;

/**
 * @param {object} params
 * @param {string} params.secret - The signing secret from the Resend dashboard (`whsec_...`)
 * @param {object} params.headers - Request headers (lower-cased keys, as express provides them)
 * @param {Buffer|string} params.rawBody - The raw, unparsed request body
 * @param {number} [params.now] - Current time in ms since epoch (injectable for tests)
 * @param {number} [params.toleranceSeconds] - Max allowed clock skew for `svix-timestamp`
 * @returns {{valid: true} | {valid: false, reason: string}}
 */
function verifyResendWebhookSignature({secret, headers, rawBody, now = Date.now(), toleranceSeconds = DEFAULT_TOLERANCE_SECONDS}) {
    if (!secret || typeof secret !== 'string' || !secret.startsWith(SECRET_PREFIX)) {
        return {valid: false, reason: 'invalid signing secret (expected whsec_ prefix)'};
    }

    const svixId = headers?.['svix-id'];
    const svixTimestamp = headers?.['svix-timestamp'];
    const svixSignature = headers?.['svix-signature'];

    if (!svixId || !svixTimestamp || !svixSignature) {
        return {valid: false, reason: 'missing svix-id, svix-timestamp or svix-signature header'};
    }

    const timestampSeconds = parseInt(svixTimestamp, 10);
    if (!Number.isFinite(timestampSeconds)) {
        return {valid: false, reason: 'invalid svix-timestamp header'};
    }

    const ageSeconds = Math.abs((now / 1000) - timestampSeconds);
    if (ageSeconds > toleranceSeconds) {
        return {valid: false, reason: `svix-timestamp outside tolerance (${Math.round(ageSeconds)}s > ${toleranceSeconds}s)`};
    }

    let secretBytes;
    try {
        secretBytes = Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64');
    } catch (err) {
        return {valid: false, reason: 'signing secret is not valid base64'};
    }
    if (secretBytes.length === 0) {
        return {valid: false, reason: 'signing secret is empty'};
    }

    const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
    const signedContent = `${svixId}.${svixTimestamp}.${body}`;
    const expected = crypto
        .createHmac('sha256', secretBytes)
        .update(signedContent, 'utf8')
        .digest();

    // The header can carry several space-delimited signatures (e.g. after a
    // secret rotation): `v1,base64sig v1,otherbase64sig`. Any match passes.
    const candidates = String(svixSignature).split(' ');
    for (const candidate of candidates) {
        const [version, signature] = candidate.split(',');
        if (version !== 'v1' || !signature) {
            continue;
        }

        const candidateBytes = Buffer.from(signature, 'base64');
        if (candidateBytes.length !== expected.length) {
            continue;
        }

        if (crypto.timingSafeEqual(candidateBytes, expected)) {
            return {valid: true};
        }
    }

    return {valid: false, reason: 'signature mismatch'};
}

module.exports = verifyResendWebhookSignature;
