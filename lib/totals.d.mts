import type { Meter } from "./meter.mjs";
import type { OtlpSpan } from "./otlp.mjs";

export interface SessionTotals {
	add(span: OtlpSpan): void;
	setMeter(meter: Meter): void;
}

export function sessionTotals(options: { dir: string; id: string; traceId: string; base?: Meter }): SessionTotals;
export function runTotals(dir: string, traceId: string): Record<string, number>;
