/**
 * Tests of the parity check behind `bun run v3:parity`. It is shown to fail on each kind of
 * problem, and the inventory it reads is shown to hold the parts it says it holds.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
    check,
    exportedNames,
    frozenTree,
    inventory,
    type Part,
    rowsIn,
    sections,
    unexported,
    withMissingRows,
} from "../../../../../scripts/v3-parity.ts";

const root = resolve(import.meta.dir, "../../../../..");

const file = (rows: ReadonlyArray<string>) =>
    [
        `## ${sections.export}`,
        "",
        "| 2.x | 3.0 | Lane | Status |",
        "| --- | --- | --- | --- |",
        ...rows,
        "",
    ].join("\n");
const part = (name: string): Part => ({ kind: "export", name, source: "packages/sdk/src/x.ts" });
const messages = (text: string, parts: ReadonlyArray<Part>) =>
    check(parts, rowsIn(text)).map((problem) => problem.message);

describe("the check", () => {
    test("passes when every part has one row with a lane and a status", () => {
        const text = file([
            "| `Surreal` | `Surreal` | client | todo |",
            "| `Old` | | client | removed: replaced by `New` |",
            "| `Done` | `Done` | client | done |",
        ]);
        expect(messages(text, [part("Surreal"), part("Old"), part("Done")])).toEqual([]);
    });

    test("fails on a part with no row", () => {
        expect(messages(file([]), [part("Surreal")])).toEqual([
            '`Surreal` (packages/sdk/src/x.ts) has no row under "Exports of `surrealdb`"',
        ]);
    });

    test("fails on a row for a part that does not exist, and on a part with two rows", () => {
        const text = file([
            "| `Gone` | | client | todo |",
            "| `A` | | client | todo |",
            "| `A` | | client | done |",
        ]);
        const found = messages(text, [part("A")]);
        expect(found).toContain(
            '`Gone` is not a part of the 2.x SDK under "Exports of `surrealdb`"',
        );
        expect(found).toContain("`A` has a row already, on line 6");
    });

    test("fails on a lane that is not a lane, and a status that is not one of the three", () => {
        const text = file([
            "| `A` | | everyone | todo |",
            "| `B` | | client | removed |",
            "| `C` | | client | later |",
        ]);
        expect(messages(text, [part("A"), part("B"), part("C")])).toEqual([
            '`A` has the lane "everyone", which is not a lane',
            '`B` has the status "removed": write todo, done or removed: <reason>',
            '`C` has the status "later": write todo, done or removed: <reason>',
        ]);
    });

    test("fails on a done row that names no 3.0 form", () => {
        expect(messages(file(["| `A` | | client | done |"]), [part("A")])).toEqual([
            "`A` is done and names no 3.0 form: say what it became",
        ]);
    });

    test("takes a row for each form of a part, and fails on a form with two rows", () => {
        const text = file([
            "| `A` | `A` | client | done |",
            "| `A`, the second form | | client | todo |",
            "| `A`, the second form | | client | todo |",
            "| `Gone`, a form | | client | todo |",
        ]);
        const [, second] = rowsIn(text);
        expect(second?.name).toBe("A");
        expect(second?.variant).toBe("the second form");
        expect(messages(text, [part("A")])).toEqual([
            "`A`, the second form, has a row already, on line 6",
            '`Gone` is not a part of the 2.x SDK under "Exports of `surrealdb`"',
        ]);
    });

    test("reads a pipe written inside a cell", () => {
        const [row] = rowsIn(file(["| `A` | `B \\| C` | client | done |"]));
        expect(row?.form).toBe("`B \\| C`");
        expect(row?.lane).toBe("client");
    });

    test("--write adds the missing rows as todo and keeps the rows there are", () => {
        const text = file(["| `A` | `A` | client | done |"]);
        const written = withMissingRows(text, [part("A"), part("B")]);
        expect(written).toContain("| `A` | `A` | client | done |");
        expect(written).toContain("| `B` | | client | todo |");
        expect(messages(written, [part("A"), part("B")])).toEqual([]);
    });
});

describe("the inventory", () => {
    let parts: ReadonlyArray<Part> = [];
    beforeAll(() => {
        const tree = frozenTree(root);
        try {
            parts = inventory(tree, root);
        } finally {
            rmSync(tree, { recursive: true, force: true });
        }
        // Two programs of the checker over the unpacked 2.x tree take longer than a hook's default.
    }, 60_000);
    const names = (kind: Part["kind"]) =>
        parts.filter((part) => part.kind === kind).map((part) => part.name);

    test("holds the exports, sqon's among them", () => {
        expect(names("export")).toContain("Surreal");
        expect(names("export")).toContain("RecordId");
        expect(names("export")).toContain("surql");
    });

    test("holds each class's own public members, and no private one", () => {
        const members = names("member");
        expect(members).toContain("Surreal#connect");
        expect(members).toContain("SurrealQueryable#select");
        expect(members.some((name) => name.includes("#_") || name.includes("##"))).toBe(false);
    });

    test("holds the exports of the two engines", () => {
        expect(names("engine")).toContain("@surrealdb/node.createNodeEngines");
        expect(names("engine")).toContain("@surrealdb/wasm.createWasmWorkerEngines");
    });

    test("holds the members of the base classes the builders and streams share", () => {
        expect(names("member")).toContain("DispatchedPromise#then");
        expect(names("member")).toContain("StreamView#next");
    });

    test("holds every field of the configuration", () => {
        expect(names("option")).toContain("FetchOptions.credentials");
        expect(names("option")).toContain("ConnectOptions.namespace");
        expect(
            names("option").filter((name) => name.startsWith("ReconnectOptions.")).length,
        ).toBeGreaterThan(0);
    });

    test("holds every test file at 2.2.2: 136 under packages/tests, two in packages/sqon, and two files of type tests", () => {
        expect(names("test")).toHaveLength(140);
        expect(names("test").filter((name) => name.includes("/typecheck/"))).toHaveLength(2);
        expect(names("test").filter((name) => name.startsWith("packages/sqon/"))).toHaveLength(2);
    });

    test("the committed inventory passes", () => {
        const text = readFileSync(resolve(root, "v3/PARITY.md"), "utf8");
        expect(check(parts, rowsIn(text))).toEqual([]);
    });
});

describe("a done row names an export that exists", () => {
    const exported = new Set(["Surreal", "Call", "RecordId"]);
    const problems = (rows: ReadonlyArray<string>) =>
        unexported(rowsIn(file(rows)), exported).map((problem) => problem.message);

    test("passes a form whose first name is exported, or a member of an exported namespace", () => {
        expect(
            problems([
                "| `A` | `Surreal.layer(config)` | client | done |",
                "| `B` | `Call` of `Transport` | client | done |",
                "| `RecordId` | re-exported from `@surrealdb/sqon` | values | done |",
            ]),
        ).toEqual([]);
    });

    test("fails a form whose first name no entry exports", () => {
        expect(problems(["| `A` | `Surrealx.layer(config)` | client | done |"])).toEqual([
            "`A` is done and names `Surrealx`, which no 3.0 entry exports",
        ]);
    });

    test("fails a re-exported row whose own name is not exported", () => {
        expect(
            problems(["| `Gone` | re-exported from `@surrealdb/sqon` | values | done |"]),
        ).toEqual(["`Gone` is done and names `Gone`, which no 3.0 entry exports"]);
    });

    test("reads no row that is not done, and no name of Effect's or a path", () => {
        expect(
            problems([
                "| `A` | `Missing` | client | todo |",
                "| `B` | an `Effect` of `Missing` | client | done |",
                "| `C` | `src/Missing.ts`, `queryRows` | client | done |",
            ]),
        ).toEqual([]);
    });

    test("the committed inventory names only exports the built entries have", () => {
        const text = readFileSync(resolve(root, "v3/PARITY.md"), "utf8");
        expect(unexported(rowsIn(text), exportedNames(root))).toEqual([]);
    });
});
