// OpenTelemetry (OTLP, JSON encoding) helpers: pure functions, no I/O of its own.
//
// Node built-ins only. The span names and attributes the tracer writes follow the GenAI
// semantic conventions; the schema url below says which release.

// The GenAI semantic conventions are Development status; this pins release v0.1.0
// (2026-11-21) of open-telemetry/semantic-conventions-genai, whose names the spans follow.
export const SCHEMA_URL = "https://opentelemetry.io/schemas/semconv-genai-dev/0.1.0-dev";

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** A W3C traceparent value as `{ traceId, spanId }`, or null for anything invalid. Never throws. */
export function parseTraceparent(value) {
	if (typeof value !== "string") return null;
	const match = TRACEPARENT.exec(value);
	if (!match) return null;
	const [, version, traceId, spanId] = match;
	if (version === "ff" || /^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
	return { traceId, spanId };
}

export function formatTraceparent(traceId, spanId) {
	return `00-${traceId}-${spanId}-01`;
}

const anyValue = (value) => {
	if (typeof value === "string") return { stringValue: value };
	if (typeof value === "boolean") return { boolValue: value };
	if (typeof value === "number")
		return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
	if (Array.isArray(value)) return { arrayValue: { values: value.map((item) => ({ stringValue: String(item) })) } };
	return { stringValue: String(value) };
};

/** An object as an OTLP JSON KeyValue array; undefined and null values are skipped. */
export function attributes(obj) {
	return Object.entries(obj)
		.filter(([, value]) => value !== undefined && value !== null)
		.map(([key, value]) => ({ key, value: anyValue(value) }));
}

/** Epoch milliseconds as a nanosecond string. BigInt, because ms * 1e6 overflows 53 bits. */
export function nanos(ms) {
	return (BigInt(Math.round(ms)) * 1000000n).toString();
}

/** An ExportTraceServiceRequest carrying `spans`. */
export function exportRequest(spans, { serviceName }) {
	return {
		resourceSpans: [
			{
				resource: { attributes: attributes({ "service.name": serviceName }) },
				scopeSpans: [{ scope: { name: "pi-meter" }, schemaUrl: SCHEMA_URL, spans }],
			},
		],
	};
}

/** The traces endpoint from the standard OTEL variables, or null. */
export function tracesUrl(env) {
	if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
	const base = env.OTEL_EXPORTER_OTLP_ENDPOINT;
	return base ? `${base.replace(/\/$/, "")}/v1/traces` : null;
}

const decode = (value) => {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
};

/** Request headers from `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, else `OTEL_EXPORTER_OTLP_HEADERS`. */
export function headersFrom(env) {
	const raw = env.OTEL_EXPORTER_OTLP_TRACES_HEADERS || env.OTEL_EXPORTER_OTLP_HEADERS || "";
	const headers = {};
	for (const entry of raw.split(",")) {
		const at = entry.indexOf("=");
		if (at < 0) continue;
		const key = entry.slice(0, at).trim();
		if (key) headers[key] = decode(entry.slice(at + 1).trim());
	}
	return headers;
}

export function serviceName(env) {
	return env.OTEL_SERVICE_NAME || "pi-meter";
}
