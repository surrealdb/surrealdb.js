/**
 * `Surreal.layerConfig` with no server: what it reads from Effect `Config`, here from
 * `ConfigProvider.fromEnvRecord`, Effect 4's provider of a flat map of names to text, and the
 * layer its address names. Over WebSocket a scripted server answers; over HTTP a `fetch` answers
 * in its place. The three channels of each form are type tests, in `typecheck/client/layers.ts`.
 */
import { describe, expect, test } from "bun:test";
import { Capability, Database, Namespace, Surreal, SurrealConnectError } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type { Fetch } from "../../../../sdk/src/transport/Http.ts";
import { run, settle } from "../transport/clock.ts";
import { answer, fakeServer } from "../transport/fake-server.ts";

const codec = new CborCodec({});

/** The address, the selection and a system user, each read from a name of its own. */
const fields = {
    url: Config.String("SURREAL_URL"),
    namespace: Config.String("SURREAL_NAMESPACE").pipe(Config.map(Namespace)),
    database: Config.String("SURREAL_DATABASE").pipe(Config.map(Database)),
    user: Config.all({
        username: Config.String("SURREAL_USER"),
        password: Config.Redacted("SURREAL_PASS"),
    }),
};

/** The names `fields` reads, with the address given. */
const named = (url: string): ConfigProvider.ConfigProvider =>
    ConfigProvider.fromEnvRecord({
        SURREAL_URL: url,
        SURREAL_NAMESPACE: "app",
        SURREAL_DATABASE: "main",
        SURREAL_USER: "root",
        SURREAL_PASS: "secret",
    });

/** Which capabilities a built layer provides: the WebSocket's `Live`, and the `Endpoints` of both. */
const capabilities = (context: Context.Context<never>) =>
    Effect.provide(
        Effect.map(
            Effect.all([
                Effect.serviceOption(Capability.Live),
                Effect.serviceOption(Capability.Endpoints),
            ]),
            ([live, endpoints]) => ({
                live: Option.isSome(live),
                endpoints: Option.isSome(endpoints),
            }),
        ),
        context,
    );

/** A `fetch` that answers each call as a server would, and records the address and method. */
const answering = () => {
    const calls: Array<{
        readonly url: string;
        readonly method: string;
        readonly params: unknown;
    }> = [];
    const fetch: Fetch = (input, init) => {
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? codec.decode<{ readonly id: unknown; readonly method: string; params: unknown }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown", params: undefined };
        calls.push({ url: String(input), method: body.method, params: body.params });
        const result =
            body.method === "version"
                ? "surrealdb-3.3.4"
                : body.method === "signin"
                  ? "token"
                  : null;
        return Promise.resolve(
            new Response(Uint8Array.from(codec.encode({ id: body.id, result })), {
                status: 200,
                headers: { "content-type": "application/cbor" },
            }),
        );
    };
    return { fetch, calls };
};

describe("Surreal.layerConfig: a layer read from Effect Config", () => {
    test("a WebSocket address: it selects what it read and signs in as the user it read", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const layer = Surreal.layerConfig(fields, {
            webSocket: { reconnect: Schedule.spaced("1 hour"), transport: { dial: server.dial } },
        }).pipe(Layer.provide(ConfigProvider.layer(named("ws://db.example.com"))));
        const outcome = await run(
            Effect.gen(function* () {
                const building = yield* Effect.forkScoped(Layer.build(layer));
                yield* settle;
                answer(server, "use", null);
                yield* settle;
                answer(server, "signin", "token");
                yield* settle;
                return yield* capabilities(yield* Fiber.join(building));
            }),
        );
        expect(server.sockets.map((socket) => socket.url)).toEqual(["ws://db.example.com/rpc"]);
        expect(server.received.map((request) => [request.method, request.params])).toEqual([
            ["version", undefined],
            ["use", ["app", "main"]],
            ["signin", [{ user: "root", pass: "secret" }]],
        ]);
        expect(outcome).toEqual({ live: true, endpoints: true });
    });

    test("an HTTP address: the same over HTTP, with HTTP's capabilities", async () => {
        const { fetch, calls } = answering();
        const layer = Surreal.layerConfig(fields, { http: { transport: { fetch } } }).pipe(
            Layer.provide(ConfigProvider.layer(named("http://db.example.com"))),
        );
        const outcome = await run(
            Effect.gen(function* () {
                return yield* capabilities(yield* Layer.build(layer));
            }),
        );
        expect([...new Set(calls.map((call) => call.url))]).toEqual(["http://db.example.com/rpc"]);
        expect(calls.map((call) => call.method)).toContain("signin");
        expect(calls.find((call) => call.method === "signin")?.params).toEqual([
            { user: "root", pass: "secret" },
        ]);
        expect(outcome).toEqual({ live: false, endpoints: true });
    });

    test("the whole read from one Config, with no user: it signs in as nobody", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const layer = Surreal.layerConfig(Config.all({ url: Config.String("SURREAL_URL") }), {
            webSocket: { reconnect: Schedule.spaced("1 hour"), transport: { dial: server.dial } },
        }).pipe(Layer.provide(ConfigProvider.layer(named("wss://db.example.com/rpc"))));
        await run(
            Effect.gen(function* () {
                const building = yield* Effect.forkScoped(Layer.build(layer));
                yield* settle;
                yield* Fiber.join(building);
            }),
        );
        expect(server.sockets.map((socket) => socket.url)).toEqual(["wss://db.example.com/rpc"]);
        expect(server.received.map((request) => request.method)).toEqual(["version"]);
    });

    test("a Config that cannot be read fails the layer with its ConfigError, and nothing is dialled", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const layer = Surreal.layerConfig(fields, {
            webSocket: { transport: { dial: server.dial } },
        }).pipe(
            Layer.provide(
                ConfigProvider.layer(
                    ConfigProvider.fromEnvRecord({ SURREAL_URL: "ws://db.example.com" }),
                ),
            ),
        );
        const exit = await run(Effect.exit(Layer.build(layer)));
        const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : Option.none();
        expect(Option.isSome(error) && error.value instanceof Config.ConfigError).toBe(true);
        expect(server.sockets).toHaveLength(0);
    });

    test("an address of neither scheme fails the layer as one that cannot be read", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const layer = Surreal.layerConfig(fields, {
            webSocket: { transport: { dial: server.dial } },
        }).pipe(Layer.provide(ConfigProvider.layer(named("ftp://db.example.com"))));
        const exit = await run(Effect.exit(Layer.build(layer)));
        const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : Option.none();
        expect(Option.getOrUndefined(error)).toEqual(
            new SurrealConnectError({
                attempts: 0,
                cause: "not a WebSocket or HTTP URL: ftp://db.example.com",
            }),
        );
        expect(server.sockets).toHaveLength(0);
    });
});
