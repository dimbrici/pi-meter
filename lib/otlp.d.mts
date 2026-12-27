export interface TracedParent {
	traceId: string;
	spanId: string;
}

export type OtlpAttributeValue =
	| { stringValue: string }
	| { boolValue: boolean }
	| { intValue: string }
	| { doubleValue: number }
	| { arrayValue: { values: Array<{ stringValue: string }> } };

export interface OtlpAttribute {
	key: string;
	value: OtlpAttributeValue;
}

export interface OtlpSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	startTimeUnixNano: string;
	endTimeUnixNano: string;
	attributes: OtlpAttribute[];
	status?: { code: number };
}

export const SCHEMA_URL: string;

export function parseTraceparent(value: unknown): TracedParent | null;
export function formatTraceparent(traceId: string, spanId: string): string;
export function attributes(obj: Readonly<Record<string, unknown>>): OtlpAttribute[];
export function nanos(ms: number): string;
export function exportRequest(spans: readonly OtlpSpan[], resource: Readonly<Record<string, unknown>>): unknown;
export function tracesUrl(env: NodeJS.ProcessEnv): string | null;
export function headersFrom(env: NodeJS.ProcessEnv): Record<string, string>;
export function resourceFrom(env: NodeJS.ProcessEnv): Record<string, string>;
