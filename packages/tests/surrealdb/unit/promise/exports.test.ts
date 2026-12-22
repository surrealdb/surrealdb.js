/**
 * What the facade's entry exports, which is what the `surrealdb` package exports: every value of
 * the data model and every value of the core a Promise program writes into a call, each the
 * core's own, and none that only an Effect program runs. A Promise program written against it
 * imports no `effect` module.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as Core from "@surrealdb/effect";
import * as Facade from "@surrealdb/effect/promise";
import * as Sqon from "@surrealdb/sqon";

/**
 * The core's values the facade does not export: each is run only by an Effect program, takes an
 * Effect value, or is a part of the client a caller does not write into a call. A value the core
 * adds is exported by the facade, or named here.
 */
const effectOnly = new Set([
    "Auth",
    "HttpQueryBudget",
    "HttpTransport",
    "MAXIMUM_VERSION",
    "MINIMUM_VERSION",
    "Surreal",
    "SurrealTransport",
    "TRACE_KINDS",
    "Transport",
    "WebSocketTransport",
    "dedupeTrace",
    "inTransactionScope",
    "isTransactionHandle",
    "isVersionSupported",
    "joinTraces",
    "mergeTraces",
    "protocolReasons",
    "queryParams",
    "readServerError",
    "readTrace",
    "rpcMethods",
    "serverFeatures",
    "traceKindsOf",
    "usageReasons",
    "versionSupports",
]);

/**
 * The facade's own values, which the core does not export, exports as an Effect, or exports as a
 * brand whose constructor takes a `Redacted`: the facade's tokens are its own `Secret`s.
 */
const facadeOwn = new Set([
    "AccessToken",
    "RefreshToken",
    "Secret",
    "SurrealClient",
    "connect",
    "expr",
    "reveal",
]);

const facade: Record<string, unknown> = Facade;
const core: Record<string, unknown> = Core;

describe("the facade's exports", () => {
    test("every value of the data model, as the core exports it", () => {
        const missing = Object.keys(Sqon).filter((name) => facade[name] !== core[name]);
        expect(missing).toEqual([]);
    });

    test("every other value of the core, but those only an Effect program runs", () => {
        const missing = Object.keys(Core).filter(
            (name) => !effectOnly.has(name) && !facadeOwn.has(name) && facade[name] !== core[name],
        );
        expect(missing).toEqual([]);
    });

    test("none of the values only an Effect program runs", () => {
        expect(Object.keys(Facade).filter((name) => effectOnly.has(name))).toEqual([]);
    });

    test("no value that is not the core's but its own", () => {
        const foreign = Object.keys(Facade).filter(
            (name) => !(name in core) && !facadeOwn.has(name),
        );
        expect(foreign).toEqual([]);
    });
});

test("a Promise program written against the facade imports no effect module", () => {
    const program = readFileSync(
        new URL("../../typecheck/promise/plain.ts", import.meta.url),
        "utf8",
    );
    const sources = [...program.matchAll(/from\s+["']([^"']+)["']/g)].map((found) => found[1]);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.filter((source) => source !== "@surrealdb/effect/promise")).toEqual([]);
});
