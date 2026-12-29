import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
	type RelayResponse,
	startSidecar,
} from './sidecar.ts';

const CONV_A = '11111111-1111-4111-8111-111111111111';
const CONV_B = '22222222-2222-4222-8222-222222222222';
const CONV_UNLISTED = '33333333-3333-4333-8333-333333333333';

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'ag-bridge-test-'));
	tempDirs.push(dir);
	return dir;
}

function createFakeAgentApi(dir: string): {
	binPath: string;
	logPath: string;
} {
	const binPath = path.join(dir, 'fake-agentapi.mjs');
	const logPath = path.join(dir, 'agentapi-calls.jsonl');
	const script = `#!${process.execPath}
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_AGENTAPI_MODE || 'ok';
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');

if (mode === 'timeout') {
  setTimeout(() => process.exit(0), 5000);
} else if (mode === 'leak') {
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  process.stdout.write('stdout leaked ' + token + '\\n');
  process.stderr.write('stderr leaked ' + token + '\\n');
  process.exit(1);
} else if (mode === 'fail') {
  process.stderr.write('simulated agentapi error\\n');
  process.exit(2);
} else {
  process.stdout.write('sent ok\\n');
  process.exit(0);
}
`;
	writeFileSync(binPath, script, 'utf8');
	chmodSync(binPath, 0o700);
	return { binPath, logPath };
}

function sendRaw(socketPath: string, raw: string): Promise<RelayResponse> {
	return new Promise((resolve, reject) => {
		const sock = net.createConnection({ path: socketPath });
		let data = '';
		sock.on('data', (chunk) => {
			data += chunk.toString('utf8');
		});
		sock.once('error', reject);
		sock.once('end', () => {
			try {
				resolve(JSON.parse(data.trim()) as RelayResponse);
			} catch (err) {
				reject(new Error(`Invalid JSON reply: ${data} (${String(err)})`));
			}
		});
		sock.once('connect', () => {
			sock.end(raw);
		});
	});
}

async function createRealStaleSocket(socketPath: string): Promise<void> {
	mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
	const childCode = `
		import net from 'node:net';
		const s = net.createServer();
		s.listen(${JSON.stringify(socketPath)}, () => {
			process.stdout.write('READY\\n');
		});
	`;
	const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	await new Promise<void>((resolve, reject) => {
		let out = '';
		child.stdout.on('data', (c: Buffer) => {
			out += c.toString('utf8');
			if (out.includes('READY')) resolve();
		});
		child.once('error', reject);
		child.once('exit', (code) => {
			if (!out.includes('READY')) {
				reject(new Error(`Listener child exited early: ${String(code)}`));
			}
		});
	});
	child.kill('SIGKILL');
	await new Promise<void>((resolve) => child.once('exit', () => resolve()));
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('agent-bridge sidecar', () => {
	it('enforces 0700 dir, 0600 socket, prefixes content, and defends against --as-user flag injection', async () => {
		const dir = makeTempDir();
		const sockDir = path.join(dir, 'state');
		const socketPath = path.join(sockDir, 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A]));
		const { binPath, logPath } = createFakeAgentApi(dir);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
			env: { ...process.env, FAKE_AGENTAPI_MODE: 'ok' },
		});

		try {
			assert.equal(statSync(sockDir).mode & 0o777, 0o700);
			assert.equal(statSync(socketPath).mode & 0o777, 0o600);

			// Content is literally "--as-user" and from has control characters.
			const res = await sendRaw(
				socketPath,
				JSON.stringify({
					conversation_id: CONV_A,
					from: 'claude\u0000\n\r\t-peer',
					content: '--as-user',
				}) + '\n',
			);
			assert.equal(res.ok, true);
			assert.equal(res.code, 0);

			const recorded = readFileSync(logPath, 'utf8')
				.trim()
				.split('\n')
				.map((l) => JSON.parse(l) as string[]);
			assert.equal(recorded.length, 1);
			const args = recorded[0]!;
			assert.equal(args.includes('--as-user'), false);
			assert.deepEqual(args, [
				'send-message',
				'--title=Message from claude-peer',
				CONV_A,
				'From claude-peer:\n--as-user',
			]);

			// Non-UUID conversation_id attempting flag injection is rejected.
			const badId = await sendRaw(
				socketPath,
				JSON.stringify({
					conversation_id: '--as-user',
					from: 'claude',
					content: 'hello',
				}) + '\n',
			);
			assert.equal(badId.ok, false);
			assert.match(badId.error ?? '', /UUID/i);
		} finally {
			await sidecar.close();
		}
	});

	it('rejects NUL bytes in content without crashing the sidecar', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A]));
		const { binPath } = createFakeAgentApi(dir);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
		});

		try {
			const nulRes = await sendRaw(
				socketPath,
				JSON.stringify({
					conversation_id: CONV_A,
					from: 'claude',
					content: 'hello\u0000world',
				}) + '\n',
			);
			assert.equal(nulRes.ok, false);
			assert.match(nulRes.error ?? '', /NUL/i);

			// Sidecar must remain alive and serve the next request.
			const okRes = await sendRaw(
				socketPath,
				JSON.stringify({
					conversation_id: CONV_A,
					from: 'claude',
					content: 'still alive',
				}) + '\n',
			);
			assert.equal(okRes.ok, true);
		} finally {
			await sidecar.close();
		}
	});

	it('rejects unlisted conversation IDs without invoking agentapi', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify({ conversation_ids: [CONV_A] }));
		const { binPath, logPath } = createFakeAgentApi(dir);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
		});

		try {
			const res = await sendRaw(
				socketPath,
				JSON.stringify({
					conversation_id: CONV_UNLISTED,
					from: 'claude',
					content: 'hello',
				}) + '\n',
			);
			assert.equal(res.ok, false);
			assert.match(res.error ?? '', /allowlist/i);
			assert.throws(() => readFileSync(logPath, 'utf8'));
		} finally {
			await sidecar.close();
		}
	});

	it('rejects oversized input without invoking agentapi', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A]));
		const { binPath, logPath } = createFakeAgentApi(dir);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
			maxPayloadBytes: 256,
		});

		try {
			const res = await sendRaw(
				socketPath,
				JSON.stringify({
					conversation_id: CONV_A,
					from: 'claude',
					content: 'x'.repeat(512),
				}) + '\n',
			);
			assert.equal(res.ok, false);
			assert.match(res.error ?? '', /limit/i);
			assert.throws(() => readFileSync(logPath, 'utf8'));
		} finally {
			await sidecar.close();
		}
	});

	it('enforces per-conversation limit regardless of from and enforces global limit', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A, CONV_B]));
		const { binPath } = createFakeAgentApi(dir);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
			perConversationLimit: 2,
			globalLimit: 3,
			rateWindowMs: 60_000,
		});

		try {
			const r1 = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_A, from: 'a1', content: 'hi' }) + '\n',
			);
			const r2 = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_A, from: 'a2', content: 'hi' }) + '\n',
			);
			const r3 = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_A, from: 'a3', content: 'hi' }) + '\n',
			);
			assert.equal(r1.ok, true);
			assert.equal(r2.ok, true);
			assert.equal(r3.ok, false);
			assert.match(r3.error ?? '', /Per-conversation rate limit/i);

			const r4 = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_B, from: 'b1', content: 'hi' }) + '\n',
			);
			const r5 = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_B, from: 'b2', content: 'hi' }) + '\n',
			);
			assert.equal(r4.ok, true);
			assert.equal(r5.ok, false);
			assert.match(r5.error ?? '', /Global rate limit/i);
		} finally {
			await sidecar.close();
		}
	});

	it('enforces execFile timeout and returns error', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A]));
		const { binPath } = createFakeAgentApi(dir);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
			timeoutMs: 150,
			env: { ...process.env, FAKE_AGENTAPI_MODE: 'timeout' },
		});

		try {
			const res = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_A, from: 'claude', content: 'hi' }) +
					'\n',
			);
			assert.equal(res.ok, false);
			assert.match(res.error ?? '', /timed out/i);
			assert.match(res.error ?? '', /delivery unknown, do not automatically retry/i);
		} finally {
			await sidecar.close();
		}
	});

	it('redacts injected token values from stdout, stderr, and error', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A]));
		const { binPath } = createFakeAgentApi(dir);
		const fakeSecret = 'super-secret-csrf-token-987654321';

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
			env: {
				...process.env,
				FAKE_AGENTAPI_MODE: 'leak',
				ANTIGRAVITY_CSRF_TOKEN: fakeSecret,
			},
		});

		try {
			const res = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_A, from: 'claude', content: 'hi' }) +
					'\n',
			);
			assert.equal(res.ok, false);
			const serialized = JSON.stringify(res);
			assert.equal(serialized.includes(fakeSecret), false);
			assert.match(res.stdout, /\[REDACTED\]/);
			assert.match(res.stderr, /\[REDACTED\]/);
		} finally {
			await sidecar.close();
		}
	});

	it('replaces a real SIGKILL stale socket, refuses active sockets, and refuses non-socket files', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A]));
		const { binPath } = createFakeAgentApi(dir);

		// Non-socket regular file must NOT be unlinked.
		mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
		writeFileSync(socketPath, 'keep-me');
		await assert.rejects(
			() =>
				startSidecar({
					socketPath,
					allowlistPath,
					agentapiPath: binPath,
				}),
			/non-socket/i,
		);
		assert.equal(existsSync(socketPath), true);
		assert.equal(readFileSync(socketPath, 'utf8'), 'keep-me');
		rmSync(socketPath);

		// Create a real stale Unix socket by SIGKILLing a listening child process.
		await createRealStaleSocket(socketPath);
		assert.equal(statSync(socketPath).isSocket(), true);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
		});

		try {
			// Active listening socket must refuse startup without unlinking.
			await assert.rejects(
				() =>
					startSidecar({
						socketPath,
						allowlistPath,
						agentapiPath: binPath,
					}),
				/already in use/i,
			);

			const res = await sendRaw(
				socketPath,
				JSON.stringify({ conversation_id: CONV_A, from: 'claude', content: 'hi' }) +
					'\n',
			);
			assert.equal(res.ok, true);
		} finally {
			await sidecar.close();
		}
	});

	it('prepends agentapi subcommand when using ANTIGRAVITY_AGENTAPI_EXE, but not for direct agentapiPath', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_A]));

		const logPath = path.join(dir, 'ls-calls.jsonl');
		const fakeLsPath = path.join(dir, 'fake-language-server.mjs');
		const fakeLs = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
if (args[0] !== 'agentapi') {
  process.stderr.write('expected first arg to be agentapi\\n');
  process.exit(2);
}
process.stdout.write('ls agentapi ok\\n');
process.exit(0);
`;
		writeFileSync(fakeLsPath, fakeLs, 'utf8');
		chmodSync(fakeLsPath, 0o700);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			env: {
				...process.env,
				ANTIGRAVITY_AGENTAPI_EXE: fakeLsPath,
			},
		});

		try {
			const res = await sendRaw(
				socketPath,
				JSON.stringify({
					conversation_id: CONV_A,
					from: 'claude',
					content: 'hello via exe',
				}) + '\n',
			);
			assert.equal(res.ok, true);
			assert.equal(res.code, 0);

			const recorded = readFileSync(logPath, 'utf8')
				.trim()
				.split('\n')
				.map((l) => JSON.parse(l) as string[]);
			assert.equal(recorded.length, 1);
			assert.deepEqual(recorded[0], [
				'agentapi',
				'send-message',
				'--title=Message from claude',
				CONV_A,
				'From claude:\nhello via exe',
			]);
		} finally {
			await sidecar.close();
		}
	});
});
