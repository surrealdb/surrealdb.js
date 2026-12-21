import { expect, test } from "bun:test";
import {
    AccessToken,
    Surreal,
    SurrealAuthenticationError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealServerInternalError,
} from "@surrealdb/effect";
import * as Facade from "@surrealdb/effect/promise";
import * as TestTransport from "@surrealdb/effect/testing";
import { Effect, Layer, Redacted } from "effect";
import { fakeServer } from "../transport/fake-server.ts";
import { reason } from "./support.ts";

const message = "Token expired";
const token = AccessToken(Redacted.make("synthetic"));
const credentials = { username: "test", password: Redacted.make("synthetic") };
const expired = new SurrealNotAllowedError({
    code: -32002,
    message,
    statement: 4,
    details: { kind: "Auth", details: { kind: "TokenExpired" } },
    cause: {
        kind: "Internal",
        message: "outer",
        details: { kind: "Extra" },
        cause: { kind: "Other", message: "inner", details: undefined, cause: undefined },
    },
});
const missing = new SurrealNotFoundError({
    code: -32601,
    message,
    statement: undefined,
    details: { kind: "Record", details: { id: "person:one" } },
});
const absent = new SurrealNotFoundError({
    code: -32601,
    message,
    statement: undefined,
    details: undefined,
});
const internal = new SurrealServerInternalError({
    kind: "Internal",
    code: -32000,
    message,
    statement: undefined,
    details: undefined,
});

for (const serverError of [expired, missing, absent, internal]) {
    const method =
        serverError === missing ? "signin" : serverError === absent ? "signup" : "authenticate";
    const layer = Surreal.layer().pipe(
        Layer.provide(
            TestTransport.layer({ script: { [method]: () => Effect.fail(serverError) } }),
        ),
    );
    test(`${method}: Effect and Promise keep the original ${serverError._tag}`, async () => {
        const effect = Effect.gen(function* () {
            const db = yield* Surreal;
            return yield* Effect.flip(
                method === "authenticate" ? db.authenticate(token) : db[method](credentials),
            );
        });
        const failure = await Effect.runPromise(Effect.provide(effect, layer));
        await using db = await Facade.SurrealClient.connect(layer);
        const rejection = await reason(
            method === "authenticate" ? db.authenticate(token) : db[method](credentials),
        );
        for (const error of [failure, rejection]) {
            if (serverError instanceof SurrealServerInternalError) {
                expect(error).toBe(internal);
                continue;
            }
            expect(error).toBeInstanceOf(Facade.SurrealAuthenticationError);
            if (!(error instanceof SurrealAuthenticationError)) throw new Error("wrong error");
            expect(error.serverError).toBe(serverError);
            expect(error.serverError?.kind).toBe(
                serverError === expired ? "NotAllowed" : "NotFound",
            );
            const details =
                serverError === expired ? ({ kind: "TokenExpired" } as const) : undefined;
            expect(error.details).toEqual(details);
            const manual = new SurrealAuthenticationError({ details, message });
            expect(manual.serverError).toBeUndefined();
            expect(JSON.stringify(error)).toEqual(JSON.stringify(manual));
            expect(String(error)).toBe(String(manual));
        }
    });
}

test("WebSocket authentication keeps nested causes through Effect and Promise", async () => {
    const refusal = {
        code: -32000,
        kind: "NotAllowed",
        message,
        details: { kind: "Auth", details: { kind: "TokenExpired" } },
        cause: {
            kind: "NewServerKind",
            message: "outer",
            details: { kind: "Extra", details: { name: "fixture" } },
            cause: { kind: "Validation", message: "inner", details: { kind: "Parse" } },
        },
    };
    const server = fakeServer({
        version: "surrealdb-4.0.2",
        refuse: (request) => (request.method === "authenticate" ? refusal : undefined),
    });
    const layer = Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
        transport: { dial: server.dial },
    });
    const failure = await Effect.runPromise(
        Effect.provide(
            Surreal.use((db) => Effect.flip(db.authenticate(token))),
            layer,
        ),
    );
    await using db = await Facade.SurrealClient.connect(layer);
    const rejection = await reason(db.authenticate(token));
    for (const error of [failure, rejection]) {
        expect(error).toMatchObject({ _tag: "SurrealAuthenticationError", serverError: refusal });
    }
});

test("server errors accept a field variable that already carries its kind", () => {
    const fields = { code: -32000, statement: undefined, message, details: undefined };
    const denied = { ...fields, kind: "NotAllowed" };
    const missing = { ...fields, kind: "NotFound" };
    expect(new SurrealNotAllowedError(denied).kind).toBe("NotAllowed");
    expect(new SurrealNotFoundError(missing).kind).toBe("NotFound");
});
