import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export const COMMANDCODE_PROVIDER: "commandcode";
export const DEFAULT_COMMANDCODE_API_BASE: string;

export interface ProxyCall {
	time?: number;
	sessionId?: string | null;
	provider?: string;
	model?: string | null;
	input?: number | null;
	output?: number | null;
	cacheRead?: number | null;
	cacheWrite?: number | null;
	totalTokens?: number | null;
	cost?: number | null;
	usageKnown?: boolean;
}

export interface StartProxyOptions {
	env?: NodeJS.ProcessEnv;
	host?: string;
	port?: number;
	logFile?: string | null;
	sessionId?: string | number | null;
	modelRegistry?: ModelRegistry | null;
	now?: () => number;
}

export interface ProxyHandle {
	proxyBase: string;
	origin: string;
	upstream: string;
	port: number;
	setSessionId(id: unknown): void;
	setLogFile(file: string | null): void;
	setModelRegistry(registry: ModelRegistry | null): void;
	close(): Promise<void>;
}

export function proxyEnabled(env?: NodeJS.ProcessEnv): boolean;
export function restoreParentProxyBase(env?: NodeJS.ProcessEnv): boolean;
export function readProxyLog(file?: string | null): ProxyCall[];
export function startProxy(options?: StartProxyOptions): Promise<ProxyHandle>;
