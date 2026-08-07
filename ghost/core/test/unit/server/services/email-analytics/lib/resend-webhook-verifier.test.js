const assert = require('node:assert/strict');
const crypto = require('crypto');

const verifyResendWebhookSignature = require('../../../../../../core/server/services/email-analytics/lib/resend-webhook-verifier');

const SECRET_BYTES = Buffer.from('super-secret-signing-key');
const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;

function sign({id, timestamp, body, secretBytes = SECRET_BYTES}) {
    return crypto
        .createHmac('sha256', secretBytes)
        .update(`${id}.${timestamp}.${body}`, 'utf8')
        .digest('base64');
}

function buildRequest({body = '{"type":"email.opened"}', now = 1700000000000} = {}) {
    const id = 'msg_2yZbUb1Nq7mA9';
    const timestamp = String(Math.floor(now / 1000));
    return {
        body,
        now,
        headers: {
            'svix-id': id,
            'svix-timestamp': timestamp,
            'svix-signature': `v1,${sign({id, timestamp, body})}`
        }
    };
}

describe('verifyResendWebhookSignature', function () {
    it('accepts a correctly signed payload', function () {
        const {body, headers, now} = buildRequest();
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: body, now});
        assert.deepEqual(result, {valid: true});
    });

    it('accepts a raw Buffer body', function () {
        const {body, headers, now} = buildRequest();
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: Buffer.from(body, 'utf8'), now});
        assert.deepEqual(result, {valid: true});
    });

    it('accepts when one of several space-delimited signatures matches', function () {
        const {body, headers, now} = buildRequest();
        headers['svix-signature'] = `v1,${Buffer.alloc(32).toString('base64')} ${headers['svix-signature']}`;
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: body, now});
        assert.deepEqual(result, {valid: true});
    });

    it('rejects a tampered body', function () {
        const {headers, now} = buildRequest();
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: '{"type":"email.bounced"}', now});
        assert.equal(result.valid, false);
        assert.match(result.reason, /signature mismatch/);
    });

    it('rejects a signature made with the wrong secret', function () {
        const {body, headers, now} = buildRequest();
        const wrongSecret = `whsec_${Buffer.from('some-other-key').toString('base64')}`;
        const result = verifyResendWebhookSignature({secret: wrongSecret, headers, rawBody: body, now});
        assert.equal(result.valid, false);
        assert.match(result.reason, /signature mismatch/);
    });

    it('rejects a timestamp older than the tolerance', function () {
        const now = 1700000000000;
        const {body, headers} = buildRequest({now});
        // Verified 6 minutes after signing — outside the 5 minute tolerance
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: body, now: now + 6 * 60 * 1000});
        assert.equal(result.valid, false);
        assert.match(result.reason, /outside tolerance/);
    });

    it('rejects a timestamp too far in the future', function () {
        const now = 1700000000000;
        const {body, headers} = buildRequest({now: now + 6 * 60 * 1000});
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: body, now});
        assert.equal(result.valid, false);
        assert.match(result.reason, /outside tolerance/);
    });

    it('rejects missing svix headers', function () {
        const {body, headers, now} = buildRequest();
        for (const header of ['svix-id', 'svix-timestamp', 'svix-signature']) {
            const partial = {...headers};
            delete partial[header];
            const result = verifyResendWebhookSignature({secret: SECRET, headers: partial, rawBody: body, now});
            assert.equal(result.valid, false, `expected rejection when ${header} is missing`);
            assert.match(result.reason, /missing svix/);
        }
    });

    it('rejects a non-numeric timestamp header', function () {
        const {body, headers, now} = buildRequest();
        headers['svix-timestamp'] = 'not-a-number';
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: body, now});
        assert.equal(result.valid, false);
        assert.match(result.reason, /invalid svix-timestamp/);
    });

    it('rejects a secret without the whsec_ prefix', function () {
        const {body, headers, now} = buildRequest();
        const result = verifyResendWebhookSignature({secret: SECRET_BYTES.toString('base64'), headers, rawBody: body, now});
        assert.equal(result.valid, false);
        assert.match(result.reason, /whsec_/);
    });

    it('rejects signature entries with an unknown version', function () {
        const {body, headers, now} = buildRequest();
        headers['svix-signature'] = headers['svix-signature'].replace('v1,', 'v2,');
        const result = verifyResendWebhookSignature({secret: SECRET, headers, rawBody: body, now});
        assert.equal(result.valid, false);
        assert.match(result.reason, /signature mismatch/);
    });
});
