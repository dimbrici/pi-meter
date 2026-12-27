export const SPAN_FILE_SUFFIX: string;
export const MAX_BATCH: number;

export interface BatchOutcome {
	sent: number;
	skipped: number;
	failure: string | null;
}

export interface FlushOutcome {
	files: number;
	sent: number;
	kept: number;
	skipped: number;
	errors: string[];
}

export function sendBatch(
	path: string,
	to: {
		url: string;
		headers?: Record<string, string>;
		fetch: (url: string, init: RequestInit) => Promise<Response>;
		timeoutMs: number;
	},
	max?: number,
): Promise<BatchOutcome>;

export function flushDir(options: {
	dir: string;
	url: string;
	headers?: Record<string, string>;
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	timeoutMs?: number;
}): Promise<FlushOutcome>;
