/**
 * What the suites import from `bun:test`, given by vitest, so that the same files run under Node
 * (`bun run v3:runtime:node:suites`). The config aliases `bun:test` to this module; the suites
 * are not changed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

/** `bun:test`'s `spyOn`. */
export const spyOn = vi.spyOn;

/** The matchers of `bun:test` that vitest has not, written as Bun documents them. */
expect.extend({
    toBeTrue: (received: unknown) => ({
        pass: received === true,
        message: () => `expected ${String(received)} to be true`,
    }),
    toBeFalse: (received: unknown) => ({
        pass: received === false,
        message: () => `expected ${String(received)} to be false`,
    }),
    // Bun's bounds: the start is in the range and the end is not.
    toBeWithin: (received: unknown, start: number, end: number) => ({
        pass: typeof received === "number" && received >= start && received < end,
        message: () => `expected ${String(received)} to be within [${start}, ${end})`,
    }),
    toBeArrayOfSize: (received: unknown, size: number) => ({
        pass: Array.isArray(received) && received.length === size,
        message: () => `expected an array of ${size}`,
    }),
    toStartWith: (received: unknown, prefix: string) => ({
        pass: typeof received === "string" && received.startsWith(prefix),
        message: () => `expected ${String(received)} to start with ${prefix}`,
    }),
    toEndWith: (received: unknown, suffix: string) => ({
        pass: typeof received === "string" && received.endsWith(suffix),
        message: () => `expected ${String(received)} to end with ${suffix}`,
    }),
});

export { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test };
export const it = test;
