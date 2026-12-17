import test from "node:test";
import assert from "node:assert/strict";
import { LatestRequestGate, isFresh, CachedQuery, QueryBox } from "../.cool/utils/query.ts";

test("gate invalidates earlier responses when switching keys", () => {
	const gate = new LatestRequestGate();
	const a = gate.begin("heartRate|7d");
	assert.equal(gate.isLatest("heartRate|7d", a), true);
	const b = gate.begin("oxygen|7d");
	assert.equal(gate.isLatest("heartRate|7d", a), false);
	assert.equal(gate.isLatest("oxygen|7d", b), true);
	assert.equal(gate.isLatest("oxygen|7d", a), false);
});

test("gate invalidates earlier request for the same key", () => {
	const gate = new LatestRequestGate();
	const first = gate.begin("hrv|today");
	const second = gate.begin("hrv|today");
	assert.equal(gate.isLatest("hrv|today", first), false);
	assert.equal(gate.isLatest("hrv|today", second), true);
});

test("isFresh respects ttl boundary", () => {
	assert.equal(isFresh(1000, 60000, 1000), true);
	assert.equal(isFresh(1000, 60000, 60999), true);
	assert.equal(isFresh(1000, 60000, 61000), false);
});

test("cached query resets on miss, caches hit, and drops stale responses", async () => {
	const query = new CachedQuery(60000);
	let fetches = 0;
	let data = null;
	let resets = 0;
	const states = [];
	const load = async () => {
		fetches += 1;
		return fetches;
	};
	await query.run(
		"a",
		load,
		(value) => {
			data = value;
		},
		() => {
			resets += 1;
			data = null;
		},
		(loading) => states.push(loading)
	);
	assert.equal(fetches, 1);
	assert.equal(resets, 1);
	assert.equal(data, 1);
	assert.deepEqual(states, [true, false]);

	await query.run(
		"a",
		load,
		(value) => {
			data = value;
		},
		() => {
			resets += 1;
		},
		() => {}
	);
	assert.equal(fetches, 1);
	assert.equal(resets, 1);
	assert.equal(data, 1);
});

test("cached query ignores response after switching key", async () => {
	const query = new CachedQuery(60000);
	let applied = [];
	const slow = () =>
		new Promise((resolve) => {
			setTimeout(() => resolve("slow"), 30);
		});
	const fast = () => Promise.resolve("fast");
	const first = query.run(
		"a",
		slow,
		(value) => applied.push(value),
		() => {},
		() => {}
	);
	await query.run(
		"b",
		fast,
		(value) => applied.push(value),
		() => {},
		() => {}
	);
	await first;
	assert.deepEqual(applied, ["fast"]);
});

test("query box exposes data and loading refs", async () => {
	const box = new QueryBox(60000);
	let fetches = 0;
	const load = async () => {
		fetches += 1;
		return [1, 2, 3];
	};
	await box.fetch("k", load);
	assert.deepEqual(box.data.value, [1, 2, 3]);
	assert.equal(box.loading.value, false);
	await box.fetch("k", load);
	assert.equal(fetches, 1);
	await box.fetch("missing", async () => {
		throw new Error("boom");
	}).catch(() => {});
	assert.equal(box.loading.value, false);
});
