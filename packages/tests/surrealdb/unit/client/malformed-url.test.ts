/**
 * An address of the right scheme that cannot be read as a URL fails the layer as it is built,
 * with a typed error, and never throws where the layer is made. The type admits such a string
 * (`ws://${string}`), so a run-time test.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Surreal } from "../../../../sdk/src/Surreal.ts";

describe("a malformed address", () => {
    test("layerWebSocket and layerHttp do not throw, and their layers fail", async () => {
        const made = [
            () => Surreal.layerWebSocket("ws://not a host", { transport: { checkVersion: false } }),
            () => Surreal.layerHttp("http://not a host", { transport: { checkVersion: false } }),
        ];
        for (const make of made) {
            expect(make).not.toThrow();
            const exit = await Effect.runPromiseExit(Effect.provide(Effect.void, make()));
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) expect(Exit.findErrorOption(exit)._tag).toBe("Some");
        }
    });
});
