import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
	DEFAULT_ANTIGRAVITY_TIMEOUT_MS,
	findClaudeSession,
	formatBridgeMessage,
	SEND_SCRIPT_PATH,
	sendMessage,
} from './send.ts';
import { startSidecar } from './sidecar.ts';

const SESSION_ID = '59663613-3837-449d-8fa0-261e56cf5f3b';
const CONV_ID = '92e40e3f-0095-40bd-90e6-bf71694834e1';

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'ag-send-test-'));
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
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
process.stdout.write('sent ok\\n');
process.exit(0);
`;
	writeFileSync(binPath, script, 'utf8');
	chmodSync(binPath, 0o700);
	return { binPath, logPath };
}

const execFileAsync = promisify(execFile);

function runSpawn(
	cmd: string,
	args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (c: Buffer) => {
			stdout += c.toString('utf8');
		});
		child.stderr.on('data', (c: Buffer) => {
			stderr += c.toString('utf8');
		});
		child.once('error', reject);
		child.once('close', (status) => resolve({ status, stdout, stderr }));
	});
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('agent-bridge sender', () => {
	it('finds live Claude session even when an earlier stale dead-PID file shares the sessionId', async () => {
		const dir = makeTempDir();
		const sessionsDir = path.join(dir, 'sessions');
		mkdirSync(sessionsDir, { recursive: true });

		const mockSocketPath = path.join(dir, 'claude.sock');
		const received: string[] = [];
		const mockServer = net.createServer((conn) => {
			let buf = '';
			conn.on('data', (c) => {
				buf += c.toString('utf8');
			});
			conn.on('end', () => {
				received.push(buf);
			});
		});
		await new Promise<void>((resolve) =>
			mockServer.listen(mockSocketPath, () => resolve()),
		);

		try {
			// Put a .key file and an alphabetically earlier dead-PID file with same sessionId.
			writeFileSync(path.join(sessionsDir, '00001.key'), 'do-not-read');
			writeFileSync(
				path.join(sessionsDir, '00001.json'),
				JSON.stringify({
					pid: 999999,
					sessionId: SESSION_ID,
					messagingSocketPath: '/tmp/dead.sock',
				}),
			);
			writeFileSync(
				path.join(sessionsDir, `99999-${process.pid}.json`),
				JSON.stringify({
					pid: process.pid,
					sessionId: SESSION_ID,
					messagingSocketPath: mockSocketPath,
				}),
			);

			const found = findClaudeSession(SESSION_ID, sessionsDir);
			assert.equal(found.pid, process.pid);
			assert.equal(found.socketPath, mockSocketPath);

			const res = await sendMessage({
				harness: 'claude',
				targetId: SESSION_ID,
				from: 'Neon',
				conversationId: CONV_ID,
				content: 'Ping from Antigravity',
				sessionsDir,
				relaySocketPath: '/tmp/test-ag-relay.sock',
			});

			assert.equal(res.status, 'written');
			assert.equal(res.pid, process.pid);

			await new Promise((r) => setTimeout(r, 50));
			assert.equal(received.length, 1);
			const wire = JSON.parse(received[0]!.trim()) as {
				type: string;
				message: { role: string; content: string };
			};
			assert.equal(wire.type, 'user');
			assert.equal(wire.message.role, 'user');
			assert.match(wire.message.content, /From: Neon/);
			assert.match(wire.message.content, new RegExp(CONV_ID));
			assert.match(wire.message.content, new RegExp(`claude:${SESSION_ID}`));
			assert.match(wire.message.content, /<<'AGENT_BRIDGE_EOF'/);
			assert.match(wire.message.content, /Ping from Antigravity/);
		} finally {
			await new Promise<void>((resolve) => mockServer.close(() => resolve()));
		}
	});

	it('rejects dead PIDs when no live match exists for sessionId', () => {
		const dir = makeTempDir();
		writeFileSync(
			path.join(dir, '999999.json'),
			JSON.stringify({
				pid: 999999,
				sessionId: SESSION_ID,
				messagingSocketPath: '/tmp/does-not-exist.sock',
			}),
		);
		assert.throws(
			() => findClaudeSession(SESSION_ID, dir),
			/no longer running/i,
		);
	});

	it('runs generated heredoc reply command through /bin/sh with tricky shell chars and preserves Claude sessionId', async () => {
		const dir = makeTempDir();
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([CONV_ID]));
		const { binPath, logPath } = createFakeAgentApi(dir);

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
		});

		try {
			const msg = formatBridgeMessage({
				from: 'Neon',
				conversationId: CONV_ID,
				claudeSessionId: SESSION_ID,
				content: 'Please reply',
				relaySocketPath: socketPath,
				nodePath: process.execPath,
				sendScriptPath: SEND_SCRIPT_PATH,
			});

			const cmdStart = msg.indexOf('Reply command:\n') + 'Reply command:\n'.length;
			const cmdEnd = msg.indexOf('\n\nPlease reply');
			const templateCmd = msg.slice(cmdStart, cmdEnd);

			const trickyReply = [
				"I don't agree, it's fine.",
				'Double "quotes" and $(echo pwned) and `id`.',
				'Line 3 with $HOME and \\backslash.',
			].join('\n');
			const shellCmd = templateCmd.replace('<your reply>', trickyReply);

			const { stdout: out } = await execFileAsync('/bin/sh', ['-c', shellCmd], {
				encoding: 'utf8',
			});
			const parsed = JSON.parse(out.trim()) as { status: string };
			assert.equal(parsed.status, 'sent');

			const recorded = readFileSync(logPath, 'utf8')
				.trim()
				.split('\n')
				.map((l) => JSON.parse(l) as string[]);
			assert.equal(recorded.length, 1);
			const args = recorded[0]!;
			assert.deepEqual(args, [
				'send-message',
				`--title=Message from claude:${SESSION_ID}`,
				CONV_ID,
				`From claude:${SESSION_ID}:\n${trickyReply}\n`,
			]);
		} finally {
			await sidecar.close();
		}
	});

	it('exits non-zero when relay returns ok:false, closes silently, or times out', async () => {
		assert.ok(
			DEFAULT_ANTIGRAVITY_TIMEOUT_MS > 15_000,
			'default client timeout must exceed 15s sidecar timeout',
		);

		const dir = makeTempDir();
		const allowlistPath = path.join(dir, 'allowlist.json');
		writeFileSync(allowlistPath, JSON.stringify([])); // empty -> ok:false
		const { binPath } = createFakeAgentApi(dir);
		const socketPath = path.join(dir, 'state', 'ag-relay.sock');

		const sidecar = await startSidecar({
			socketPath,
			allowlistPath,
			agentapiPath: binPath,
		});

		try {
			// 1. Relay returns ok:false -> CLI exits non-zero.
			const failRes = await runSpawn(process.execPath, [
				SEND_SCRIPT_PATH,
				'antigravity',
				'--conversation',
				CONV_ID,
				'--from',
				`claude:${SESSION_ID}`,
				'--socket',
				socketPath,
				'--content',
				'hi',
			]);
			assert.notEqual(failRes.status, 0);
			assert.match(failRes.stderr, /allowlist/i);
		} finally {
			await sidecar.close();
		}

		// 2. Server closes with no response -> CLI exits non-zero.
		const silentSock = path.join(dir, 'silent.sock');
		const silentServer = net.createServer((conn) => {
			conn.resume();
			conn.end();
		});
		await new Promise<void>((resolve) =>
			silentServer.listen(silentSock, () => resolve()),
		);
		try {
			const res = await runSpawn(process.execPath, [
				SEND_SCRIPT_PATH,
				'antigravity',
				'--conversation',
				CONV_ID,
				'--from',
				`claude:${SESSION_ID}`,
				'--socket',
				silentSock,
				'--content',
				'hi',
			]);
			assert.notEqual(res.status, 0);
			assert.match(res.stderr, /delivery unknown, do not automatically retry/i);
		} finally {
			await new Promise<void>((resolve) => silentServer.close(() => resolve()));
		}

		// 3. Server hangs past timeout -> CLI exits non-zero with do-not-retry warning.
		const slowSock = path.join(dir, 'slow.sock');
		const openConns: net.Socket[] = [];
		const slowServer = net.createServer((conn) => {
			openConns.push(conn);
		});
		await new Promise<void>((resolve) =>
			slowServer.listen(slowSock, () => resolve()),
		);
		try {
			const res = await runSpawn(process.execPath, [
				SEND_SCRIPT_PATH,
				'antigravity',
				'--conversation',
				CONV_ID,
				'--from',
				`claude:${SESSION_ID}`,
				'--socket',
				slowSock,
				'--timeout',
				'150',
				'--content',
				'hi',
			]);
			assert.notEqual(res.status, 0);
			assert.match(res.stderr, /delivery unknown, do not automatically retry/i);
		} finally {
			for (const c of openConns) c.destroy();
			await new Promise<void>((resolve) => slowServer.close(() => resolve()));
		}

		// 4. Post-connect failure (invalid JSON reply) -> warns delivery unknown.
		const badJsonSock = path.join(dir, 'bad-json.sock');
		const badJsonServer = net.createServer((conn) => {
			conn.resume();
			conn.end('not-valid-json\n');
		});
		await new Promise<void>((resolve) =>
			badJsonServer.listen(badJsonSock, () => resolve()),
		);
		try {
			const res = await runSpawn(process.execPath, [
				SEND_SCRIPT_PATH,
				'antigravity',
				'--conversation',
				CONV_ID,
				'--from',
				`claude:${SESSION_ID}`,
				'--socket',
				badJsonSock,
				'--content',
				'hi',
			]);
			assert.notEqual(res.status, 0);
			assert.match(res.stderr, /delivery unknown, do not automatically retry/i);
		} finally {
			await new Promise<void>((resolve) => badJsonServer.close(() => resolve()));
		}

		// 5. Pre-connect failure (ENOENT) -> clearly says message was not sent.
		const missingSock = path.join(dir, 'does-not-exist.sock');
		const preRes = await runSpawn(process.execPath, [
			SEND_SCRIPT_PATH,
			'antigravity',
			'--conversation',
			CONV_ID,
			'--from',
			`claude:${SESSION_ID}`,
			'--socket',
			missingSock,
			'--content',
			'hi',
		]);
		assert.notEqual(preRes.status, 0);
		assert.match(preRes.stderr, /message was not sent/i);
	});
});
