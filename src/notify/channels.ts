import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { NotificationRecord } from '../types.ts';
import type { Logger } from '../log.ts';

export interface Sender {
  readonly name: string;
  send(n: NotificationRecord): Promise<void>;
}

export class PermanentError extends Error {}

type FetchLike = typeof fetch;

async function postJson(fetchImpl: FetchLike, url: string, body: unknown, headers: Record<string, string> = {}, timeoutMs = 10_000) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.ok) return res;
  const detail = (await res.text().catch(() => '')).slice(0, 300);
  const msg = `HTTP ${res.status} from ${new URL(url).host}: ${detail}`;
  // 4xx (except 408/429) will never succeed on retry.
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new PermanentError(msg);
  throw new Error(msg);
}

/** Transactional email through Resend (https://resend.com). */
export function resendSender(opts: { apiKey: string; from: string; replyTo?: string; fetchImpl?: FetchLike }): Sender {
  const f = opts.fetchImpl ?? fetch;
  return {
    name: 'resend',
    async send(n) {
      if (!n.to) throw new PermanentError('email notification without recipient');
      await postJson(
        f,
        'https://api.resend.com/emails',
        { from: opts.from, to: [n.to], subject: n.subject, text: n.text, html: n.html, ...(opts.replyTo ? { reply_to: opts.replyTo } : {}) },
        { authorization: `Bearer ${opts.apiKey}`, 'idempotency-key': n.key.slice(0, 256) },
      );
    },
  };
}

/** Team alerts to a Slack incoming webhook. */
export function slackSender(opts: { webhookUrl: string; fetchImpl?: FetchLike }): Sender {
  const f = opts.fetchImpl ?? fetch;
  return {
    name: 'slack',
    async send(n) {
      await postJson(f, opts.webhookUrl, { text: n.text });
    },
  };
}

/** Appends each notification as one JSON line (local dev, demos, audits). */
export function fileSender(path: string): Sender {
  return {
    name: 'outbox-file',
    async send(n) {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, JSON.stringify({ at: new Date().toISOString(), channel: n.channel, template: n.template, to: n.to, subject: n.subject, text: n.text }) + '\n');
    },
  };
}

export function consoleSender(log: Logger): Sender {
  return {
    name: 'console',
    async send(n) {
      log.info(`[${n.channel}] ${n.to ? `to ${n.to}: ` : ''}${n.subject}`, { template: n.template });
    },
  };
}

export function memorySender(): Sender & { sent: NotificationRecord[] } {
  const sent: NotificationRecord[] = [];
  return {
    name: 'memory',
    sent,
    async send(n) {
      sent.push(n);
    },
  };
}
