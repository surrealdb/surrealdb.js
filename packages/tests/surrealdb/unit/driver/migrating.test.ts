/**
 * Tests of `bun run v3:migrating` (`v3/GOAL.md`, check 12): which lines of `MIGRATING.md` name a
 * part of `v3/PARITY.md`, and what the gate reports.
 */
import { describe, expect, test } from "bun:test";
import { check, gaps, lineNames } from "../../../../../scripts/v3-migrating.ts";

const table = (...rows: ReadonlyArray<string>) =>
    ["| 2.x | 3.0 |", "| --- | --- |", ...rows].join("\n");

describe("a line names a part", () => {
    test("an export by its name, or its name called or with type arguments", () => {
        expect(lineNames("| `RecordId` | Re-exported |", "RecordId")).toBe(true);
        expect(lineNames("| `expr(text)` | an Effect |", "expr")).toBe(true);
        expect(lineNames("| `RecordIdRange` | Re-exported |", "RecordId")).toBe(false);
        expect(lineNames("| RecordId | not a code span |", "RecordId")).toBe(false);
    });

    test("a class by all its members, `Class#*` or `Class.*`", () => {
        expect(lineNames("| `SurrealApi#*` | `db.api()` |", "SurrealApi")).toBe(true);
        expect(lineNames("| `SurrealApi.*` | `db.api()` |", "SurrealApi")).toBe(true);
        expect(lineNames("| `SurrealApi#get` | `api.get` |", "SurrealApi")).toBe(false);
        expect(lineNames("| `SurrealApis#*` | `db.api()` |", "SurrealApi")).toBe(false);
    });

    test("an export of an engine by its whole name, scope and package included", () => {
        const line = "| `@surrealdb/node.createNodeEngines` | `NodeEngine.layer({ storage })` |";
        expect(lineNames(line, "@surrealdb/node.createNodeEngines")).toBe(true);
        expect(lineNames(line, "@surrealdb/wasm.createNodeEngines")).toBe(false);
        // The scope's dot is not read as a class and its member: the package's name and the
        // function's, apart, do not name the export.
        const apart = "| `createNodeEngines` | from `@surrealdb/node` |";
        expect(lineNames(apart, "@surrealdb/node.createNodeEngines")).toBe(false);
    });

    test("a member by its qualified name, or by a later span of a cell it begins", () => {
        expect(lineNames("| `Surreal#connect` | a layer |", "Surreal#connect")).toBe(true);
        expect(
            lineNames("| `DriverOptions.codecs`, `shaped` | codecs |", "DriverOptions.shaped"),
        ).toBe(true);
        expect(
            lineNames(
                "| `LiveSubscription#isManaged`, `#resource` | removed |",
                "LiveSubscription#resource",
            ),
        ).toBe(true);
    });

    test("a member of a builder in the builder table, unless the builder is excepted", () => {
        const line = "| `signal` | every builder but `ManagedLive` | Interruption | `{ signal }` |";
        expect(lineNames(line, "SelectPromise#signal")).toBe(true);
        expect(lineNames(line, "ManagedLivePromise#signal")).toBe(false);
        // The class must be named: a member's name alone is not enough.
        expect(lineNames("| `signal` | Interruption |", "SelectPromise#signal")).toBe(false);
        const records = "| `rows` | the record builders, `Run` | queryRows |";
        expect(lineNames(records, "CreatePromise#rows")).toBe(true);
        expect(lineNames(records, "RunPromise#rows")).toBe(true);
        expect(lineNames(records, "AuthPromise#rows")).toBe(false);
    });

    test("the member of each variant a line names with an ellipsis", () => {
        const line = "| `LiveSubscription#id`, and the same of `Managed…` | handle.id |";
        expect(lineNames(line, "ManagedLiveSubscription#id")).toBe(true);
        expect(lineNames(line, "UnmanagedLiveSubscription#id")).toBe(false);
    });

    test("every field of an option group named whole, only where the line says so", () => {
        expect(
            lineNames("These option groups have no call: `SqlOptions`.", "SqlOptions.atomic"),
        ).toBe(true);
        expect(lineNames("| `SqlOptions` | not yet |", "SqlOptions.atomic")).toBe(false);
    });
});

describe("the gate", () => {
    test("reports a part with no line, and not one with a line", () => {
        const guide = table("| `RecordId` | Re-exported |");
        expect(check(["RecordId", "Table"], guide, new Map())).toEqual([
            { name: "Table", problem: "no-line" },
        ]);
    });

    test("does not read the guide's code blocks", () => {
        const guide = ["```ts", "// `Table`", "```", table()].join("\n");
        expect(check(["Table"], guide, new Map())).toEqual([{ name: "Table", problem: "no-line" }]);
    });

    test("a listed gap passes while it is a gap, and fails once it has a line or no row", () => {
        const open = new Map([["Table", "being built"]]);
        expect(check(["Table"], table(), open)).toEqual([]);
        expect(check(["Table"], table("| `Table` | Re-exported |"), open)).toEqual([
            { name: "Table", problem: "gap-closed" },
        ]);
        expect(check([], table(), open)).toEqual([{ name: "Table", problem: "gap-closed" }]);
    });

    test("every listed gap gives its reason", () => {
        for (const reason of gaps.values()) expect(reason.length).toBeGreaterThan(20);
    });
});
