import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { signPayload } from '../src/stripe/webhook.ts';

const run = promisify(execFile);
const BIN = join(import.meta.dirname, '..', 'bin', 'billing.ts');
const env = { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', BILLING_SKIP_DOTENV: '1', LOG_LEVEL: 'silent' };
const cli = (...args: string[]) => run(process.execPath, [BIN, ...args], { env, timeout: 60_000 });

test('cli: simulate all scenarios as JSON', async () => {
  const { stdout } = await cli('simulate', 'all', '--json');
  const results = JSON.parse(stdout) as Array<{ scenario: string; steps: Array<{ access: string; events: Array<{ status: number }> }> }>;
  assert.deepEqual(results.map((r) => r.scenario), ['recovered', 'lost', '3ds', 'cancel', 'security']);
  const recovered = results[0]!;
  assert.match(recovered.steps.at(-1)!.access, /GRANTED \(active\)/);
  const lost = results[1]!;
  assert.match(lost.steps.at(-1)!.access, /BLOCKED \(canceled\)/);
  const security = results[4]!.steps.slice(1).map((s) => s.events[0]!.status);
  assert.deepEqual(security, [400, 400, 400, 400, 200, 200]);
});

test('cli: plans list and unknown scenario', async () => {
  const { stdout } = await cli('plans', 'list');
  assert.match(stdout, /pro-monthly\s+Pro\s+\$99\.00 \/ month\s+\(14-day trial\)/);
  await assert.rejects(cli('simulate', 'nope'), /unknown scenario/);
});

test('cli: verify-signature', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'billing-cli-'));
  const file = join(dir, 'body.json');
  const body = JSON.stringify({ id: 'evt_cli', object: 'event', type: 'invoice.paid', created: 1, livemode: false, data: { object: {} } });
  writeFileSync(file, body);
  const { stdout } = await cli('verify-signature', '--payload', file, '--header', signPayload(body, 'whsec_cli'), '--secret', 'whsec_cli');
  assert.match(stdout, /valid signature: invoice\.paid evt_cli/);
  await assert.rejects(cli('verify-signature', '--payload', file, '--header', signPayload(body, 'whsec_other'), '--secret', 'whsec_cli'), /No signatures found/);
});

test('cli: commands that need MongoDB explain what is missing', async () => {
  await assert.rejects(cli('access', 'u1'), /MONGODB_URI is not set/);
});
