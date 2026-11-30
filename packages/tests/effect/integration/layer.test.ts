import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Features, RecordId, Surreal } from "surrealdb";
import {
    SURREAL_PASS,
    SURREAL_PORT,
    SURREAL_USER,
} from "../../surrealdb/integration/__helpers__/env";
import { freshDatabase, layerFor, NAMESPACE, outcome, provision, url } from "../helpers";

describe("layers", () => {
    test("layerConfig reads its settings from Config, and signs in", async () => {
        const provider = ConfigProvider.fromUnknown({
            SURREAL_URL: url(),
            SURREAL_NS: NAMESPACE,
            SURREAL_DB: "config",
            SURREAL_USER,
            SURREAL_PASS,
        });

        const Db = SurrealClient.layerConfig({
            url: Config.URL("SURREAL_URL"),
            namespace: Config.String("SURREAL_NS"),
            database: Config.String("SURREAL_DB"),
            username: Config.String("SURREAL_USER"),
            password: Config.Redacted("SURREAL_PASS"),
        }).pipe(Layer.provide(ConfigProvider.layer(provider)));

        const [status, info] = await Effect.runPromise(
            Effect.gen(function* () {
                const { connection } = yield* SurrealClient.SurrealClient;
                const info = yield* SurrealClient.request((db) => db.query("INFO FOR ROOT"));
                return [connection.status, info] as const;
            }).pipe(Effect.provide(Db)),
        );

        expect(status).toBe("connected");
        expect(info).toBeDefined();
    });

    test("layer closes the connection when its scope ends", async () => {
        const connection = await Effect.runPromise(
            SurrealClient.SurrealClient.pipe(
                Effect.map((client) => client.connection),
                Effect.provide(SurrealClient.layer(url())),
            ),
        );

        expect(connection.status).toBe("disconnected");
    });

    test("layerFromClient leaves the client open", async () => {
        const client = new Surreal();
        await client.connect(`ws://127.0.0.1:${SURREAL_PORT}/rpc`, {
            authentication: { username: SURREAL_USER, password: SURREAL_PASS },
        });

        await Effect.runPromise(
            SurrealClient.request((db) => db.query("RETURN 1")).pipe(
                Effect.provide(SurrealClient.layerFromClient(client)),
            ),
        );

        expect(client.status).toBe("connected");
        await client.close();
    });
});

describe("required features", () => {
    test("a layer whose connection has them builds", async () => {
        const status = await Effect.runPromise(
            Effect.map(SurrealClient.SurrealClient, ({ connection }) => connection.status).pipe(
                Effect.provide(SurrealClient.layer(url(), { requires: [Features.LiveQueries] })),
            ),
        );

        expect(status).toBe("connected");
    });

    test("a layer whose connection lacks one fails with reason UnsupportedError", async () => {
        const exit = await Effect.runPromiseExit(
            Effect.void.pipe(
                Effect.provide(
                    SurrealClient.layer(url("http"), { requires: [Features.LiveQueries] }),
                ),
            ),
        );

        expect(outcome(exit)).toBe("UnsupportedError");
    });
});

describe("credentials", () => {
    test('authWhen "request" works the credentials out for requests, not when connecting', async () => {
        let resolved = 0;
        const Db = SurrealClient.layer(url(), {
            auth: Effect.sync(() => {
                resolved++;
                return { username: SURREAL_USER, password: Redacted.make(SURREAL_PASS) };
            }),
            authWhen: "request",
        });

        const [connected, info] = await Effect.runPromise(
            Effect.gen(function* () {
                const connected = resolved;
                const info = yield* SurrealClient.request((db) => db.query("INFO FOR ROOT"));
                return [connected, info] as const;
            }).pipe(Effect.provide(Db)),
        );

        expect(connected).toBe(0);
        expect(resolved).toBeGreaterThan(0);
        expect(info).toBeDefined();
    });

    test('a failing credentials Effect with authWhen "request" fails the request with reason AuthenticationError', async () => {
        const exit = await Effect.runPromiseExit(
            SurrealClient.request((db) => db.query("INFO FOR ROOT")).pipe(
                Effect.provide(
                    SurrealClient.layer(url(), {
                        auth: Effect.fail("vault unavailable"),
                        authWhen: "request",
                    }),
                ),
            ),
        );

        expect(outcome(exit)).toBe("AuthenticationError");
    });

    test("Redacted values inside record access variables are revealed when signing in", async () => {
        const database = freshDatabase();
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* provision(database);
                yield* SurrealClient.request((db) =>
                    db.query(
                        `DEFINE ACCESS account ON DATABASE TYPE RECORD
                            SIGNIN (SELECT * FROM user WHERE name = $name AND crypto::argon2::compare(pass, $pass));
                        CREATE user:ada SET name = 'ada', pass = crypto::argon2::generate('secret');`,
                    ),
                );
            }).pipe(Effect.provide(layerFor(database))),
        );

        const name = await Effect.runPromise(
            SurrealClient.request((db) => db.query("RETURN [$access, $auth]")).pipe(
                Effect.provide(
                    SurrealClient.layer(url(), {
                        connect: { namespace: NAMESPACE, database },
                        auth: Effect.succeed({
                            namespace: NAMESPACE,
                            database,
                            access: "account",
                            variables: { name: "ada", pass: Redacted.make("secret") },
                        }),
                    }),
                ),
            ),
        );

        expect(name).toEqual([["account", new RecordId("user", "ada")]]);
    });
});
