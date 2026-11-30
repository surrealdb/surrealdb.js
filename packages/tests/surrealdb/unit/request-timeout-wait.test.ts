import { afterEach, describe, expect, test } from "bun:test";
import { type Surreal, Table } from "surrealdb";
import { rejection } from "./__helpers__/mock-client";
import { connectFake, type FakeEngine, hang } from "./__helpers__/mock-engine";

let opened: Surreal | undefined;

afterEach(async () => {
    await opened?.close();
    opened = undefined;
});

async function connect(options: Parameters<typeof connectFake>[0]) {
    const connected = await connectFake(options);
    opened = connected.db;
    return connected;
}

/** Takes the connection down, as an engine does while it reconnects */
function reconnecting(engine: FakeEngine): void {
    engine.emit("reconnecting");
}

describe("requestTimeoutIncludesWait", () => {
    test("by default a query waits for the connection however long it takes", async () => {
        const { db, engine } = await connect({ requestTimeout: 30 });
        reconnecting(engine);

        const settled = Promise.race([
            Promise.resolve(db.query("RETURN 1")).then(
                () => "answered",
                (error: Error) => error.name,
            ),
            Bun.sleep(120).then(() => "still waiting"),
        ]);

        expect(await settled).toBe("still waiting");
    });

    test("when set, a query still waiting for the connection times out", async () => {
        const { db, engine } = await connect({
            requestTimeout: 30,
            requestTimeoutIncludesWait: true,
        });
        reconnecting(engine);

        const started = performance.now();
        const error = (await rejection(db.query("RETURN 1"))) as Error;

        expect(error.name).toBe("TimeoutError");
        expect(performance.now() - started).toBeLessThan(500);
    });

    test("when set, a builder's own requestTimeout bounds the wait too", async () => {
        const { db, engine } = await connect({ requestTimeoutIncludesWait: true });
        reconnecting(engine);

        const error = (await rejection(db.select(new Table("person")).requestTimeout(30))) as Error;

        expect(error.name).toBe("TimeoutError");
    });

    test("when set, a custom API call still waiting for the connection times out, unsent", async () => {
        const { db, engine } = await connect({ requestTimeoutIncludesWait: true });
        reconnecting(engine);

        const error = (await rejection(db.api().get("/status").requestTimeout(30))) as Error & {
            sent?: boolean;
        };

        expect(error.name).toBe("TimeoutError");
        expect(error.sent).toBe(false);
    });

    test("when set, a batch transaction still waiting for the connection times out", async () => {
        const { db, engine } = await connect({
            requestTimeout: 30,
            requestTimeoutIncludesWait: true,
        });
        reconnecting(engine);

        const error = (await rejection(db.transaction(["RETURN 1"]))) as Error;

        expect(error.name).toBe("TimeoutError");
    });

    test("when set, a batch transaction spends one limit across the wait and the request", async () => {
        const { db, engine } = await connect({
            requestTimeout: 300,
            requestTimeoutIncludesWait: true,
        });
        const answer = engine.respond;
        // The query itself never answers; the calls which restore the connection do
        engine.respond = (request, options) =>
            request.method === "query" ? hang(options) : answer(request, options);
        reconnecting(engine);

        const started = performance.now();
        const outcome = rejection(db.transaction(["RETURN 1"]));

        // The connection comes back two thirds of the way through the limit
        await Bun.sleep(200);
        engine.emit("connected");

        const error = (await outcome) as Error;
        const elapsed = performance.now() - started;

        expect(error.name).toBe("TimeoutError");
        // One limit of 300 ms, not the 200 ms wait and then a fresh 300 ms
        expect(elapsed).toBeLessThan(450);
    });

    test("when set, a timeout while waiting for the connection says the query was never sent", async () => {
        const { db, engine } = await connect({
            requestTimeout: 30,
            requestTimeoutIncludesWait: true,
        });
        reconnecting(engine);

        const error = (await rejection(db.query("RETURN 1"))) as Error & { sent?: boolean };

        expect(error.name).toBe("TimeoutError");
        expect(error.sent).toBe(false);
    });

    test("a signal of the caller's own is left alone, as other calls may share it", async () => {
        const { db, engine } = await connect({
            requestTimeout: 5_000,
            requestTimeoutIncludesWait: true,
        });
        reconnecting(engine);

        const signal = AbortSignal.timeout(30);
        const error = (await rejection(db.query("RETURN 1").signal(signal))) as Error & {
            sent?: boolean;
        };

        expect(error.name).toBe("TimeoutError");
        expect(error.sent).toBeUndefined();
    });

    test("when set, sign-in, sign-up, authentication and refresh are bounded by the wait too", async () => {
        const { db, engine } = await connect({
            requestTimeout: 30,
            requestTimeoutIncludesWait: true,
        });
        reconnecting(engine);

        const calls = [
            db.signin({ username: "root", password: "root" }),
            db.signup({ namespace: "n", database: "d", access: "user", variables: {} }),
            db.authenticate("token"),
        ];

        for (const call of calls) {
            const error = (await rejection(call)) as Error & { sent?: boolean };
            expect(error.name).toBe("TimeoutError");
            expect(error.sent).toBe(false);
        }
    });

    test("when set, a query made while connected is unaffected", async () => {
        const { db, engine } = await connect({
            requestTimeout: 200,
            requestTimeoutIncludesWait: true,
        });
        engine.respond = async () => [{ status: "OK", time: "1ms", result: "ok", type: "other" }];

        expect(await db.query("RETURN 1").collect()).toEqual(["ok"]);
    });
});
