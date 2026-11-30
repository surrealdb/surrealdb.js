/**
 * The WebSocket adapter and the subprotocol ladder, with no network.
 *
 * The types say that a listener's handler does its work in its own turn and that opening a socket
 * needs a scope (`typecheck/transport/socket.ts`). These tests cover what a type cannot: that a
 * listener never outlives its socket, that closing the scope does not wait for the peer, and the
 * order in which 2.2.2 offers its subprotocols.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import fc from "fast-check";
import {
    type Formats,
    initialLadder,
    type Ladder,
    learn,
    offers,
    settled,
} from "../../../../sdk/src/internal/protocols.ts";
import { dial, type LadderState, open } from "../../../../sdk/src/internal/socket.ts";
import { recorder } from "./fake-socket.ts";

const url = "ws://127.0.0.1:8000/rpc";

/** Lets forked fibers run up to their next wait. */
const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 8; turn++) yield* Effect.yieldNow;
});

const all: Formats = { cbor2: true, shaped: true };

describe("the subprotocol ladder, in the order of 2.2.2 (websocket.ts:168-198)", () => {
    test("shaped alone, then cbor.2 and cbor, then cbor", () => {
        expect(offers(all, initialLadder)).toEqual([["shaped"], ["cbor.2", "cbor"], ["cbor"]]);
        expect(offers({ cbor2: true, shaped: false }, initialLadder)).toEqual([
            ["cbor.2", "cbor"],
            ["cbor"],
        ]);
        expect(offers({ cbor2: false, shaped: false }, initialLadder)).toEqual([["cbor"]]);
    });

    test("a failed shaped handshake is not tried again, and cbor alone is kept once it opened", () => {
        const afterFallback = learn(all, initialLadder, ["cbor"]);
        expect(afterFallback).toEqual({ shapedUnavailable: true, cborOnly: true });
        expect(offers(all, afterFallback)).toEqual([["cbor"]]);
        const afterLadder = learn(all, initialLadder, ["cbor.2", "cbor"]);
        expect(afterLadder).toEqual({ shapedUnavailable: true, cborOnly: false });
        expect(offers(all, afterLadder)).toEqual([["cbor.2", "cbor"], ["cbor"]]);
        expect(learn(all, initialLadder, ["shaped"])).toBe(initialLadder);
    });

    test("as in 2.2.2, an attempt where nothing opened marks shaped unavailable", () => {
        expect(learn(all, initialLadder, undefined)).toEqual({
            shapedUnavailable: true,
            cborOnly: false,
        });
    });

    test("a subprotocol the socket reports that was not offered reads as cbor (cbor-format.ts:88-93)", () => {
        expect(settled(["cbor.2", "cbor"], "cbor.2")).toBe("cbor.2");
        expect(settled(["cbor.2", "cbor"], "")).toBe("cbor");
        expect(settled(["cbor"], "shaped")).toBe("cbor");
    });

    test("property: every offer is non-empty, shaped is only ever alone, and what is learned stays learned", () => {
        const formats = fc.record({ cbor2: fc.boolean(), shaped: fc.boolean() });
        const ladder = fc.record({ shapedUnavailable: fc.boolean(), cborOnly: fc.boolean() });
        fc.assert(
            fc.property(formats, ladder, fc.nat(4), (f: Formats, l: Ladder, pick) => {
                const tried = offers(f, l);
                expect(tried.length).toBeGreaterThan(0);
                for (const offer of tried) {
                    expect(offer.length).toBeGreaterThan(0);
                    if (offer.includes("shaped")) expect(offer).toEqual(["shaped"]);
                    if (!f.cbor2) expect(offer).not.toContain("cbor.2");
                    if (!f.shaped) expect(offer).not.toContain("shaped");
                }
                expect(tried.at(-1)).toEqual(["cbor"]);
                const next = learn(f, l, tried[pick]);
                if (l.shapedUnavailable) expect(next.shapedUnavailable).toBe(true);
                if (l.cborOnly) expect(next.cborOnly).toBe(true);
            }),
        );
    });
});

describe("the adapter: one scope per socket", () => {
    test("a socket opens on the subprotocol the server picked, as an arraybuffer socket", async () => {
        const { dial: make, sockets } = recorder();
        const protocol = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkScoped(open(make, url, ["cbor.2", "cbor"]));
                    yield* settle;
                    sockets[0]?.accept("cbor.2");
                    return (yield* Fiber.join(fiber)).protocol;
                }),
            ),
        );
        expect(protocol).toBe("cbor.2");
        expect(sockets[0]?.binaryType).toBe("arraybuffer");
        expect(sockets[0]?.offer).toEqual(["cbor.2", "cbor"]);
    });

    test("#751: closing the scope removes every listener and closes the socket", async () => {
        const { dial: make, sockets } = recorder();
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkScoped(open(make, url, ["cbor"]));
                    yield* settle;
                    sockets[0]?.accept();
                    yield* Fiber.join(fiber);
                    expect(sockets[0]?.listening).toBe(5);
                }),
            ),
        );
        expect(sockets[0]?.listening).toBe(0);
        expect(sockets[0]?.closes).toBe(1);
    });

    test("#750: closing the scope ends the socket at once, without waiting for the peer's close", async () => {
        const { dial: make, sockets } = recorder();
        const reason = await Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const fiber = yield* Effect.forkIn(
                    Scope.provide(open(make, url, ["cbor"]), scope),
                    scope,
                );
                yield* settle;
                sockets[0]?.accept();
                const socket = yield* Fiber.join(fiber);
                // The fake never reports `close`. Closing the scope must not wait for it.
                yield* Scope.close(scope, Exit.void);
                return yield* socket.ended;
            }),
        );
        expect(reason).toEqual({ kind: "released" });
        expect(sockets[0]?.readyState).toBe(2);
    });

    test("closing the scope while the socket is still opening lets go of it", async () => {
        const { dial: make, sockets } = recorder();
        await Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                yield* Effect.forkIn(Scope.provide(open(make, url, ["cbor"]), scope), scope);
                yield* settle;
                yield* Scope.close(scope, Exit.void);
            }),
        );
        expect(sockets[0]?.listening).toBe(0);
        expect(sockets[0]?.closes).toBe(1);
    });

    test("an ended socket delivers nothing more, even before its scope closes", async () => {
        const { dial: make, sockets } = recorder();
        const frames: Array<unknown> = [];
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkScoped(open(make, url, ["cbor"]));
                    yield* settle;
                    const fake = sockets[0];
                    fake?.accept();
                    const socket = yield* Fiber.join(fiber);
                    // A frame that came before the receiver was set is handed over first.
                    fake?.emit("message", { data: new Uint8Array([1]).buffer });
                    socket.receive((frame) => {
                        frames.push(frame.kind === "bytes" ? [...frame.bytes] : frame.data);
                        return undefined;
                    });
                    fake?.emit("message", { data: new Uint8Array([2]) });
                    fake?.emit("message", { data: "text" });
                    socket.end({ kind: "pong-missing" });
                    fake?.emit("message", { data: new Uint8Array([3]) });
                    fake?.emit("close", { code: 1000 });
                    expect(yield* socket.ended).toEqual({ kind: "pong-missing" });
                }),
            ),
        );
        expect(frames).toEqual([[1], [2], "text"]);
    });

    test("a socket that errors or closes before it opens fails the dial with SurrealConnectError", async () => {
        const { dial: make, sockets } = recorder();
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkScoped(open(make, url, ["cbor"]));
                    yield* settle;
                    sockets[0]?.refuse();
                    return yield* Effect.exit(Fiber.join(fiber));
                }),
            ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Exit.findErrorOption(exit);
        expect(error._tag === "Some" && error.value._tag).toBe("SurrealConnectError");
        expect(sockets[0]?.listening).toBe(0);
    });

    test("a dial that throws fails with SurrealConnectError and leaves nothing behind", async () => {
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.scoped(
                    open(
                        () => {
                            throw new SyntaxError("bad url");
                        },
                        url,
                        ["cbor"],
                    ),
                ),
            ),
        );
        const error = Exit.findErrorOption(exit);
        expect(error._tag === "Some" && error.value._tag).toBe("SurrealConnectError");
    });
});

describe("one attempt walks the ladder", () => {
    test("each offer that fails is let go of before the next is made, and the ladder learns", async () => {
        const { dial: make, sockets, on } = recorder();
        const state: LadderState = { ladder: initialLadder };
        const listeningWhenMade: Array<number> = [];
        on(() => {
            listeningWhenMade.push(sockets.slice(0, -1).reduce((n, s) => n + s.listening, 0));
        });
        const protocol = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkScoped(dial(make, url, all, state));
                    for (let at = 0; at < 2; at++) {
                        yield* settle;
                        sockets[at]?.refuse();
                    }
                    yield* settle;
                    sockets[2]?.accept("cbor");
                    return (yield* Fiber.join(fiber)).protocol;
                }),
            ),
        );
        expect(sockets.map((socket) => socket.offer)).toEqual([
            ["shaped"],
            ["cbor.2", "cbor"],
            ["cbor"],
        ]);
        expect(listeningWhenMade).toEqual([0, 0, 0]);
        expect(protocol).toBe("cbor");
        expect(state.ladder).toEqual({ shapedUnavailable: true, cborOnly: true });
    });

    test("when no offer opens, the attempt fails and what it learned is kept", async () => {
        const { dial: make, sockets } = recorder();
        const state: LadderState = { ladder: initialLadder };
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkScoped(dial(make, url, all, state));
                    for (let at = 0; at < 3; at++) {
                        yield* settle;
                        sockets[at]?.refuse();
                    }
                    return yield* Effect.exit(Fiber.join(fiber));
                }),
            ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(sockets.every((socket) => socket.listening === 0)).toBe(true);
        expect(state.ladder.shapedUnavailable).toBe(true);
    });
});
