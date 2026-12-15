import { describe, expect, it } from "vitest";
import { rateLimitWaitMs } from "../src/http";

describe("rate-limit waits", () => {
  const now = 1_797_326_900_000;
  it("reads Jupiter's reset, a Unix time, as the time left in the window", () => {
    expect(rateLimitWaitMs(new Headers({ "x-ratelimit-reset": "1797326906" }), now)).toBe(6_000);
  });
  it("reads Retry-After as seconds", () => {
    expect(rateLimitWaitMs(new Headers({ "retry-after": "3" }), now)).toBe(3_000);
  });
  it("never waits longer than the cap, or less than nothing", () => {
    expect(rateLimitWaitMs(new Headers({ "x-ratelimit-reset": "1797327900" }), now)).toBe(12_000);
    expect(rateLimitWaitMs(new Headers({ "x-ratelimit-reset": "1797326800" }), now)).toBe(0);
  });
  it("says nothing when the response says nothing", () => {
    expect(rateLimitWaitMs(new Headers(), now)).toBeNull();
  });
});
