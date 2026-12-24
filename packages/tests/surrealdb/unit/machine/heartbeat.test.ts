/**
 * The heartbeat (`packages/connection/src/heartbeat.ts`): when a ping is due and when a missing
 * pong means the socket is dead, under times the test chooses. The heartbeat keeps no clock, so
 * time here is the numbers passed in; what a type proves is in `typecheck/machine/heartbeat.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
    type CallId,
    type ConnectionMachine,
    type Generation,
    withMachine,
} from "@surrealdb/connection";
import fc from "fast-check";
import {
    after,
    type Heartbeat,
    type HeartbeatCommand,
    type HeartbeatConfig,
    type HeartbeatStep,
    heartbeatConfig,
    type Instant,
    instantOf,
    openHeartbeat,
    spanOf,
} from "../../../../connection/src/heartbeat.ts";

/** Ids and a generation, made the one way they can be: by a machine. */
const made = <Owner>(
    machine: ConnectionMachine<Owner>,
    count: number,
): { readonly ids: ReadonlyArray<CallId<Owner>>; readonly generation: Generation<Owner> } => {
    machine.step({ kind: "socket-opened" });
    const state = machine.state;
    if (state.phase !== "handshaking") throw new Error("no socket");
    const ids: Array<CallId<Owner>> = [];
    for (let at = 0; at < count; at++) {
        const registered = machine.register("user", { method: "ping" });
        if (registered.accepted) ids.push(registered.id);
    }
    return { ids, generation: state.generation };
};

const at = (milliseconds: number): Instant => {
    const instant = instantOf(milliseconds);
    if (instant === undefined) throw new Error("not an instant");
    return instant;
};

const config = (interval?: number, timeout?: number): HeartbeatConfig => {
    const made = heartbeatConfig(interval, timeout);
    if (made === undefined) throw new Error("not a configuration");
    return made;
};

const commandsOf = <Owner>(step: HeartbeatStep<Owner>): ReadonlyArray<HeartbeatCommand<Owner>> =>
    step.accepted ? step.commands : [];

const wakeOf = <Owner>(commands: ReadonlyArray<HeartbeatCommand<Owner>>): Instant | undefined => {
    const wakes = commands.flatMap((command) => (command.kind === "wake-at" ? [command.at] : []));
    expect(wakes.length).toBeLessThanOrEqual(1);
    return wakes[0];
};

// Every test runs with the ids of one machine, whose owner only this block can name.
withMachine(<Owner>(machine: ConnectionMachine<Owner>) => {
    const { ids, generation } = made(machine, 4);
    const [first, second] = ids;
    if (first === undefined || second === undefined) throw new Error("no id");

    describe("configuration", () => {
        test("the 2.x defaults, zero for off, and nothing for a length that is not one", () => {
            expect(config()).toMatchObject({ pings: "on", interval: 30_000, timeout: 10_000 });
            expect(config(0)).toMatchObject({ pings: "off" });
            for (const [interval, timeout] of [
                [-1, 1],
                [1, -1],
                [1, 0],
                [Number.NaN, 1],
                [1, Number.POSITIVE_INFINITY],
            ] as const)
                expect(heartbeatConfig(interval, timeout)).toBeUndefined();
            expect(spanOf(-1)).toBeUndefined();
            expect(instantOf(Number.NaN)).toBeUndefined();
        });

        test("with pings off nothing is ever due", () => {
            const { heartbeat, commands } = openHeartbeat({
                generation,
                config: config(0),
                now: at(0),
            });
            expect(commands).toEqual([]);
            expect(heartbeat.tick(at(1e12))).toEqual({ accepted: false, ignored: "off" });
        });
    });

    describe("heartbeat", () => {
        test("a ping every interval while each is answered", () => {
            const { heartbeat, commands } = openHeartbeat({
                generation,
                config: config(100, 10),
                now: at(0),
            });
            expect(commands).toEqual([{ kind: "wake-at", at: at(100) }]);
            expect(commandsOf(heartbeat.tick(at(50)))).toEqual([{ kind: "wake-at", at: at(100) }]);
            expect(commandsOf(heartbeat.tick(at(100)))).toEqual([
                { kind: "ping", generation, request: { method: "ping" } },
                { kind: "wake-at", at: at(110) },
            ]);
            expect(commandsOf(heartbeat.sent(first, at(101)))).toEqual([
                { kind: "wake-at", at: at(110) },
            ]);
            expect(commandsOf(heartbeat.answered(first, true, at(105)))).toEqual([
                { kind: "wake-at", at: at(200) },
            ]);
            expect(heartbeat.state).toEqual({ phase: "idle", due: at(200) });
        });

        test("a ping unanswered after the timeout closes the socket at once, and then nothing", () => {
            const { heartbeat } = openHeartbeat({
                generation,
                config: config(100, 10),
                now: at(0),
            });
            heartbeat.tick(at(100));
            heartbeat.sent(first, at(100));
            expect(commandsOf(heartbeat.tick(at(109)))).toEqual([{ kind: "wake-at", at: at(110) }]);
            expect(commandsOf(heartbeat.tick(at(110)))).toEqual([
                { kind: "close-socket", generation, reason: "pong-timeout" },
            ]);
            expect(heartbeat.answered(first, true, at(111))).toEqual({
                accepted: false,
                ignored: "dead",
            });
            expect(heartbeat.tick(at(1000))).toEqual({ accepted: false, ignored: "dead" });
        });

        test("a ping the server fails closes the socket", () => {
            const { heartbeat } = openHeartbeat({
                generation,
                config: config(100, 10),
                now: at(0),
            });
            heartbeat.tick(at(100));
            heartbeat.sent(first, at(100));
            expect(heartbeat.answered(second, false, at(101))).toEqual({
                accepted: false,
                ignored: "other-call",
            });
            expect(commandsOf(heartbeat.answered(first, false, at(102)))).toEqual([
                { kind: "close-socket", generation, reason: "ping-failed" },
            ]);
        });

        test("the server's own ping proves the socket alive", () => {
            const { heartbeat } = openHeartbeat({
                generation,
                config: config(100, 10),
                now: at(0),
            });
            heartbeat.tick(at(100));
            heartbeat.sent(first, at(100));
            expect(commandsOf(heartbeat.alive(at(105)))).toEqual([
                { kind: "wake-at", at: at(200) },
            ]);
            expect(commandsOf(heartbeat.tick(at(150)))).toEqual([{ kind: "wake-at", at: at(200) }]);
            expect(heartbeat.answered(first, true, at(151))).toEqual({
                accepted: false,
                ignored: "other-call",
            });
        });

        test("a beat missed while a ping was unanswered is skipped, not made up", () => {
            const { heartbeat } = openHeartbeat({
                generation,
                config: config(100, 250),
                now: at(0),
            });
            heartbeat.tick(at(100));
            heartbeat.sent(first, at(100));
            expect(commandsOf(heartbeat.answered(first, true, at(320)))).toEqual([
                { kind: "wake-at", at: at(400) },
            ]);
        });

        test("a timer longer than 2^31 ms is asked for as it is", () => {
            const month = 30 * 24 * 60 * 60 * 1000;
            expect(month).toBeGreaterThan(2 ** 31);
            const { heartbeat, commands } = openHeartbeat({
                generation,
                config: config(month, month),
                now: at(5),
            });
            expect(commands).toEqual([{ kind: "wake-at", at: at(5 + month) }]);
            expect(commandsOf(heartbeat.tick(at(5 + month - 1)))).toEqual([
                { kind: "wake-at", at: at(5 + month) },
            ]);
            expect(commandsOf(heartbeat.tick(at(5 + month)))[0]?.kind).toBe("ping");
        });
    });

    describe("the property", () => {
        type Act =
            | { readonly do: "advance"; readonly by: number }
            | { readonly do: "wake" }
            | { readonly do: "sent"; readonly pick: number }
            | { readonly do: "answer"; readonly pick: number; readonly ok: boolean }
            | { readonly do: "alive" };
        const act: fc.Arbitrary<Act> = fc.oneof(
            {
                weight: 4,
                arbitrary: fc.record({ do: fc.constant("advance" as const), by: fc.nat(150) }),
            },
            { weight: 4, arbitrary: fc.constant({ do: "wake" as const }) },
            {
                weight: 3,
                arbitrary: fc.record({ do: fc.constant("sent" as const), pick: fc.nat(3) }),
            },
            {
                weight: 3,
                arbitrary: fc.record({
                    do: fc.constant("answer" as const),
                    pick: fc.nat(3),
                    ok: fc.oneof(
                        { weight: 9, arbitrary: fc.constant(true) },
                        { weight: 1, arbitrary: fc.constant(false) },
                    ),
                }),
            },
            { weight: 1, arbitrary: fc.constant({ do: "alive" as const }) },
        );

        /**
         * Under any times and answers: pings keep to the cadence of the interval from the socket's
         * opening, one to a beat at most, as 2.x's `setInterval` does, and never two unanswered at
         * once; the socket is closed once, for a pong missing past its deadline or a
         * ping the server failed, and nothing is accepted after; and every wake asked for by a tick,
         * a send or an answer is in the future.
         */
        test("pings keep their interval, and only a missing or failed pong closes the socket", () => {
            let pings = 0;
            let closes = 0;
            fc.assert(
                fc.property(
                    fc.integer({ min: 1, max: 200 }),
                    fc.integer({ min: 1, max: 200 }),
                    fc.array(act, { minLength: 10, maxLength: 80, size: "max" }),
                    (interval, timeout, acts) => {
                        let now = at(0);
                        const opened = openHeartbeat({
                            generation,
                            config: config(interval, timeout),
                            now,
                        });
                        const heartbeat: Heartbeat<Owner> = opened.heartbeat;
                        let wakeAt = wakeOf(opened.commands);
                        let lastBeat = 0;
                        /** The ping that is unanswered: its deadline, and its id once sent. */
                        let waiting:
                            | { readonly deadline: Instant; id: CallId<Owner> | undefined }
                            | undefined;
                        let dead = false;
                        for (const step of acts) {
                            let result: HeartbeatStep<Owner>;
                            switch (step.do) {
                                case "advance":
                                    now = at(now + step.by);
                                    continue;
                                case "wake":
                                    if (wakeAt !== undefined && wakeAt > now) now = wakeAt;
                                    result = heartbeat.tick(now);
                                    break;
                                case "sent": {
                                    const id = ids[step.pick];
                                    if (id === undefined) return;
                                    result = heartbeat.sent(id, now);
                                    if (
                                        result.accepted &&
                                        waiting !== undefined &&
                                        !result.commands.some((c) => c.kind === "close-socket")
                                    ) {
                                        expect(waiting.id).toBeUndefined();
                                        waiting.id = id;
                                    }
                                    break;
                                }
                                case "answer": {
                                    const id = ids[step.pick];
                                    if (id === undefined) return;
                                    result = heartbeat.answered(id, step.ok, now);
                                    if (result.accepted) {
                                        expect(waiting?.id).toBe(id);
                                        if (step.ok) waiting = undefined;
                                    }
                                    break;
                                }
                                case "alive":
                                    result = heartbeat.alive(now);
                                    if (result.accepted) waiting = undefined;
                                    break;
                            }
                            if (dead) {
                                expect(result).toEqual({ accepted: false, ignored: "dead" });
                                continue;
                            }
                            if (!result.accepted) continue;
                            for (const command of result.commands) {
                                switch (command.kind) {
                                    case "ping":
                                        pings++;
                                        expect(waiting).toBeUndefined();
                                        {
                                            // The beat of the cadence open + k * interval this
                                            // ping is on: one ping to a beat, none before the first.
                                            const beat = Math.floor(now / interval);
                                            expect(beat).toBeGreaterThan(lastBeat);
                                            lastBeat = beat;
                                        }
                                        waiting = {
                                            deadline: after(now, config(interval, timeout).timeout),
                                            id: undefined,
                                        };
                                        break;
                                    case "close-socket":
                                        closes++;
                                        expect(command.generation).toBe(generation);
                                        if (command.reason === "pong-timeout") {
                                            expect(waiting).toBeDefined();
                                            if (waiting !== undefined)
                                                expect(now).toBeGreaterThanOrEqual(
                                                    waiting.deadline,
                                                );
                                        } else {
                                            expect(step.do).toBe("answer");
                                            if (step.do === "answer") expect(step.ok).toBe(false);
                                        }
                                        dead = true;
                                        break;
                                    case "wake-at":
                                        if (step.do !== "alive")
                                            expect(command.at).toBeGreaterThan(now);
                                        wakeAt = command.at;
                                        break;
                                }
                            }
                            if (!dead) expect(wakeOf(result.commands)).toBeDefined();
                        }
                    },
                ),
                // The seed is fixed, as for every property of the connection: see `whole.test.ts`.
                { numRuns: 3000, seed: 31 },
            );
            expect(pings).toBeGreaterThan(2_000);
            expect(closes).toBeGreaterThan(500);
        });
    });
});
