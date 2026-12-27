// A minimal, dependency-free property-based testing helper.
//
// The package has no dependencies, so a library such as fast-check is not used. This
// covers what the suite needs: seeded generators,
// many runs per property, and a failure message that names the seed and the
// counterexample so the failing case can be replayed exactly.
//
// Replay a failure with PROPERTY_SEED=<seed> (and PROPERTY_RUNS=1 to stop at it).

import assert from "node:assert/strict";

/** mulberry32: small, fast, good enough for test-case generation. */
function prng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A generator is `(rand) => value`. These build the common ones. */
export const gen = {
	int: (min, max) => (rand) => min + Math.floor(rand() * (max - min + 1)),
	bool: () => (rand) => rand() < 0.5,
	pick: (values) => (rand) => values[Math.floor(rand() * values.length)],
	oneOf:
		(...gens) =>
		(rand) =>
			gens[Math.floor(rand() * gens.length)](rand),
	array:
		(item, maxLength = 10) =>
		(rand) => {
			const length = Math.floor(rand() * (maxLength + 1));
			return Array.from({ length }, () => item(rand));
		},
	record: (shape) => (rand) => Object.fromEntries(Object.entries(shape).map(([key, g]) => [key, g(rand)])),
};

/**
 * Run `property(value)` against `runs` generated values. The property either returns
 * normally (pass) or throws (fail). On failure the error names the seed of the failing
 * case, the run index and the generated value.
 */
export function forAll(generator, property, { runs, seed } = {}) {
	const { total, base } = plan({ runs, seed });
	for (let run = 0; run < total; run += 1) {
		const caseSeed = base + run;
		const value = generator(prng(caseSeed));
		try {
			property(value);
		} catch (error) {
			failure(run, caseSeed, value, error);
		}
	}
}

/** The same, for a property that awaits handlers or timers. */
export async function forAllAsync(generator, property, { runs, seed } = {}) {
	const { total, base } = plan({ runs, seed });
	for (let run = 0; run < total; run += 1) {
		const caseSeed = base + run;
		const value = generator(prng(caseSeed));
		try {
			await property(value);
		} catch (error) {
			failure(run, caseSeed, value, error);
		}
	}
}

function plan({ runs, seed }) {
	const total = Number(process.env.PROPERTY_RUNS) || runs || 200;
	const base = Number(process.env.PROPERTY_SEED) || seed || Math.floor(Math.random() * 2 ** 31);
	return { total, base };
}

function failure(run, caseSeed, value, error) {
	assert.fail(
		`property failed at run ${run} (replay: PROPERTY_SEED=${caseSeed} PROPERTY_RUNS=1)\n` +
			`value: ${JSON.stringify(value, null, 2)}\n` +
			`cause: ${error?.message ?? error}`,
	);
}
