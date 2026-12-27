import type { OtlpSpan } from "./otlp.mjs";

export interface Sink {
	add(span: OtlpSpan): void;
	flush(): Promise<void>;
}

export type SinkFetch = (url: string, init: RequestInit) => Promise<Response>;

export function createSink(options: {
	file: string;
	url?: string | null;
	headers?: Record<string, string>;
	resource?: Readonly<Record<string, unknown>>;
	fetch?: SinkFetch;
	timeoutMs?: number;
	maxBatch?: number;
	onError?: (message: string) => void;
}): Sink;
