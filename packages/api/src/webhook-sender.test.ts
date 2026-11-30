import { Webhook } from "standardwebhooks";
import { describe, expect, test } from "vitest";
import {
  type Delivery,
  type DeliveryEvent,
  type DeliveryState,
  MAX_ATTEMPTS,
  newSecret,
  nextDelivery,
  RETRY_AFTER_S,
  retryDelayMs,
  sign,
} from "./webhook-sender.js";

const EVENTS: DeliveryEvent[] = [
  { type: "claim" },
  { type: "answered", ok: true, webhookActive: true },
  { type: "answered", ok: true, webhookActive: false },
  { type: "answered", ok: false, webhookActive: true },
  { type: "answered", ok: false, webhookActive: false },
  { type: "leaseExpired" },
  { type: "webhookStopped" },
  { type: "prune" },
];

/** Every delivery reachable from a new one, with each transition taken. */
function explore() {
  const seen = new Map<string, Delivery>();
  const edges: [Delivery, DeliveryEvent, Delivery | "pruned"][] = [];
  const queue: Delivery[] = [{ state: "pending", attempts: 0 }];
  while (queue.length) {
    const d = queue.shift() as Delivery;
    const key = `${d.state}/${d.attempts}/${d.stopped ? "stopped" : ""}`;
    if (seen.has(key)) continue;
    seen.set(key, d);
    for (const e of EVENTS) {
      const n = nextDelivery(d, e);
      if (n === null) continue;
      edges.push([d, e, n]);
      if (n !== "pruned") queue.push(n);
    }
  }
  return { states: [...seen.values()], edges };
}

describe("delivery state machine", () => {
  const { states, edges } = explore();

  test("every state is reachable", () => {
    const reached = new Set(states.map((s) => s.state));
    expect([...reached].sort()).toEqual(
      (
        ["cancelled", "delivered", "failed", "pending", "sending"] as const
      ).toSorted(),
    );
    expect(edges.some(([, , n]) => n === "pruned")).toBe(true);
  });

  test("attempts never go above 8, and only a claim counts one", () => {
    for (const s of states) expect(s.attempts).toBeLessThanOrEqual(8);
    const counted = edges.flatMap(([from, e, to]) =>
      to === "pruned" ? [] : [[e.type, to.attempts - from.attempts]],
    );
    expect(counted.length).toBeGreaterThan(0);
    expect(
      counted.filter(([type, n]) => n !== (type === "claim" ? 1 : 0)),
    ).toEqual([]);
  });

  test("a failure retries until the 8th attempt, then fails for good", () => {
    const fail = { type: "answered", ok: false, webhookActive: true } as const;
    expect(nextDelivery({ state: "sending", attempts: 7 }, fail)).toEqual({
      state: "pending",
      attempts: 7,
    });
    expect(nextDelivery({ state: "sending", attempts: 8 }, fail)).toEqual({
      state: "failed",
      attempts: 8,
    });
    expect(
      nextDelivery({ state: "pending", attempts: 8 }, { type: "claim" }),
    ).toBeNull();
  });

  test("a lease that runs out leaves the row to be claimed again, its attempt counted", () => {
    expect(
      nextDelivery({ state: "sending", attempts: 3 }, { type: "leaseExpired" }),
    ).toEqual({ state: "pending", attempts: 3 });
    expect(
      nextDelivery({ state: "sending", attempts: 8 }, { type: "leaseExpired" }),
    ).toEqual({ state: "failed", attempts: 8 });
  });

  test("a stopped webhook cancels what waits; an attempt under way finishes and isn't retried", () => {
    expect(
      nextDelivery(
        { state: "pending", attempts: 2 },
        { type: "webhookStopped" },
      ),
    ).toEqual({ state: "cancelled", attempts: 2 });
    expect(
      nextDelivery(
        { state: "sending", attempts: 2 },
        { type: "webhookStopped" },
      ),
    ).toEqual({ state: "sending", attempts: 2, stopped: true });
    expect(
      nextDelivery(
        { state: "sending", attempts: 2 },
        { type: "answered", ok: false, webhookActive: false },
      ),
    ).toEqual({ state: "cancelled", attempts: 2 });
  });

  test("an attempt stopped under way never goes back to pending, even with its webhook active again", () => {
    const stopped = { state: "sending", attempts: 2, stopped: true } as const;
    expect(
      nextDelivery(stopped, {
        type: "answered",
        ok: false,
        webhookActive: true,
      }),
    ).toEqual({ state: "cancelled", attempts: 2 });
    expect(nextDelivery(stopped, { type: "leaseExpired" })).toEqual({
      state: "cancelled",
      attempts: 2,
    });
    // A 2xx is delivered: the receiver got it, whatever happened meanwhile.
    for (const webhookActive of [true, false])
      expect(
        nextDelivery(stopped, { type: "answered", ok: true, webhookActive }),
      ).toEqual({ state: "delivered", attempts: 2 });
    // No path from a stopped attempt reaches pending.
    const back = edges.filter(
      ([from, , to]) =>
        from.stopped && to !== "pruned" && to.state === "pending",
    );
    expect(edges.some(([from]) => from.stopped)).toBe(true);
    expect(back).toEqual([]);
  });

  test("finished rows go nowhere but away", () => {
    for (const state of ["delivered", "failed", "cancelled"] as DeliveryState[])
      for (const e of EVENTS)
        expect(nextDelivery({ state, attempts: 1 }, e)).toBe(
          e.type === "prune" ? "pruned" : null,
        );
  });
});

describe("retry schedule", () => {
  test("is 30 s, 2 min, 10 min, 30 min, 2 h, 8 h and 24 h after the first attempt", () => {
    expect(RETRY_AFTER_S).toEqual([
      30,
      120,
      600,
      1800,
      7200,
      8 * 3600,
      24 * 3600,
    ]);
    expect(RETRY_AFTER_S).toHaveLength(MAX_ATTEMPTS - 1);
    let at = 0;
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      at += retryDelayMs(n, () => 0.5);
      expect(at).toBe((RETRY_AFTER_S[n - 1] as number) * 1000);
    }
  });

  test("jitter stays within 20 %", () => {
    expect(retryDelayMs(1, () => 0)).toBe(24_000);
    expect(retryDelayMs(1, () => 1)).toBe(36_000);
    expect(retryDelayMs(2, () => 0)).toBe(72_000);
  });
});

describe("signing", () => {
  test("verifies with a Standard Webhooks library", () => {
    const secret = newSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ type: "webhook.test" });
    const headers = {
      "webhook-id": "msg_1",
      "webhook-timestamp": String(ts),
      "webhook-signature": sign(secret, "msg_1", ts, body),
    };
    expect(new Webhook(secret).verify(body, headers)).toEqual({
      type: "webhook.test",
    });
    expect(() => new Webhook(newSecret()).verify(body, headers)).toThrow();
  });
});
