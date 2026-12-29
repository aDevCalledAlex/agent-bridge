import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	DEFAULT_SOCKET_PATH,
	type RelayResponse,
	sanitizeFrom,
} from './sidecar.ts';

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_CLAUDE_SESSIONS_DIR = path.join(
	os.homedir(),
	'.claude',
	'sessions',
);

export const STABLE_NODE_PATH = path.join(
	os.homedir(),
	'.local',
	'share',
	'fnm',
	'aliases',
	'default',
	'bin',
	'node',
);

export const SEND_SCRIPT_PATH = fileURLToPath(import.meta.url);

// Must exceed sidecar's default 15s agentapi timeout so slow sends don't look
// like silent failures and invite duplicate retries.
export const DEFAULT_ANTIGRAVITY_TIMEOUT_MS = 20_000;

export interface ClaudeSessionInfo {
	sessionId: string;
	pid: number;
	socketPath: string;
}

export type SendMessageInput =
	| {
			harness: 'claude';
			targetId: string;
			from: string;
			conversationId: string;
			content: string;
			sessionsDir?: string;
			relaySocketPath?: string;
			nodePath?: string;
			sendScriptPath?: string;
			timeoutMs?: number;
	  }
	| {
			harness: 'antigravity';
			targetId: string;
			from: string;
			content: string;
			relaySocketPath?: string;
			timeoutMs?: number;
	  };

export type SendMessageResult =
	| {
			status: 'written';
			harness: 'claude';
			targetId: string;
			pid: number;
			socketPath: string;
	  }
	| {
			status: 'sent';
			harness: 'antigravity';
			targetId: string;
			socketPath: string;
			response: RelayResponse;
	  };

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
}

export function findClaudeSession(
	sessionId: string,
	sessionsDir = DEFAULT_CLAUDE_SESSIONS_DIR,
): ClaudeSessionInfo {
	if (!UUID_RE.test(sessionId)) {
		throw new Error('Claude sessionId must be a valid UUID');
	}
	let entries: string[];
	try {
		entries = readdirSync(sessionsDir).sort();
	} catch (err) {
		throw new Error(
			`Unable to read Claude sessions directory: ${(err as Error).message}`,
			{ cause: err },
		);
	}

	const targetLower = sessionId.toLowerCase();
	let deadPid: number | null = null;
	let missingSocketPid: number | null = null;

	for (const entry of entries) {
		// Strictly read .json session files; never touch .key or other files.
		if (!entry.endsWith('.json')) continue;
		const fullPath = path.join(sessionsDir, entry);
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
		const rec = parsed as Record<string, unknown>;
		const recSessionId = rec['sessionId'];
		if (
			typeof recSessionId === 'string' &&
			recSessionId.toLowerCase() === targetLower
		) {
			const recPid = rec['pid'];
			const pid = typeof recPid === 'number' ? recPid : Number.NaN;
			const recSocket = rec['messagingSocketPath'];
			const socketPath = typeof recSocket === 'string' ? recSocket : '';
			if (!isProcessAlive(pid)) {
				deadPid = pid;
				continue;
			}
			if (!socketPath) {
				missingSocketPid = pid;
				continue;
			}
			return { sessionId: recSessionId, pid, socketPath };
		}
	}

	if (missingSocketPid !== null) {
		throw new Error(
			`Claude session ${sessionId} (PID ${missingSocketPid}) has no messagingSocketPath`,
		);
	}
	if (deadPid !== null) {
		throw new Error(
			`Claude session ${sessionId} (PID ${deadPid}) is no longer running`,
		);
	}
	throw new Error(`No live Claude session found for sessionId ${sessionId}`);
}

function shellSingleQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function formatBridgeMessage(params: {
	from: string;
	conversationId: string;
	claudeSessionId: string;
	content: string;
	relaySocketPath?: string;
	nodePath?: string;
	sendScriptPath?: string;
}): string {
	const from = sanitizeFrom(params.from);
	if (!from) throw new Error('from label must be non-empty');
	if (!UUID_RE.test(params.conversationId)) {
		throw new Error('conversationId must be a valid UUID');
	}
	if (!UUID_RE.test(params.claudeSessionId)) {
		throw new Error('claudeSessionId must be a valid UUID');
	}
	const nodePath = params.nodePath ?? STABLE_NODE_PATH;
	const sendScriptPath = params.sendScriptPath ?? SEND_SCRIPT_PATH;
	const replyFrom = `claude:${params.claudeSessionId}`;
	const socketFlag = params.relaySocketPath
		? ` --socket ${shellSingleQuote(params.relaySocketPath)}`
		: '';
	const replyCmd = [
		`${shellSingleQuote(nodePath)} ${shellSingleQuote(sendScriptPath)} antigravity --conversation ${shellSingleQuote(params.conversationId)} --from ${shellSingleQuote(replyFrom)}${socketFlag} --content-stdin <<'AGENT_BRIDGE_EOF'`,
		'<your reply>',
		'AGENT_BRIDGE_EOF',
	].join('\n');

	return [
		`[agent-bridge] From: ${from}`,
		`Conversation ID: ${params.conversationId}`,
		'Reply command:',
		replyCmd,
		'',
		params.content,
	].join('\n');
}

function writeSocketLine(
	socketPath: string,
	line: string,
	timeoutMs: number,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const sock = net.createConnection({ path: socketPath });
		let settled = false;
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			sock.destroy();
			reject(err);
		};
		sock.setTimeout(timeoutMs, () => {
			fail(new Error(`Socket write timed out after ${timeoutMs}ms`));
		});
		sock.once('error', fail);
		sock.once('connect', () => {
			sock.end(line + '\n', 'utf8', () => {
				if (settled) return;
				settled = true;
				resolve();
			});
		});
	});
}

function requestRelaySocket(
	socketPath: string,
	line: string,
	timeoutMs: number,
): Promise<RelayResponse> {
	return new Promise((resolve, reject) => {
		const sock = net.createConnection({ path: socketPath });
		let settled = false;
		let connected = false;
		let data = '';

		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			sock.destroy();
			reject(err);
		};

		sock.setTimeout(timeoutMs, () => {
			fail(
				new Error(
					`Timed out waiting for relay response after ${timeoutMs}ms (delivery unknown, do not automatically retry)`,
				),
			);
		});
		sock.once('error', (err: Error) => {
			if (!connected) {
				fail(
					new Error(
						`Relay connection failed before send (${err.message}); message was not sent`,
						{ cause: err },
					),
				);
				return;
			}
			fail(
				new Error(
					`Relay socket error after connect (${err.message}) (delivery unknown, do not automatically retry)`,
					{ cause: err },
				),
			);
		});
		sock.on('data', (chunk: Buffer) => {
			data += chunk.toString('utf8');
		});
		sock.once('end', () => {
			if (settled) return;
			settled = true;
			const trimmed = data.trim();
			if (!trimmed) {
				reject(
					new Error(
						'Relay closed connection with no response (delivery unknown, do not automatically retry)',
					),
				);
				return;
			}
			try {
				const parsed = JSON.parse(trimmed) as RelayResponse;
				if (typeof parsed.ok !== 'boolean') {
					reject(
						new Error(
							`Malformed relay response: ${trimmed} (delivery unknown, do not automatically retry)`,
						),
					);
					return;
				}
				resolve(parsed);
			} catch (err) {
				reject(
					new Error(
						`Invalid JSON from relay: ${trimmed} (delivery unknown, do not automatically retry)`,
						{ cause: err },
					),
				);
			}
		});
		sock.once('connect', () => {
			connected = true;
			sock.end(line + '\n', 'utf8');
		});
	});
}

export async function sendMessage(
	input: SendMessageInput,
): Promise<SendMessageResult> {
	if (input.harness === 'claude') {
		const session = findClaudeSession(input.targetId, input.sessionsDir);
		const formatted = formatBridgeMessage({
			from: input.from,
			conversationId: input.conversationId,
			claudeSessionId: session.sessionId,
			content: input.content,
			relaySocketPath: input.relaySocketPath,
			nodePath: input.nodePath,
			sendScriptPath: input.sendScriptPath,
		});
		const wireLine = JSON.stringify({
			type: 'user',
			message: { role: 'user', content: formatted },
		});
		await writeSocketLine(session.socketPath, wireLine, input.timeoutMs ?? 5000);
		return {
			status: 'written',
			harness: 'claude',
			targetId: session.sessionId,
			pid: session.pid,
			socketPath: session.socketPath,
		};
	}

	if (input.harness === 'antigravity') {
		if (!UUID_RE.test(input.targetId)) {
			throw new Error('Antigravity conversation ID must be a valid UUID');
		}
		const from = sanitizeFrom(input.from);
		if (!from) {
			throw new Error('from label must be non-empty');
		}
		if (!input.content || input.content.trim().length === 0) {
			throw new Error('content must be non-empty');
		}
		const socketPath = input.relaySocketPath ?? DEFAULT_SOCKET_PATH;
		const timeoutMs = input.timeoutMs ?? DEFAULT_ANTIGRAVITY_TIMEOUT_MS;
		const wireLine = JSON.stringify({
			conversation_id: input.targetId,
			from,
			content: input.content,
		});
		const response = await requestRelaySocket(socketPath, wireLine, timeoutMs);
		if (!response.ok) {
			throw new Error(
				response.error ||
					response.stderr.trim() ||
					`Relay returned ok:false (code ${String(response.code)})`,
			);
		}
		return {
			status: 'sent',
			harness: 'antigravity',
			targetId: input.targetId,
			socketPath,
			response,
		};
	}

	throw new Error(`Unsupported harness: ${String((input as { harness?: unknown }).harness)}`);
}

function parseCliArgs(argv: string[]): SendMessageInput {
	const [harness, ...rest] = argv;
	if (harness !== 'claude' && harness !== 'antigravity') {
		throw new Error(
			'Usage:\n' +
				'  node src/send.ts claude --session <uuid> --from <label> --conversation <uuid> (--content <text> | --content-stdin)\n' +
				'  node src/send.ts antigravity --conversation <uuid> --from <label> [--socket <path>] [--timeout <ms>] (--content <text> | --content-stdin)',
		);
	}

	let sessionId = '';
	let conversationId =
		harness === 'claude'
			? (process.env['ANTIGRAVITY_CONVERSATION_ID'] ?? '')
			: '';
	let from = harness === 'claude' ? 'antigravity' : 'claude';
	let content = '';
	let readStdin = false;
	let relaySocketPath: string | undefined;
	let timeoutMs: number | undefined;

	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		const next = rest[i + 1];
		if (arg === '--session' && next !== undefined) {
			sessionId = next;
			i++;
		} else if (arg === '--from' && next !== undefined) {
			from = next;
			i++;
		} else if (arg === '--conversation' && next !== undefined) {
			conversationId = next;
			i++;
		} else if (arg === '--content' && next !== undefined) {
			content = next;
			i++;
		} else if (arg === '--socket' && next !== undefined) {
			relaySocketPath = next;
			i++;
		} else if (arg === '--timeout' && next !== undefined) {
			timeoutMs = Number(next);
			if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
				throw new Error(`Invalid --timeout value: ${next}`);
			}
			i++;
		} else if (arg === '--content-stdin') {
			readStdin = true;
		} else {
			throw new Error(`Unknown or incomplete flag: ${arg}`);
		}
	}

	if (readStdin) {
		content = readFileSync(0, 'utf8');
	}

	if (harness === 'claude') {
		if (!sessionId || !conversationId || !content.trim()) {
			throw new Error('Missing required --session, --conversation, or content');
		}
		return {
			harness: 'claude',
			targetId: sessionId,
			from,
			conversationId,
			content,
			...(relaySocketPath !== undefined ? { relaySocketPath } : {}),
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
		};
	}

	if (!conversationId || !content.trim()) {
		throw new Error('Missing required --conversation or content');
	}
	return {
		harness: 'antigravity',
		targetId: conversationId,
		from,
		content,
		...(relaySocketPath !== undefined ? { relaySocketPath } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	};
}

const isMain =
	process.argv[1] !== undefined &&
	pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
	try {
		const parsed = parseCliArgs(process.argv.slice(2));
		sendMessage(parsed)
			.then((res) => {
				process.stdout.write(JSON.stringify(res) + '\n');
			})
			.catch((err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				process.stderr.write(`send failed: ${msg}\n`);
				process.exit(1);
			});
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		process.stderr.write(`${msg}\n`);
		process.exit(1);
	}
}
