import type { Repo } from '../db/repo.ts';
import type { NotificationChannel, NotificationRecord } from '../types.ts';
import { errMessage, type Logger } from '../log.ts';
import { PermanentError, type Sender } from './channels.ts';

export const MAX_ATTEMPTS = 6;
const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000];

export interface NotifyInput {
  key: string;
  channel: NotificationChannel;
  template: string;
  to?: string | null;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Outbox pattern: handlers enqueue notifications in the database (deduplicated by key), then the
 * dispatcher delivers them. A webhook retry or a crash can never send the same email twice, and a
 * failed send is retried with backoff instead of failing the Stripe webhook.
 */
export class Notifier {
  private repo: Repo;
  private senders: Partial<Record<NotificationChannel, Sender>>;
  private log: Logger;
  private now: () => Date;

  constructor(repo: Repo, senders: Partial<Record<NotificationChannel, Sender>>, log: Logger, now: () => Date = () => new Date()) {
    this.repo = repo;
    this.senders = senders;
    this.log = log;
    this.now = now;
  }

  /** Returns false when this key was already queued (idempotent). */
  async enqueue(input: NotifyInput): Promise<boolean> {
    const now = this.now();
    const hasSender = Boolean(this.senders[input.channel]);
    const missingRecipient = input.channel === 'email' && !input.to;
    const rec: NotificationRecord = {
      key: input.key,
      channel: input.channel,
      template: input.template,
      to: input.to ?? null,
      subject: input.subject,
      text: input.text,
      ...(input.html ? { html: input.html } : {}),
      status: hasSender && !missingRecipient ? 'pending' : 'skipped',
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
      ...(missingRecipient ? { lastError: 'no recipient email' } : !hasSender ? { lastError: `no ${input.channel} channel configured` } : {}),
    };
    return this.repo.enqueueNotification(rec);
  }

  /** Delivers due notifications. Returns counts for logs and the CLI. */
  async flush(limit = 50): Promise<{ sent: number; failed: number; retrying: number }> {
    const due = await this.repo.listPendingNotifications(this.now(), limit);
    const out = { sent: 0, failed: 0, retrying: 0 };
    for (const n of due) {
      const sender = this.senders[n.channel];
      if (!sender) {
        await this.repo.updateNotification(n.key, { status: 'skipped', lastError: `no ${n.channel} channel configured` });
        continue;
      }
      const attempts = n.attempts + 1;
      try {
        await sender.send(n);
        await this.repo.updateNotification(n.key, { status: 'sent', attempts, sentAt: this.now() });
        out.sent++;
        this.log.info('notification sent', { key: n.key, via: sender.name });
      } catch (err) {
        const message = errMessage(err);
        const permanent = err instanceof PermanentError || attempts >= MAX_ATTEMPTS;
        const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]!;
        await this.repo.updateNotification(n.key, {
          status: permanent ? 'failed' : 'pending',
          attempts,
          lastError: message,
          nextAttemptAt: new Date(this.now().getTime() + delay),
        });
        if (permanent) out.failed++;
        else out.retrying++;
        this.log.warn('notification delivery failed', { key: n.key, via: sender.name, attempts, permanent, error: message });
      }
    }
    return out;
  }
}
