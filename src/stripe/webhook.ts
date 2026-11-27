import Stripe from 'stripe';

// Signature checking is local crypto; this client never makes a network call.
const verifier = new Stripe('sk_test_signature_verification_only');

export class WebhookSignatureError extends Error {
  readonly code = 'invalid_signature';
}

/**
 * Verifies a Stripe webhook against the raw request bytes and returns the parsed event.
 * - `payload` must be the untouched body (Buffer or string). A parsed JSON object is rejected,
 *   because re-serialised JSON never matches the signature.
 * - Several secrets may be given to rotate the endpoint secret without downtime.
 * - Events older than `toleranceSeconds` are rejected (replay protection).
 */
export function verifyWebhook(
  payload: Buffer | string,
  signatureHeader: string | string[] | undefined,
  secrets: string[],
  toleranceSeconds = 300,
): Stripe.Event {
  if (!secrets.length) throw new WebhookSignatureError('no webhook secret configured (STRIPE_WEBHOOK_SECRET)');
  if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) {
    throw new WebhookSignatureError('webhook body must be the raw request body (Buffer), not parsed JSON');
  }
  const header = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!header) throw new WebhookSignatureError('missing Stripe-Signature header');
  let lastError: unknown;
  for (const secret of secrets) {
    try {
      return verifier.webhooks.constructEvent(payload, header, secret, toleranceSeconds);
    } catch (err) {
      lastError = err;
    }
  }
  const message = lastError instanceof Error ? lastError.message : 'signature verification failed';
  throw new WebhookSignatureError(message.split('\n')[0] ?? 'signature verification failed');
}

/** Builds a valid Stripe-Signature header for a payload (tests, `simulate`, the offline demo). */
export function signPayload(payload: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return verifier.webhooks.generateTestHeaderString({ payload, secret, timestamp });
}
