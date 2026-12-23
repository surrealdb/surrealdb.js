/**
 * A scripted live query, for the tests of `live` and `liveOf`: a transport that answers
 * `LIVE SELECT` and `KILL`, and a live capability that gives each registration its stream.
 */
import { RecordId, Table, Uuid } from "@surrealdb/sqon";
import { Effect, Layer, type Scope, Stream } from "effect";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealLiveClosedError } from "../../../../sdk/src/errors.ts";
import { type LiveEvent, liveOn } from "../../../../sdk/src/Live.ts";
import type {
    Call,
    LiveNotification,
    RequestFailure,
} from "../../../../sdk/src/transport/Transport.ts";
import { failureOf, ok, scriptedLive, scriptedTransport, sealedSession } from "./tx-live-fakes.ts";

export const person: Table<"person"> = new Table("person");
export const closed = (reason: SurrealLiveClosedError["reason"]) =>
    new SurrealLiveClosedError({ reason, cause: undefined });
export const created = (n: number): LiveNotification => ({
    action: "CREATE",
    record: new RecordId("person", n),
    value: { n },
});
/** The notifications of one registration: these, then the end the transport reports. */
export const thenEnd = (
    notifications: ReadonlyArray<LiveNotification>,
    end: SurrealLiveClosedError | "open",
): Stream.Stream<LiveNotification, SurrealLiveClosedError> =>
    Stream.concat(
        Stream.fromIterable(notifications),
        end === "open" ? Stream.never : Stream.fail(end),
    );

export const uuids = [
    new Uuid("018f0f4e-0000-7000-8000-000000000001"),
    new Uuid("018f0f4e-0000-7000-8000-000000000002"),
];

export const isKill = (call: Call) =>
    typeof call.params[0] === "string" && call.params[0].startsWith("KILL");
export const isLive = (call: Call) =>
    typeof call.params[0] === "string" && call.params[0].startsWith("LIVE");

/**
 * A client whose `LIVE SELECT` is answered with each of `uuids` in turn, whose `KILL` is answered
 * by `kill`, and whose live capability gives `notifications` for each registration in turn.
 */
export const setup = (
    streams: ReadonlyArray<Stream.Stream<LiveNotification, SurrealLiveClosedError>>,
    script: {
        readonly register?: (attempt: number) => Effect.Effect<unknown, RequestFailure>;
        readonly kill?: () => Effect.Effect<unknown, RequestFailure>;
    } = {},
) => {
    let registrations = 0;
    const transport = scriptedTransport((call) => {
        if (isLive(call)) {
            registrations += 1;
            return (
                script.register?.(registrations) ?? Effect.succeed([ok(uuids[registrations - 1])])
            );
        }
        if (isKill(call)) return script.kill?.() ?? Effect.succeed([ok(null)]);
        return Effect.die("no other call is expected");
    });
    let subscriptions = 0;
    const live = scriptedLive(transport.shape.connection, () => {
        subscriptions += 1;
        return streams[subscriptions - 1] ?? Stream.never;
    });
    const session = sealedSession("s-1");
    const operations = liveOn({ transport: transport.shape, session, admit: Effect.void });
    const provide = <A, E>(effect: Effect.Effect<A, E, Capability.Live | Scope.Scope>) =>
        Effect.scoped(Effect.provide(effect, Layer.succeed(Capability.Live, live.shape)));
    const kills = () => transport.calls.filter(isKill);
    return { transport, live, session, operations, provide, kills };
};

/** Every event a handle gives, and how its stream ended. */
export const drain = <A, E, R>(events: Stream.Stream<LiveEvent<A>, E, R>) =>
    Effect.gen(function* () {
        const seen: Array<LiveEvent<A>> = [];
        const exit = yield* Effect.exit(
            Stream.runForEach(events, (event) => Effect.sync(() => seen.push(event))),
        );
        return { seen, end: failureOf(exit) };
    });
