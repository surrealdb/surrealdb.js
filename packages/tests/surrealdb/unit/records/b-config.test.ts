/**
 * `ConnectOptions.namespace`, `.database` and `.authentication`, as `SurrealConfig.namespace`,
 * `.database` and `.auth` of `Surreal.layer`: before the client is built, `use` is sent with the
 * namespace and the database given, and a token is sent by `authenticate` as it was given.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AccessToken, Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";

describe("the configuration of Surreal.layer", () => {
    test("use is sent with the namespace and the database, and the token by authenticate", async () => {
        const script = scripted(() => Effect.succeed(null));
        const layer = Surreal.layer({
            namespace: Namespace("app"),
            database: Database("main"),
            auth: Auth.token(AccessToken(Redacted.make("token-1"))),
        }).pipe(Layer.provide(Layer.succeed(SurrealTransport, script.transport)));
        const exit = await Effect.runPromiseExit(Effect.provide(Effect.void, layer));
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(script.calls.map((call) => [call.method, call.params])).toEqual([
            ["use", ["app", "main"]],
            ["authenticate", ["token-1"]],
        ]);
    });
});
