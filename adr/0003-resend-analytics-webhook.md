# Receive Resend Email Analytics via a Signed Webhook

## Status
Accepted

## Context

This fork replaced Mailgun bulk email with Resend
(`ghost/core/core/server/services/email-service/resend-email-provider.js`).
Ghost's email analytics were built around Mailgun's *polling* Events API:
a scheduled job calls `provider.fetchLatest()` and feeds normalized events
into `EmailAnalyticsService#processEvent`. Resend has no polling API — it
pushes events via webhooks — so `email-analytics-provider-resend.js` is a
deliberate no-op. The consequence in production: newsletters send and clicks
count (Ghost-side redirects), but **opens stay at 0% forever** because no
webhook receiver existed.

A second problem is event correlation. Mailgun events carry
`user-variables.email-id` (the Ghost email id) plus a per-batch
`message-id` that Ghost stores in `email_batches.provider_id`. The Resend
send path stores only the *first Resend email id of the last batch* as the
provider id, and Resend webhook events carry a *per-recipient*
`data.email_id` — so the provider-id join only ever matches one recipient
per send.

## Decision

1. **Webhook receiver** at `POST /members/webhooks/resend`, mounted in
   `ghost/core/core/server/web/members/app.js` next to the Stripe webhook,
   using `bodyParser.raw` (the signature is computed over the exact bytes).
   Controller: `services/email-analytics/resend-webhook-controller.js`.

2. **Signature verification** implemented inline with node `crypto`
   (`services/email-analytics/lib/resend-webhook-verifier.js`), no new
   dependency. Resend uses the Svix scheme: HMAC-SHA256 over
   `${svix-id}.${svix-timestamp}.${rawBody}`, keyed with the base64-decoded
   secret after the `whsec_` prefix; constant-time compare
   (`crypto.timingSafeEqual`); ±5 minute timestamp tolerance; multiple
   space-delimited `v1,<sig>` entries accepted (secret rotation). Unsigned
   or invalid requests get a 401 and a logged warning.

3. **Event mapping** (`services/email-analytics/lib/resend-event-mapper.js`)
   translates Resend payloads into the internal shape MailgunClient's
   `normalizeEvent` produces, then reuses the existing pipeline
   (`EmailAnalyticsService#processEvent` + `#aggregateStats`):

   | Resend event | Internal event |
   |---|---|
   | `email.delivered` | `delivered` |
   | `email.opened` | `opened` |
   | `email.bounced` (`bounce.type` Transient) | `failed`, temporary |
   | `email.bounced` (Permanent/Undetermined) | `failed`, permanent |
   | `email.delivery_delayed` | `failed`, temporary |
   | `email.failed` | `failed`, permanent |
   | `email.complained` | `complained` |
   | `email.sent`, `email.clicked`, others | acknowledged, not processed (clicks are tracked Ghost-side) |

   Stats are aggregated immediately per event (the polling pipeline
   aggregates per fetch; webhooks arrive one at a time, and without
   aggregation `emails.opened_count` never updates).

4. **Join key**: the send path now attaches a `ghost-email-id` tag (the
   Ghost email id) to every email — Resend echoes tags back in webhook
   payloads, the exact analogue of Mailgun's `user-variables.email-id`.
   The mapper reads the tag first, falls back to an echoed
   `X-Ghost-Email-Id` header when present, and finally to
   `data.email_id` → `email_batches.provider_id` (which only matches one
   recipient per send, see Context). Recipient resolution is then
   `email_recipients WHERE member_email = to[0] AND email_id = <ghost id>`,
   identical to the Mailgun path.

5. **Config**: `bulkEmail.resend.webhookSigningSecret` (sibling of
   `bulkEmail.resend.apiKey`). When unset the endpoint responds 404 and
   logs a clear warning once — analytics stay off until the secret is
   configured.

## Consequences

- Emails sent *before* this change carry no `ghost-email-id` tag; their
  webhook events only correlate for the single recipient whose Resend id
  landed in `email_batches.provider_id`. Historical opens are not
  recoverable (Resend has no events polling API).
- Resend retries failed deliveries; processing responds 500 on internal
  errors so retries happen, and event handling is idempotent
  (`opened_at`/`delivered_at` are only set once).
- Send-side open tracking cannot be requested per email via the API: Resend
  enables open/click tracking **per domain in the dashboard**. Without that
  toggle, no `email.opened` events are emitted at all.

## Owner setup (Resend dashboard)

1. **Enable open tracking on the sending domain**: Resend dashboard →
   Domains → select the newsletter domain → enable *Open Tracking*
   (click tracking can stay off; Ghost tracks clicks itself).
2. **Create the webhook**: Resend dashboard → Webhooks → Add Webhook →
   URL `https://blog.codewithahsan.dev/members/webhooks/resend/` →
   subscribe to `email.delivered`, `email.opened`, `email.bounced`,
   `email.delivery_delayed`, `email.failed`, `email.complained`.
3. **Configure the signing secret**: copy the webhook's signing secret
   (`whsec_...`) into Ghost config as
   `bulkEmail.resend.webhookSigningSecret` (e.g.
   `bulkEmail__resend__webhookSigningSecret` as an environment variable)
   and restart Ghost.
4. Verify: send a newsletter, open it, and check the logs for
   `[ResendWebhook]` lines; the post's open rate should move within a
   minute.
