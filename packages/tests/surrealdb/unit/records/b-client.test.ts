/**
 * Members of the client that only a test against a server exercised before: `version` (2.2.2's
 * `Surreal#version`, which answered `{ version }`) answers the server's text, and
 * `status.current` (2.2.2's `isConnected`) is what the transport reports.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import {
    type Call,
    type ConnectionStatus,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";

const client = (answer: (call: Call) => unknown, status: ConnectionStatus = "connected") => {
    const script = scripted((call) => Effect.succeed(answer(call)));
    const transport = {
        ...script.transport,
        status: { current: Effect.succeed(status), changes: Stream.make(status) },
    };
    const layer = Surreal.layer({}).pipe(Layer.provide(Layer.succeed(SurrealTransport, transport)));
    const using = <A, E>(program: (db: Surreal["Service"]) => Effect.Effect<A, E>) =>
        Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    return yield* program(yield* Surreal);
                }),
                layer,
            ),
        );
    return { ...script, using };
};

describe("version", () => {
    test("answers the server's text, and an answer that is not text is a protocol error", async () => {
        const text = client((call) => (call.method === "version" ? "surrealdb-3.3.4" : null));
        const got = await text.using((db) => db.version);
        if (!Exit.isSuccess(got)) throw new Error(Cause.pretty(got.cause));
        expect(got.value).toBe("surrealdb-3.3.4");
        expect(text.calls.map((call) => call.method)).toEqual(["version"]);

        const object = client((call) => (call.method === "version" ? { version: "3.3.4" } : null));
        const failed = await object.using((db) => db.version);
        const error = Exit.isFailure(failed) ? Cause.findErrorOption(failed.cause) : undefined;
        expect(error?._tag === "Some" ? error.value : undefined).toMatchObject({
            _tag: "SurrealProtocolError",
            reason: "unexpected-answer",
        });
    });
});

describe("status.current, 2.2.2's isConnected", () => {
    test("is connected when the transport is, and not while it reconnects", async () => {
        const connected = await client(() => null).using((db) => db.status.current);
        const reconnecting = await client(() => null, "reconnecting").using(
            (db) => db.status.current,
        );
        expect(Exit.isSuccess(connected) ? connected.value : undefined).toBe("connected");
        expect(Exit.isSuccess(reconnecting) ? reconnecting.value : undefined).toBe("reconnecting");
    });

    test("shows connecting while the transport has not yet connected", async () => {
        const connecting = await client(() => null, "connecting").using((db) => db.status.current);
        expect(Exit.isSuccess(connecting) ? connecting.value : undefined).toBe("connecting");
    });
});
