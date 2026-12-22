/**
 * Review finding A-R12 with B-R10, the facade's half: the options a caller gives are read by their
 * names, whatever object holds them. A frozen object and one whose fields are getters of a class
 * reach the core as the same options a plain object would, for `connect`, `newSession` and every
 * operation. The facade's view of them is a proxy with a target of its own, so the caller's
 * object, frozen or not, sets no invariant the view could break.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import { SurrealDecodeError, Table } from "@surrealdb/effect";
import { Effect, Layer, Redacted, Schedule, Schema } from "effect";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import * as TestTransport from "../../../../sdk/src/testing/index.ts";
import { fakeConnection, fakeLayer, fakeLayerWithAll, type Reached } from "./fake.ts";
import { reason } from "./support.ts";

const person = new Table("person");
const credentials = { username: "root", password: Redacted.make("root") };

/** The core over the scripted transport, answering every query with a number. */
const answering = () =>
    Core.Surreal.layer().pipe(
        Layer.provide(
            TestTransport.layer({
                script: {
                    run: () => Effect.succeed(99),
                    query: () => Effect.succeed([{ status: "OK", time: "1ms", result: 99 }]),
                },
            }),
        ),
    );

/** The options a call gave the core, as an object. */
const optionsOf = (reached: ReadonlyArray<Reached>, at: number): object => {
    const options = reached[0]?.args[at];
    if (typeof options !== "object" || options === null) throw new Error("no options");
    return options;
};

describe("A-R12: a frozen options object reaches the core", () => {
    test("each operation decodes with the decoder of a frozen object, signal and timeout with it", async () => {
        await using db = await Facade.SurrealClient.connect(answering());
        const signal = new AbortController().signal;
        const frozen = Object.freeze({ decoder: Schema.String, signal, timeout: 1000 });
        // The server answers a number where the decoder takes a string: the decoder was run.
        expect(await reason(db.run("fn::f", [], frozen))).toBeInstanceOf(SurrealDecodeError);
        expect(await reason(db.query("RETURN 99", undefined, frozen))).toBeInstanceOf(
            SurrealDecodeError,
        );
        expect(await reason(db.auth(frozen))).toBeInstanceOf(SurrealDecodeError);
        // The control: with no decoder the same answer is the server's value.
        expect(await db.run("fn::f", [], Object.freeze({ signal, timeout: 1000 }))).toBe(99);
    });

    test("a frozen object's clauses reach the core, and signal and timeout do not", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const signal = new AbortController().signal;
        await db.select(person, Object.freeze({ limit: 5, signal, timeout: 1000 }));
        const options = optionsOf(reached, 1);
        expect(Reflect.get(options, "limit")).toBe(5);
        expect("signal" in options).toBe(false);
        expect(Reflect.get(options, "timeout")).toBeUndefined();
        expect({ ...options }).toEqual({ limit: 5 });
    });

    test("newSession takes a frozen object with an auth provider", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll(reached, { newSession: () => Effect.succeed(fakeConnection([])) }),
        );
        const signal = new AbortController().signal;
        const namespace = Core.Namespace("app");
        await using _session = await db.newSession(
            Object.freeze({ auth: async () => credentials, namespace, signal }),
        );
        const options = optionsOf(reached, 0);
        // The provider is the core's `Auth` here, not the caller's function.
        expect(typeof Reflect.get(options, "auth")).toBe("object");
        expect(Reflect.get(options, "namespace")).toBe(namespace);
        expect("signal" in options).toBe(false);
        expect(Object.keys(options).sort()).toEqual(["auth", "namespace"]);
    });

    test("the transaction's options of a frozen object reach the core", async () => {
        const retry = Schedule.recurs(2);
        const given: Array<unknown> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll([], {
                withTransaction: (_body, options) => {
                    given.push(options);
                    return Effect.void;
                },
            }),
        );
        const signal = new AbortController().signal;
        await db.withTransaction(
            async () => undefined,
            Object.freeze({ retryConflicts: retry, signal }),
        );
        const [options] = given;
        if (typeof options !== "object" || options === null) throw new Error("no options");
        expect(Reflect.get(options, "retryConflicts")).toBe(retry);
        expect("signal" in options).toBe(false);
    });

    test("connect by address with a frozen object rejects with the client's error, and throws nothing", async () => {
        // Nothing listens on port 9: the start fails, or the call's timeout ends it.
        const options = Object.freeze({ auth: async () => credentials, timeout: "200 millis" });
        let thrown: unknown;
        let webSocket: Promise<unknown> | undefined;
        let http: Promise<unknown> | undefined;
        try {
            webSocket = reason(Facade.SurrealClient.connect("ws://127.0.0.1:9/rpc", options));
            http = reason(Facade.SurrealClient.connect("http://127.0.0.1:9/rpc", options));
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeUndefined();
        // Never a TypeError of the options. Over WebSocket the start is tried again until the
        // call's own timeout ends it; over HTTP the first failure is the start's.
        const overWebSocket = await webSocket;
        const overHttp = await http;
        expect(overWebSocket).not.toBeInstanceOf(TypeError);
        expect(Reflect.get(Object(overWebSocket), "name")).toBe("TimeoutError");
        expect(Reflect.get(Object(overHttp), "_tag")).toBe("SurrealConnectError");
    });
});

describe("A-R12: options that are getters of a class reach the core", () => {
    class SessionOptions {
        readonly #namespace = Core.Namespace("app");
        get namespace() {
            return this.#namespace;
        }
        get auth() {
            return async () => credentials;
        }
    }

    test("newSession reads auth and the selection through the getters", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll(reached, { newSession: () => Effect.succeed(fakeConnection([])) }),
        );
        await using _session = await db.newSession(new SessionOptions());
        const options = optionsOf(reached, 0);
        expect(typeof Reflect.get(options, "auth")).toBe("object");
        expect(Reflect.get(options, "namespace")).toBe(Core.Namespace("app"));
        // A reader that lists the options, as a spread does, finds the getters' fields too.
        expect(Object.keys(options).sort()).toEqual(["auth", "namespace"]);
        expect({ ...options }).toEqual({
            auth: Reflect.get(options, "auth"),
            namespace: Core.Namespace("app"),
        });
    });

    test("a frozen instance of the class works the same", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll(reached, { newSession: () => Effect.succeed(fakeConnection([])) }),
        );
        await using _session = await db.newSession(Object.freeze(new SessionOptions()));
        const options = optionsOf(reached, 0);
        expect(typeof Reflect.get(options, "auth")).toBe("object");
        expect(Reflect.get(options, "namespace")).toBe(Core.Namespace("app"));
    });

    test("each operation decodes with a frozen class instance's decoder", async () => {
        class Decoding {
            readonly #decoder = Schema.String;
            get decoder() {
                return this.#decoder;
            }
        }
        await using db = await Facade.SurrealClient.connect(answering());
        const options = Object.freeze(new Decoding());
        expect(await reason(db.run("fn::f", [], options))).toBeInstanceOf(SurrealDecodeError);
        expect(await reason(db.query("RETURN 99", undefined, options))).toBeInstanceOf(
            SurrealDecodeError,
        );
    });
});
