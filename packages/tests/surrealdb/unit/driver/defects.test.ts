/**
 * Tests of the register check behind `bun run v3:defects`. It is shown to fail on each kind of
 * problem, and to pass on the register as committed.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check, proofFiles, proofNames, rowsIn } from "../../../../../scripts/v3-defects.ts";

const root = resolve(import.meta.dir, "../../../../..");

const table = (rows: ReadonlyArray<string>) =>
    [
        "| Id | Defect | 2.2.2 | Upstream | Fixed by | Proof | State |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        ...rows,
    ].join("\n");

const messages = (rows: ReadonlyArray<string>, files: ReadonlyArray<string> = []) => {
    const { rows: read, problems } = rowsIn(table(rows));
    return [...problems, ...check(read, (path) => files.includes(path))].map(
        (problem) => problem.message,
    );
};

describe("the check", () => {
    test("passes a fixed row whose proof exists, and rows in progress or planned", () => {
        expect(
            messages(
                [
                    '| D1 | a defect | `sdk/src/a.ts:1` | #1 | 17 | `unit/a.test.ts`: "a test" | fixed |',
                    "| D2 | a defect | `sdk/src/b.ts:2` | | 13 | `unit/a.test.ts`, in part | in progress |",
                    "| D3 | a defect | `sdk/src/c.ts:3` | | 21 | None yet | planned |",
                ],
                ["unit/a.test.ts"],
            ),
        ).toEqual([]);
    });

    test("fails a fixed row whose proof file does not exist", () => {
        expect(
            messages(["| D1 | a defect | `sdk/src/a.ts:1` | | 17 | `unit/gone.test.ts` | fixed |"]),
        ).toEqual(["D1: the proof unit/gone.test.ts does not exist"]);
    });

    test("fails a fixed row that names no proof file", () => {
        expect(
            messages(["| D1 | a defect | `sdk/src/a.ts:1` | | 17 | a test, somewhere | fixed |"]),
        ).toEqual(["D1 is marked fixed and its proof names no file"]);
    });

    test("fails a proof file that does not exist in a row that is not fixed", () => {
        expect(
            messages([
                "| D1 | a defect | `sdk/src/a.ts:1` | | 13 | `unit/gone.test.ts` | in progress |",
            ]),
        ).toEqual(["D1: the proof unit/gone.test.ts does not exist"]);
    });

    test("fails an id that is not of its form or repeats, a state it does not know, and no decision", () => {
        expect(
            messages(
                [
                    "| X1 | a defect | `a.ts:1` | | 17 | None | planned |",
                    "| D2 | a defect | `a.ts:1` | | 17 | None | planned |",
                    "| D2 | a defect | `a.ts:1` | | 17 | None | planned |",
                    "| D3 | a defect | `a.ts:1` | | 17 | None | done |",
                    "| D4 | a defect | `a.ts:1` | | | None | planned |",
                ],
                [],
            ),
        ).toEqual([
            "X1 is not an id of the form D1",
            "D2 is used twice",
            'D3: the state "done" is not one of fixed, in progress, planned',
            "D4: no decision fixes it",
        ]);
    });

    test("fails a row that does not have seven cells", () => {
        expect(messages(["| D1 | a defect | fixed |"])).toEqual(["a row has 3 cells, not 7"]);
    });

    test("reads only the paths of a proof, not the names of its tests", () => {
        expect(
            proofFiles(
                '`packages/tests/surrealdb/unit/a.test.ts`: "a | b", `negativeName`, `v3/target/negative.ts`',
            ),
        ).toEqual(["packages/tests/surrealdb/unit/a.test.ts", "v3/target/negative.ts"]);
    });
});

describe("the names a proof quotes (F44)", () => {
    const files: Record<string, string> = {
        "unit/a.test.ts": 'test("a test that exists", () => {});',
        "unit/b.test.ts": 'test("another", () => {});',
    };
    const named = (proof: string) => {
        const { rows } = rowsIn(
            table([`| D1 | a defect | \`sdk/src/a.ts:1\` | | 17 | ${proof} | fixed |`]),
        );
        return check(
            rows,
            (path) => path in files,
            (path) => files[path] ?? "",
        ).map((problem) => problem.message);
    };

    test("passes a name its file holds", () => {
        expect(named('`unit/a.test.ts`: "a test that exists"')).toEqual([]);
    });

    test("fails a name its file does not hold", () => {
        expect(named('`unit/a.test.ts`: "a test that was renamed"')).toEqual([
            'D1: the proof unit/a.test.ts has no test "a test that was renamed"',
        ]);
    });

    test("reads each name against the file named last before it", () => {
        expect(
            named('`unit/a.test.ts`: "a test that exists"; `unit/b.test.ts`: "a test that exists"'),
        ).toEqual(['D1: the proof unit/b.test.ts has no test "a test that exists"']);
    });

    test("a quote inside backticks is code, not a name", () => {
        expect(
            proofNames('`unit/a.test.ts`: under `startup: "background"`, "a test that exists"'),
        ).toEqual([{ file: "unit/a.test.ts", name: "a test that exists" }]);
    });
});

describe("the register", () => {
    test("has no problem, and every row marked fixed names a proof that exists", () => {
        const { rows, problems } = rowsIn(readFileSync(resolve(root, "v3/DEFECTS.md"), "utf8"));
        expect(problems).toEqual([]);
        expect(
            check(
                rows,
                (path) => existsSync(resolve(root, path)),
                (path) => readFileSync(resolve(root, path), "utf8"),
            ),
        ).toEqual([]);
        expect(rows.length).toBeGreaterThan(0);
    });
});

describe("the trace of the structural decisions", () => {
    const document = (name: string) => readFileSync(resolve(root, "v3", name), "utf8");
    const decisions = Array.from(
        document("DECISIONS.md").matchAll(/^\*\*(\d+)\. /gm),
        (match) => match[1],
    );
    const record =
        document("TRACE.md").split("## The record\n")[1]?.split("## The remediation wave")[0] ?? "";
    const rows = record.split("\n").filter((line) => /^\| (?:\d+ )?\|/.test(line));

    test("every numbered decision has at least one row", () => {
        const seen = new Set(rows.map((line) => line.split("|")[1]?.trim()).filter(Boolean));
        expect(decisions).toHaveLength(38);
        expect([...seen].sort()).toEqual([...decisions].sort());
    });

    test("each runtime obligation names a row in the record", () => {
        const table =
            document("TYPES.md")
                .split("## What types do not prove\n")[1]
                ?.split("## The reviewer")[0] ?? "";
        const names = Array.from(table.matchAll(/^\| (`[^`]+`) \|/gm), (match) => match[1] ?? "");
        expect(names).toHaveLength(22);
        expect(names.filter((name) => !record.includes(name))).toEqual([]);
    });

    test("a trace row has evidence and an explicit current state", () => {
        const missing = rows.filter((line) => {
            const fields = line.split("|");
            return (
                fields.length < 7 ||
                !fields.at(-3)?.trim() ||
                !/^(proved|review|declared)\b/.test(fields.at(-2)?.trim() ?? "")
            );
        });
        expect(missing.map((line) => line.slice(0, 80))).toEqual([]);
    });
});
