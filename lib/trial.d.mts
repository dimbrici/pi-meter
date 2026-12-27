export function createComplete(path: string, text: string): void;
export function openTrial(dir: string, traceparent: string): boolean;
export { formatTraceparent, parseTraceparent } from "./otlp.mjs";
export { TRIAL_CONTEXT } from "./spans.mjs";
