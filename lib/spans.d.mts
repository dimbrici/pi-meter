import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";

import type { OtlpSpan } from "./otlp.mjs";

export const TRIAL_CONTEXT: string;

export function agentDir(env?: NodeJS.ProcessEnv, home?: string): string;
export function spansDir(env: NodeJS.ProcessEnv, agentDir: string, exists: (path: string) => boolean): string | null;
export function readTrialContext(dir: string, readFile: (path: string) => string): string | null;
export function claimTrialContext(
	dir: string,
	value: string,
	createExclusive: (path: string, text: string) => void,
): boolean;

export interface Trial {
	traceparent?: string;
	traceId: string;
	sessionSpanId: string;
}

export function joinTrial(options: {
	dir: string;
	given?: string;
	inherited?: string;
	newId: (bytes: number) => string;
	createExclusive: (path: string, text: string) => void;
	readFile: (path: string) => string;
}): Trial;

export interface Tracer {
	sessionStart(info?: { sessionId?: string; name?: string; cwd?: string }): void;
	agentStart(): void;
	agentEnd(): void;
	turnStart(info?: { turnIndex?: number }): void;
	turnEnd(): void;
	providerRequest(): void;
	assistantEnd(message?: AssistantMessage): void;
	compactionStart(): void;
	compaction(info?: { provider?: string; model?: string; usage?: Usage }): void;
	toolStart(info?: { toolCallId?: string; toolName?: string; parentToolCallId?: string }): void;
	toolEnd(info?: { toolCallId?: string; isError?: boolean }): void;
	shutdown(): void;
}

export function createTracer(options: {
	write: (span: OtlpSpan) => void;
	now: () => number;
	newId: (bytes: number) => string;
	traceparent?: string;
	traceId?: string;
	sessionSpanId?: string;
}): Tracer;
