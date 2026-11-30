/**
 * `DriverOptions.websocketImpl`, as `dial`: with no `dial` given, the WebSocket transport makes
 * its socket with the global `WebSocket`, for the address and the subprotocols it offers, as
 * 2.2.2 did. The global is replaced for the one case by a class that records what it is given,
 * and put back after.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";

const url = "ws://127.0.0.1:8000/rpc";
const original: unknown = Reflect.get(globalThis, "WebSocket");

afterEach(() => {
    Reflect.set(globalThis, "WebSocket", original);
});

describe("the default dial", () => {
    test("is the global WebSocket, given the address and the subprotocols offered", async () => {
        const made: Array<readonly [string, ReadonlyArray<string>]> = [];
        class Recording {
            readonly readyState = 0;
            binaryType = "blob";
            constructor(address: string, protocols: ReadonlyArray<string>) {
                made.push([address, [...protocols]]);
            }
            send(): void {}
            close(): void {}
            addEventListener(): void {}
            removeEventListener(): void {}
        }
        Reflect.set(globalThis, "WebSocket", Recording);
        await run(
            Effect.gen(function* () {
                yield* Effect.forkScoped(
                    Effect.exit(connect(url, { reconnect: Schedule.recurs(0) })),
                );
                yield* settle;
            }),
        );
        expect(made[0]).toEqual([url, ["cbor.2", "cbor"]]);
    });
});
