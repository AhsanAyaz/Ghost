const assert = require('node:assert/strict');
const crypto = require('crypto');
const sinon = require('sinon');
const logging = require('@tryghost/logging');

const ResendWebhookController = require('../../../../../core/server/services/email-analytics/resend-webhook-controller');
// Named export since upstream converted event-processing-result to TypeScript.
// It was a default export when this fork branched at 6.37.
const {EventProcessingResult} = require('../../../../../core/server/services/email-analytics/event-processing-result');

const SECRET_BYTES = Buffer.from('super-secret-signing-key');
const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;

function signedRequest(payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const id = 'msg_2yZbUb1Nq7mA9';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
        .createHmac('sha256', SECRET_BYTES)
        .update(`${id}.${timestamp}.${body.toString('utf8')}`, 'utf8')
        .digest('base64');

    return {
        body,
        headers: {
            'svix-id': id,
            'svix-timestamp': timestamp,
            'svix-signature': `v1,${signature}`
        }
    };
}

function buildResponse() {
    return {
        writeHead: sinon.stub(),
        end: sinon.stub()
    };
}

const OPENED_PAYLOAD = {
    type: 'email.opened',
    created_at: '2026-08-01T10:00:00.000Z',
    data: {
        email_id: '56761188-7520-42d8-8898-ff6fc54ce618',
        to: ['member@example.com'],
        tags: {'ghost-email-id': '62f3aebaaa887b504a40519f'}
    }
};

describe('ResendWebhookController', function () {
    let config;
    let service;
    let analyticsServiceWrapper;
    let loggingWarnStub;
    let loggingErrorStub;

    beforeEach(function () {
        config = {get: sinon.stub()};
        config.get.withArgs('bulkEmail').returns({resend: {webhookSigningSecret: SECRET}});
        service = {
            processEvent: sinon.stub().resolves(new EventProcessingResult({
                opened: 1,
                emailIds: ['62f3aebaaa887b504a40519f'],
                memberIds: ['62ed25f69ae8f1a8c22d1a2f']
            })),
            aggregateStats: sinon.stub().resolves({emailAggregationTimeMs: 0, memberAggregationTimeMs: 0})
        };
        // Mirrors the real module shape: services/email-analytics exports a
        // module-level init() plus `newsletters` and `automations` wrappers, and
        // the service hangs off the WRAPPER, not the module. The previous stub
        // put `service` on the module itself, which matched Ghost 6.37 — so this
        // suite stayed green while production 500'd on every webhook after the
        // 6.57 upgrade. Keep this stub honest to the module or it tests nothing.
        analyticsServiceWrapper = {
            newsletters: {},
            init: sinon.stub().callsFake(function () {
                this.newsletters.service = service;
            })
        };
        loggingWarnStub = sinon.stub(logging, 'warn');
        loggingErrorStub = sinon.stub(logging, 'error');
    });

    afterEach(function () {
        sinon.restore();
    });

    function buildController() {
        return new ResendWebhookController({config, analyticsServiceWrapper});
    }

    it('responds 404 and logs when the signing secret is not configured', async function () {
        config.get = sinon.stub().returns({resend: {}});
        const controller = buildController();
        const {body, headers} = signedRequest(OPENED_PAYLOAD);
        const res = buildResponse();

        await controller.handle({body, headers}, res);

        sinon.assert.calledWith(res.writeHead, 404);
        sinon.assert.calledWithMatch(loggingWarnStub, /webhookSigningSecret/);
        sinon.assert.notCalled(service.processEvent);
    });

    it('responds 401 and logs on an invalid signature', async function () {
        const controller = buildController();
        const {body, headers} = signedRequest(OPENED_PAYLOAD);
        headers['svix-signature'] = `v1,${Buffer.alloc(32).toString('base64')}`;
        const res = buildResponse();

        await controller.handle({body, headers}, res);

        sinon.assert.calledWith(res.writeHead, 401);
        sinon.assert.calledWithMatch(loggingWarnStub, /Rejected webhook/);
        sinon.assert.notCalled(service.processEvent);
    });

    it('responds 401 when svix headers are missing entirely', async function () {
        const controller = buildController();
        const {body} = signedRequest(OPENED_PAYLOAD);
        const res = buildResponse();

        await controller.handle({body, headers: {}}, res);

        sinon.assert.calledWith(res.writeHead, 401);
        sinon.assert.notCalled(service.processEvent);
    });

    it('responds 400 on a signed but unparseable body', async function () {
        const controller = buildController();
        const body = Buffer.from('not-json', 'utf8');
        const id = 'msg_x';
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = crypto
            .createHmac('sha256', SECRET_BYTES)
            .update(`${id}.${timestamp}.not-json`, 'utf8')
            .digest('base64');
        const res = buildResponse();

        await controller.handle({
            body,
            headers: {'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}`}
        }, res);

        sinon.assert.calledWith(res.writeHead, 400);
        sinon.assert.notCalled(service.processEvent);
    });

    it('processes a valid opened event and aggregates stats', async function () {
        const controller = buildController();
        const {body, headers} = signedRequest(OPENED_PAYLOAD);
        const res = buildResponse();

        await controller.handle({body, headers}, res);

        sinon.assert.calledOnce(service.processEvent);
        const event = service.processEvent.getCall(0).args[0];
        assert.equal(event.type, 'opened');
        assert.equal(event.recipientEmail, 'member@example.com');
        assert.equal(event.emailId, '62f3aebaaa887b504a40519f');

        sinon.assert.calledOnce(service.aggregateStats);
        const [result, includeOpenedEvents] = service.aggregateStats.getCall(0).args;
        assert.deepEqual(result.emailIds, ['62f3aebaaa887b504a40519f']);
        assert.equal(includeOpenedEvents, true);

        sinon.assert.calledWith(res.writeHead, 200);
    });

    it('passes includeOpenedEvents=false for non-opened events', async function () {
        service.processEvent.resolves(new EventProcessingResult({
            delivered: 1,
            emailIds: ['62f3aebaaa887b504a40519f'],
            memberIds: ['62ed25f69ae8f1a8c22d1a2f']
        }));
        const controller = buildController();
        const {body, headers} = signedRequest({...OPENED_PAYLOAD, type: 'email.delivered'});
        const res = buildResponse();

        await controller.handle({body, headers}, res);

        assert.equal(service.aggregateStats.getCall(0).args[1], false);
        sinon.assert.calledWith(res.writeHead, 200);
    });

    it('responds 200 without processing for unhandled event types', async function () {
        const controller = buildController();
        const {body, headers} = signedRequest({...OPENED_PAYLOAD, type: 'email.sent'});
        const res = buildResponse();

        await controller.handle({body, headers}, res);

        sinon.assert.calledWith(res.writeHead, 200);
        sinon.assert.notCalled(service.processEvent);
    });

    it('logs and skips aggregation when the event cannot be correlated', async function () {
        service.processEvent.resolves(new EventProcessingResult({unprocessable: 1}));
        const controller = buildController();
        const {body, headers} = signedRequest(OPENED_PAYLOAD);
        const res = buildResponse();

        await controller.handle({body, headers}, res);

        sinon.assert.calledWithMatch(loggingWarnStub, /Could not correlate/);
        sinon.assert.notCalled(service.aggregateStats);
        sinon.assert.calledWith(res.writeHead, 200);
    });

    it('responds 500 so Resend retries when processing fails', async function () {
        service.processEvent.rejects(new Error('db exploded'));
        const controller = buildController();
        const {body, headers} = signedRequest(OPENED_PAYLOAD);
        const res = buildResponse();

        await controller.handle({body, headers}, res);

        sinon.assert.calledWith(res.writeHead, 500);
        sinon.assert.called(loggingErrorStub);
    });
});
