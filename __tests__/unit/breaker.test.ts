import { describe, expect, it } from "vitest";
import {
	AUTH_DODGE_THRESHOLD,
	authLockSeconds,
} from "siyuan-kernel-primitives";
import { CircuitBreaker } from "../../breaker.js";

const NOW = 1_000_000;
const LOCK_FLOOR_MS = authLockSeconds(7) * 1000;

// Seam suite: the dodge schedule itself (trip threshold, 429-vs-count rules,
// cooldown floor and monotonic extension, reset-on-success) lives beside
// authLockSeconds in siyuan-kernel-primitives and is falsified there. These cases
// pin only the holder's wiring — auth-failure counting, rate-limit
// accounting, the wording state, and the /kb status recovery rule.

describe("CircuitBreaker — session holder over authLockDodge", () => {
	it("feeds auth failures to the reducer and trips on the barrel's threshold", () => {
		const breaker = new CircuitBreaker();
		for (let i = 0; i < AUTH_DODGE_THRESHOLD - 1; i++) {
			breaker.recordAuthFailure();
		}
		expect(breaker.tripped).toBe(false);
		breaker.recordAuthFailure();
		expect(breaker.tripped).toBe(true);
	});

	it("reset-on-success wiring: a successful call clears the count", () => {
		const breaker = new CircuitBreaker();
		breaker.recordAuthFailure();
		breaker.recordAuthFailure();
		breaker.recordSuccess();
		breaker.recordAuthFailure();
		breaker.recordAuthFailure();
		expect(breaker.tripped).toBe(false);
	});

	it("a rate-limit event arms the cooldown at the kernel's post-429 floor and captures the served Retry-After for wording", () => {
		const breaker = new CircuitBreaker();
		const servedBelowFloor = authLockSeconds(7) - 30;
		breaker.recordRateLimitFromVerdict(servedBelowFloor, NOW);
		expect(breaker.inCooldown(NOW)).toBe(true);
		// A served Retry-After below the floor does not shorten the cooldown:
		// the floor is the kernel's post-429 auth-lock generation.
		expect(breaker.inCooldown(NOW + LOCK_FLOOR_MS - 1)).toBe(true);
		expect(breaker.inCooldown(NOW + LOCK_FLOOR_MS)).toBe(false);
		expect(breaker.cooldownUntil).toBe(NOW + LOCK_FLOOR_MS);
		expect(breaker.lastRetryAfterSeconds).toBe(servedBelowFloor);
	});

	it("/kb status recovery resets the count but never an active 429 cooldown", () => {
		const breaker = new CircuitBreaker();
		breaker.recordAuthFailure();
		breaker.recordRateLimitFromVerdict(300, NOW);
		breaker.reset();
		expect(breaker.tripped).toBe(false);
		// reset() cleared the count — it takes a full threshold again to trip.
		for (let i = 0; i < AUTH_DODGE_THRESHOLD - 1; i++) {
			breaker.recordAuthFailure();
		}
		expect(breaker.tripped).toBe(false);
		breaker.recordAuthFailure();
		expect(breaker.tripped).toBe(true);
		// The cooldown self-heals on expiry alone — no /kb status recovery for it.
		expect(breaker.inCooldown(NOW)).toBe(true);
		expect(breaker.inCooldown(NOW + 300_000)).toBe(false);
	});
});
