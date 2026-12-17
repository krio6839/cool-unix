import test from "node:test";
import assert from "node:assert/strict";
import { LatestRequestGate, isFresh } from "../.cool/utils/query.ts";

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
