import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Surreal } from "surrealdb";
import {
    SURREAL_PASS,
    SURREAL_PORT,
    SURREAL_USER,
} from "../../surrealdb/integration/__helpers__/env";
import { NAMESPACE, url } from "../helpers";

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
