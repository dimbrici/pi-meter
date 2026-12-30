import type { Usage } from "@earendil-works/pi-ai";

import type { ProxyCall } from "./proxy.mjs";

export interface MeterMessage {
	role: string;
	usage?: Usage;
	provider?: string;
	model?: string;
	timestamp?: number;
}

export interface MeterEntry {
	type?: string;
	message?: MeterMessage;
	usage?: Usage;
	provider?: string;
	model?: string;
	timestamp?: string;
}

export interface MeterFigures {
	calls: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
}

export interface Meter extends MeterFigures {
	context: number;
	models: string[];
	firstAt: number | null;
	lastAt: number | null;
}

export interface ProxyFigures {
	calls: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
	unknownCost: number;
}

export interface ProxyReport extends ProxyFigures {
	notRecordedByPi: ProxyFigures;
}

export interface MeterRecord extends MeterFigures {
	at: string;
	agent: string;
	session: string;
	cwd: string;
	context: number;
	models: string[];
	firstAt: string | null;
	lastAt: string | null;
	proxy?: ProxyReport;
}

export function meterOf(entries: readonly MeterEntry[]): Meter;
export function meterFile(cwd: string, name: string, options?: { env?: NodeJS.ProcessEnv; home?: string }): string;
export function notRecordedByPi(
	entries: readonly MeterEntry[],
	proxyCalls: readonly ProxyCall[] | null | undefined,
): ProxyCall[];
export function recordMeter(options: {
	file: string;
	entries: readonly MeterEntry[];
	session: string;
	agent: string;
	cwd: string;
	now?: Date;
	last?: MeterFigures & { proxy?: ProxyReport };
	proxyCalls?: readonly ProxyCall[] | null;
}): MeterRecord | null;
