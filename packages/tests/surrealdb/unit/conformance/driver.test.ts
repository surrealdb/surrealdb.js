/**
 * The conformance driver's pure parts, with no server: typed JSON in and out, the runner's list
 * of ops, and the answers it gives before the client's layers exist.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Surreal, SurrealLiveClosedError } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { answer, endOf, opNames, unsupportedOps } from "../../conformance/driver.ts";
import { committedLayers, type LayersLanded } from "../../conformance/layers.ts";

/** The runner's source, in the installed `@surrealdb/protocol`. */
const runnerProtocol = (): string => {
    let dir = import.meta.dir;
    for (let depth = 0; depth < 8; depth++) {
        const candidate = join(
            dir,
            "node_modules/@surrealdb/protocol/conformance/runner/protocol.ts",
        );
        try {
            return readFileSync(candidate, "utf8");
        } catch {
            dir = dirname(dir);
        }
    }
    return "";
};

describe("conformance driver: the runner's contract", () => {
    test("the driver's list of ops is the runner's", () => {
        const source = runnerProtocol();
        const list = source.slice(
            source.indexOf("export const OPS = ["),
            source.indexOf("] as const satisfies"),
        );
        const runner = [...list.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
        expect(runner.length).toBeGreaterThan(0);
        expect<ReadonlyArray<string | undefined>>([...opNames]).toEqual(runner);
    });

    test("the client's layers exist, so connect is switched on and uses them", () => {
        const landed: LayersLanded = true;
        expect(landed).toBe(true);
        expect(committedLayers).toBe(Surreal);
    });

    test("an op the runner does not have, and one with no 3.0 form, are Unsupported", async () => {
        for (const op of ["no_such_op", "list_sessions", "raw_rpc"]) {
            const reply = await Effect.runPromise(answer(op, {}));
            expect(reply.ok ? undefined : reply.error.kind).toBe("Unsupported");
        }
    });

    test("connect reads the runner's format: cbor.2 alone is Unsupported, nothing is dialled", async () => {
        // The runner of protocol 0.15.0 passes a scenario's `format` to `connect`
        expect(runnerProtocol()).toContain('connect: ["url", "transport", "format"]');
        const url = "ws://127.0.0.1:9/rpc";
        const cbor2 = await Effect.runPromise(
            answer("connect", { url, transport: "ws", format: "cbor.2" }),
        );
        expect(cbor2.ok ? undefined : cbor2.error.kind).toBe("Unsupported");
        const json = await Effect.runPromise(
            answer("connect", { url, transport: "ws", format: "json" }),
        );
        expect(json.ok ? undefined : json.error).toMatchObject({
            kind: "Internal",
            message: 'the runner sent a format that is not one: "json"',
        });
    });

    test("hello names the driver and the ops it implements", async () => {
        const reply = await Effect.runPromise(answer("hello", {}));
        expect(reply.ok).toBe(true);
        expect(reply.ok ? reply.result : undefined).toMatchObject({ name: "surrealdb.js" });
        const ops = opNames.filter((op) => !unsupportedOps.includes(op));
        expect(reply.ok ? reply.result : undefined).toMatchObject({ ops });
        expect(ops).toContain("info");
        expect(ops).toContain("fork_session");
        for (const op of unsupportedOps) {
            const refused = await Effect.runPromise(answer(op, {}));
            expect(refused.ok ? undefined : refused.error.kind).toBe("Unsupported");
        }
    });
});

describe("conformance driver: the end of a live query (N21)", () => {
    const closed = (reason: SurrealLiveClosedError["reason"]) =>
        Exit.fail(new SurrealLiveClosedError({ reason, cause: undefined }));

    test("a query the client says was killed is the runner's KILLED", () => {
        expect(endOf(closed("killed"))).toEqual({ _tag: "Event", json: { action: "KILLED" } });
    });

    test("any other end is an error that names it, never KILLED", () => {
        for (const reason of ["disconnected", "overflow", "restart-failed"] as const) {
            const item = endOf(closed(reason));
            expect(item._tag).toBe("Ended");
            expect(
                item._tag === "Ended" && item.error._tag === "DriverFailure" && item.error.info,
            ).toEqual({
                kind: "Internal",
                message: `the live query ended: ${reason}`,
            });
        }
        expect(endOf(Exit.void)._tag).toBe("Ended");
    });
});
