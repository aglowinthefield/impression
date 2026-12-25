import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { IDLE_MS, startSweeps } from "./sweep-timer.js";

const REST = 15_000;
type Sweep = () => Promise<number | null>;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test("sweeps at the start, then not until IDLE_MS when nothing waits", async () => {
  const sweep = vi.fn<Sweep>(async () => null);
  startSweeps("test", REST, sweep);
  await pass(IDLE_MS - 1);
  expect(sweep).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(sweep).toHaveBeenCalledTimes(2);
});

test("sweeps when work is due, but rests between sweeps when it is overdue", async () => {
  const sweep = vi.fn<Sweep>(async () => null);
  sweep.mockResolvedValueOnce(60_000).mockResolvedValueOnce(-5);
  startSweeps("test", REST, sweep);
  await pass(59_999);
  expect(sweep).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(sweep).toHaveBeenCalledTimes(2);
  await pass(REST - 1);
  expect(sweep).toHaveBeenCalledTimes(2);
  await pass(2);
  expect(sweep).toHaveBeenCalledTimes(3);
});

test("the rest is counted from a sweep's start, so a slow one doesn't delay the next", async () => {
  const slow = (ms: number) =>
    vi.fn<Sweep>(() => new Promise((r) => setTimeout(r, ms, 0)));
  const sweep = slow(10_000);
  startSweeps("test", REST, sweep);
  await pass(REST - 1);
  expect(sweep).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(sweep).toHaveBeenCalledTimes(2);

  // One that outlasts the rest is followed at once, never overlapped.
  const slower = slow(REST + 5000);
  startSweeps("test", REST, slower);
  await pass(REST + 4999);
  expect(slower).toHaveBeenCalledTimes(1);
  await pass(2);
  expect(slower).toHaveBeenCalledTimes(2);
});

test("waking sweeps at once when rested, and once after the rest otherwise", async () => {
  const sweep = vi.fn<Sweep>(async () => null);
  const timer = startSweeps("test", REST, sweep);
  await pass(60_000);
  timer.wake();
  expect(sweep).toHaveBeenCalledTimes(2);
  await pass(1);
  timer.wake();
  timer.wake();
  expect(sweep).toHaveBeenCalledTimes(2);
  await pass(REST);
  expect(sweep).toHaveBeenCalledTimes(3);
  await pass(IDLE_MS / 2);
  expect(sweep).toHaveBeenCalledTimes(3);
});

test("a wake while a sweep runs is not lost", async () => {
  let end = () => {};
  const sweep = vi.fn<Sweep>(
    () => new Promise<null>((resolve) => (end = () => resolve(null))),
  );
  const timer = startSweeps("test", REST, sweep);
  timer.wake();
  expect(sweep).toHaveBeenCalledTimes(1);
  end();
  await pass(REST);
  expect(sweep).toHaveBeenCalledTimes(2);
});

test("a sweep that keeps failing waits longer each time, and a wake still sweeps", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sweep = vi.fn<Sweep>(async () => {
    throw new Error("quota exceeded");
  });
  const timer = startSweeps("test", REST, sweep);
  await pass(2 * REST);
  expect(sweep).toHaveBeenCalledTimes(2);
  await pass(4 * REST);
  expect(sweep).toHaveBeenCalledTimes(3);
  await pass(24 * 3600_000);
  expect(sweep.mock.calls.length).toBeLessThan(20);
  const before = sweep.mock.calls.length;
  timer.wake();
  expect(sweep).toHaveBeenCalledTimes(before + 1);
});

test("stopping ends the sweeps, a running one's next included", async () => {
  const sweep = vi.fn<Sweep>(async () => null);
  const timer = startSweeps("test", REST, sweep);
  timer.stop();
  await pass(2 * IDLE_MS);
  timer.wake();
  expect(sweep).toHaveBeenCalledTimes(1);
});
