import { execFile } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENSITIVE_ENV_KEY_RE = /(?:TOKEN|SECRET|KEY|AUTH|PASSWORD)/i;

export const DEFAULT_STATE_DIR = path.join(
	os.homedir(),
	'.local',
	'state',
	'agent-bridge',
);
export const DEFAULT_SOCKET_PATH = path.join(
	DEFAULT_STATE_DIR,
	'ag-relay.sock',
);
export const DEFAULT_ALLOWLIST_PATH = path.join(
	DEFAULT_STATE_DIR,
	'allowlist.json',
);

export interface SidecarOptions {
	socketPath?: string;
	allowlistPath?: string;
	agentapiPath?: string;
	maxPayloadBytes?: number;
	timeoutMs?: number;
	perConversationLimit?: number;
	globalLimit?: number;
	rateWindowMs?: number;
	env?: NodeJS.ProcessEnv;
}

export interface RelayRequest {
	conversation_id: string;
	content: string;
	from: string;
}

export interface RelayResponse {
	ok: boolean;
	code: number | null;
	stdout: string;
	stderr: string;
	error?: string;
}

export function sanitizeFrom(raw: string): string {
	let cleaned = '';
	for (const ch of raw) {
		const code = ch.charCodeAt(0);
		if (code >= 0x20 && code !== 0x7f) {
			cleaned += ch;
		}
	}
	return cleaned.trim().slice(0, 64);
}

export function collectSecrets(env: NodeJS.ProcessEnv): string[] {
	const secrets: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		if (value && value.length >= 6 && SENSITIVE_ENV_KEY_RE.test(key)) {
			secrets.push(value);
		}
	}
	secrets.sort((a, b) => b.length - a.length);
	return secrets;
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) {
		if (out.includes(secret)) {
			out = out.split(secret).join('[REDACTED]');
		}
	}
	return out;
}

export function loadAllowlist(allowlistPath: string): Set<string> | null {
	try {
		const raw = readFileSync(allowlistPath, 'utf8');
		const parsed: unknown = JSON.parse(raw);
		const list = Array.isArray(parsed)
			? parsed
			: parsed &&
				  typeof parsed === 'object' &&
				  'conversation_ids' in parsed &&
				  Array.isArray((parsed as { conversation_ids: unknown }).conversation_ids)
				? (parsed as { conversation_ids: unknown[] }).conversation_ids
				: null;
		if (!list) return null;
		const ids = new Set<string>();
		for (const item of list) {
			if (typeof item === 'string' && UUID_RE.test(item)) {
				ids.add(item.toLowerCase());
			}
		}
		return ids;
	} catch {
		return null;
	}
}

export function validateRequest(raw: unknown):
	| { ok: true; value: RelayRequest }
	| { ok: false; error: string } {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, error: 'Request must be a JSON object' };
	}
	const obj = raw as Record<string, unknown>;
	const conversationId = obj['conversation_id'];
	const rawFrom = obj['from'];
	const content = obj['content'];
	if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) {
		return { ok: false, error: 'conversation_id must be a valid UUID' };
	}
	if (typeof rawFrom !== 'string') {
		return { ok: false, error: 'from must be a string' };
	}
	const from = sanitizeFrom(rawFrom);
	if (!from) {
		return { ok: false, error: 'from must be non-empty after removing control characters' };
	}
	if (typeof content !== 'string' || content.trim().length === 0) {
		return { ok: false, error: 'content must be a non-empty string' };
	}
	if (content.includes('\0')) {
		return { ok: false, error: 'content must not contain NUL bytes' };
	}
	return {
		ok: true,
		value: {
			conversation_id: conversationId.toLowerCase(),
			content,
			from,
		},
	};
}

class SlidingWindowLimiter {
	private readonly windowMs: number;
	private readonly perConversationLimit: number;
	private readonly globalLimit: number;
	private readonly globalHits: number[] = [];
	private readonly convHits = new Map<string, number[]>();

	constructor(windowMs: number, perConversationLimit: number, globalLimit: number) {
		this.windowMs = windowMs;
		this.perConversationLimit = perConversationLimit;
		this.globalLimit = globalLimit;
	}

	private prune(list: number[], now: number): void {
		const cutoff = now - this.windowMs;
		while (list.length > 0 && list[0]! <= cutoff) {
			list.shift();
		}
	}

	checkAndRecord(conversationId: string, now = Date.now()): string | null {
		this.prune(this.globalHits, now);
		if (this.globalHits.length >= this.globalLimit) {
			return 'Global rate limit exceeded';
		}
		let hits = this.convHits.get(conversationId);
		if (!hits) {
			hits = [];
			this.convHits.set(conversationId, hits);
		}
		this.prune(hits, now);
		if (hits.length >= this.perConversationLimit) {
			return 'Per-conversation rate limit exceeded';
		}
		this.globalHits.push(now);
		hits.push(now);
		return null;
	}
}

type SocketProbeResult = 'alive' | 'stale' | 'missing' | 'unknown';

function probeExistingSocket(socketPath: string): Promise<SocketProbeResult> {
	return new Promise((resolve) => {
		const probe = net.createConnection({ path: socketPath });
		let settled = false;
		const finish = (result: SocketProbeResult) => {
			if (settled) return;
			settled = true;
			probe.destroy();
			resolve(result);
		};
		probe.setTimeout(500, () => finish('unknown'));
		probe.once('connect', () => finish('alive'));
		probe.once('error', (err: NodeJS.ErrnoException) => {
			if (err.code === 'ECONNREFUSED') {
				finish('stale');
			} else if (err.code === 'ENOENT') {
				finish('missing');
			} else {
				finish('unknown');
			}
		});
	});
}

export function resolveAgentApiCommand(
	optionsAgentapiPath: string | undefined,
	env: NodeJS.ProcessEnv,
): { executable: string; prefixArgs: string[] } {
	if (optionsAgentapiPath !== undefined) {
		// Explicit option points directly to an agentapi executable/wrapper (no subcommand prefix).
		return { executable: optionsAgentapiPath, prefixArgs: [] };
	}
	const exe = env['ANTIGRAVITY_AGENTAPI_EXE'];
	if (exe) {
		// ANTIGRAVITY_AGENTAPI_EXE points to language_server, which requires the `agentapi` subcommand.
		return { executable: exe, prefixArgs: ['agentapi'] };
	}
	return {
		executable: path.join(
			os.homedir(),
			'.gemini',
			'antigravity',
			'bin',
			'agentapi',
		),
		prefixArgs: [],
	};
}

function invokeAgentApi(
	command: { executable: string; prefixArgs: string[] },
	req: RelayRequest,
	timeoutMs: number,
	env: NodeJS.ProcessEnv,
	secrets: readonly string[],
): Promise<RelayResponse> {
	return new Promise((resolve) => {
		// Prefix content with a fixed non-flag header so positional content can never
		// be parsed as a flag (e.g. "--as-user"). Never pass --as-user.
		const title = `Message from ${req.from}`;
		const body = `From ${req.from}:\n${req.content}`;
		const args = [
			...command.prefixArgs,
			'send-message',
			`--title=${title}`,
			req.conversation_id,
			body,
		];

		try {
			execFile(
				command.executable,
				args,
				{ timeout: timeoutMs, env, maxBuffer: 64 * 1024 },
				(error, stdout, stderr) => {
					const safeOut = redactSecrets(String(stdout ?? ''), secrets);
					const safeErr = redactSecrets(String(stderr ?? ''), secrets);
					if (!error) {
						resolve({ ok: true, code: 0, stdout: safeOut, stderr: safeErr });
						return;
					}
					const errWithMeta = error as NodeJS.ErrnoException & {
						killed?: boolean;
						code?: number | string;
					};
					const numericCode =
						typeof errWithMeta.code === 'number' ? errWithMeta.code : null;
					const reason = errWithMeta.killed
						? `agentapi timed out after ${timeoutMs}ms (delivery unknown, do not automatically retry)`
						: redactSecrets(errWithMeta.message, secrets);
					resolve({
						ok: false,
						code: numericCode,
						stdout: safeOut,
						stderr: safeErr,
						error: reason,
					});
				},
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			resolve({
				ok: false,
				code: null,
				stdout: '',
				stderr: '',
				error: redactSecrets(msg, secrets),
			});
		}
	});
}

export async function startSidecar(options: SidecarOptions = {}): Promise<{
	server: net.Server;
	socketPath: string;
	close: () => Promise<void>;
}> {
	const env = options.env ?? process.env;
	const socketPath = options.socketPath ?? DEFAULT_SOCKET_PATH;
	const allowlistPath = options.allowlistPath ?? DEFAULT_ALLOWLIST_PATH;
	const agentapiCommand = resolveAgentApiCommand(options.agentapiPath, env);
	const maxPayloadBytes = options.maxPayloadBytes ?? 16 * 1024;
	const timeoutMs = options.timeoutMs ?? 15_000;
	const limiter = new SlidingWindowLimiter(
		options.rateWindowMs ?? 60_000,
		options.perConversationLimit ?? 5,
		options.globalLimit ?? 15,
	);
	const secrets = collectSecrets(env);

	const socketDir = path.dirname(socketPath);
	mkdirSync(socketDir, { recursive: true, mode: 0o700 });
	chmodSync(socketDir, 0o700);

	let existingStat: ReturnType<typeof lstatSync> | null = null;
	try {
		existingStat = lstatSync(socketPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw err;
		}
	}

	if (existingStat) {
		if (!existingStat.isSocket()) {
			throw new Error(`Refusing to remove non-socket path: ${socketPath}`);
		}
		const state = await probeExistingSocket(socketPath);
		if (state === 'alive') {
			throw new Error(`Socket already in use: ${socketPath}`);
		}
		if (state === 'unknown') {
			throw new Error(`Unable to confirm socket is stale: ${socketPath}`);
		}
		if (state === 'stale') {
			try {
				unlinkSync(socketPath);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
					throw err;
				}
			}
		}
	}

	const server = net.createServer({ allowHalfOpen: true }, (conn) => {
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let responded = false;
		let processing = false;

		const reply = (res: RelayResponse) => {
			if (responded) return;
			responded = true;
			conn.end(JSON.stringify(res) + '\n');
		};

		const processLine = async (line: string) => {
			if (processing) return;
			processing = true;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				reply({
					ok: false,
					code: null,
					stdout: '',
					stderr: '',
					error: 'Invalid JSON payload',
				});
				return;
			}

			const validated = validateRequest(parsed);
			if (!validated.ok) {
				reply({
					ok: false,
					code: null,
					stdout: '',
					stderr: '',
					error: validated.error,
				});
				return;
			}

			const allowlist = loadAllowlist(allowlistPath);
			if (!allowlist || !allowlist.has(validated.value.conversation_id)) {
				reply({
					ok: false,
					code: null,
					stdout: '',
					stderr: '',
					error: 'Conversation ID is not allowlisted',
				});
				return;
			}

			const rateError = limiter.checkAndRecord(validated.value.conversation_id);
			if (rateError) {
				reply({
					ok: false,
					code: null,
					stdout: '',
					stderr: '',
					error: rateError,
				});
				return;
			}

			const result = await invokeAgentApi(
				agentapiCommand,
				validated.value,
				timeoutMs,
				env,
				secrets,
			);
			reply(result);
		};

		conn.on('data', (chunk: Buffer) => {
			if (responded) return;
			totalBytes += chunk.length;
			if (totalBytes > maxPayloadBytes) {
				reply({
					ok: false,
					code: null,
					stdout: '',
					stderr: '',
					error: `Payload exceeds ${maxPayloadBytes} byte limit`,
				});
				conn.destroy();
				return;
			}
			chunks.push(chunk);
			const nlIndex = chunk.indexOf(0x0a);
			if (nlIndex !== -1) {
				const combined = Buffer.concat(chunks).toString('utf8');
				const firstLine = combined.split('\n', 1)[0] ?? '';
				void processLine(firstLine).catch((err: unknown) => {
					const msg = err instanceof Error ? err.message : String(err);
					reply({
						ok: false,
						code: null,
						stdout: '',
						stderr: '',
						error: redactSecrets(msg, secrets),
					});
				});
			}
		});

		conn.on('end', () => {
			if (responded) return;
			const combined = Buffer.concat(chunks).toString('utf8').trim();
			if (!combined) {
				reply({
					ok: false,
					code: null,
					stdout: '',
					stderr: '',
					error: 'Empty request',
				});
				return;
			}
			void processLine(combined.split('\n', 1)[0] ?? '').catch(
				(err: unknown) => {
					const msg = err instanceof Error ? err.message : String(err);
					reply({
						ok: false,
						code: null,
						stdout: '',
						stderr: '',
						error: redactSecrets(msg, secrets),
					});
				},
			);
		});

		conn.on('error', () => {
			conn.destroy();
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(socketPath, () => {
			server.off('error', reject);
			try {
				chmodSync(socketPath, 0o600);
				resolve();
			} catch (err) {
				reject(err);
			}
		});
	});

	const close = async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		try {
			if (existsSync(socketPath)) unlinkSync(socketPath);
		} catch {
			// Best-effort cleanup on shutdown.
		}
	};

	return { server, socketPath, close };
}

const isMain =
	process.argv[1] !== undefined &&
	pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
	startSidecar()
		.then(({ socketPath, close }) => {
			process.stderr.write(`agent-bridge sidecar listening on ${socketPath}\n`);
			const shutdown = () => {
				void close().finally(() => process.exit(0));
			};
			process.once('SIGINT', shutdown);
			process.once('SIGTERM', shutdown);
		})
		.catch((err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			process.stderr.write(`agent-bridge sidecar failed: ${msg}\n`);
			process.exit(1);
		});
}
