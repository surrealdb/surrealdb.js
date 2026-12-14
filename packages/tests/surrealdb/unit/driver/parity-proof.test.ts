/**
 * Tests of `--require-proof`, the check of `bun run v3:parity` that every `done` row cites a
 * proof: a test file, a type-test file, a fault scenario or a conformance scenario.
 */
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
    declaredTitlesOf,
    missingProofs,
    proofPattern,
    readCited,
    requiresProof,
    rowsIn,
    sections,
    templatedTitleOf,
    titlesIn,
    unlisted,
    unproven,
} from "../../../../../scripts/v3-parity.ts";
import { proofEvidence } from "../../../../../scripts/v3-parity-proofs.ts";

const file = (rows: ReadonlyArray<string>) =>
    [
        `## ${sections.export}`,
        "",
        "| 2.x | 3.0 | Lane | Status |",
        "| --- | --- | --- | --- |",
        ...rows,
        "",
    ].join("\n");
const failing = (rows: ReadonlyArray<string>) =>
    unproven(rowsIn(file(rows))).map((problem) => problem.message);

describe("--require-proof, the default", () => {
    test("is on with no flag, and with the flag it once needed", () => {
        expect(requiresProof([])).toBe(true);
        expect(requiresProof(["bun", "scripts/v3-parity.ts"])).toBe(true);
        expect(requiresProof(["bun", "scripts/v3-parity.ts", "--require-proof"])).toBe(true);
        expect(requiresProof(["bun", "scripts/v3-parity.ts", "--write"])).toBe(true);
    });

    test("is off only with --no-require-proof", () => {
        expect(requiresProof(["bun", "scripts/v3-parity.ts", "--no-require-proof"])).toBe(false);
    });
});

describe("--require-proof", () => {
    test("passes a done row that cites a test of each kind", () => {
        expect(
            failing([
                '| `A` | `A`; `unit/a.test.ts`: "does a" | client | done |',
                "| `B` | `B`; `client/b.server.ts` | client | done |",
                "| `C` | `C`; `transport/c.integration.ts` | client | done |",
                "| `D` | `D`; `typecheck/client/d.ts`: `d` | client | done |",
                "| `E` | `E`; `fault/e.ts` | client | done |",
                "| `F` | `F`; `conformance/f.ts` | client | done |",
            ]),
        ).toEqual([]);
    });

    test("fails on a done row that cites no proof, and names it", () => {
        expect(
            failing(["| `Bare` | `Bare`, in `packages/sdk/src/bare.ts` | client | done |"]),
        ).toEqual(["`Bare` is done and cites no proof: name the test that exercises it"]);
    });

    test("reads the 3.0 form only: the name of a 2.x test file is no proof of itself", () => {
        const text = [
            `## ${sections.test}`,
            "",
            "| 2.x | 3.0 | Lane | Status |",
            "| --- | --- | --- | --- |",
            "| `packages/tests/x.test.ts` | ported as a case of the suite | tests | done |",
            "",
        ].join("\n");
        expect(unproven(rowsIn(text)).map((problem) => problem.line)).toEqual([5]);
    });

    test("asks nothing of a todo or a removed row", () => {
        expect(
            failing(["| `T` | | client | todo |", "| `R` | | client | removed: replaced by `S` |"]),
        ).toEqual([]);
    });
});

describe("--require-proof, of what a row cites", () => {
    const files: Readonly<Record<string, string>> = {
        "packages/tests/surrealdb/unit/a.test.ts":
            'test("does a", () => {});\ntest(\'"none" waits\', () => {});',
        "packages/tests/surrealdb/typecheck/b.ts": "export const b = true;",
        "packages/tests/surrealdb/fault/": "",
    };
    const read = (path: string) => files[path];
    const problems = (rows: ReadonlyArray<string>) =>
        missingProofs(rowsIn(file(rows)), read).map((problem) => problem.message);

    test("passes a row whose paths are there and whose titles are in them", () => {
        expect(
            problems([
                '| `A` | `A`; `unit/a.test.ts`: "does a", and "\\"none\\" waits"; `typecheck/b.ts`: `b`; `fault/` | client | done |',
            ]),
        ).toEqual([]);
    });

    test("fails on a cited path that is not there, and on a title no cited file holds", () => {
        expect(
            problems([
                '| `A` | `A`; `unit/gone.test.ts`; `unit/a.test.ts`: "does b" | client | done |',
            ]),
        ).toEqual([
            "`A` cites `unit/gone.test.ts`, which names no one file",
            '`A` quotes "does b", which no file it cites holds',
        ]);
    });

    test("a title may hold backticks; a quote in a code span is not a title", () => {
        expect(
            titlesIn('`kind === "rows"`; `x.test.ts`: "eq writes `a = b`", and "two": `"c"`'),
        ).toEqual(["eq writes `a = b`", "two"]);
    });
});

describe("--require-proof, a title is a declared one", () => {
    const files: Readonly<Record<string, string>> = {
        "packages/tests/surrealdb/unit/c.test.ts": [
            '// The test once named "in a comment" is gone.',
            '/** "in a block comment" too. */',
            'const greeting = "in a value";',
            'testOn(capability)("by a wrapper", () => {});',
            "const on40 = testOn(types40);",
            'on40("by a bound wrapper", () => {});',
            "describe.skipIf(!satisfies(version, \">=3\"))('in a skipped describe', () => {});",
            'const early = "by a name";',
            "test(early, () => {});",
            'const cases = [{ name: "a case of a table", run }];',
        ].join("\n"),
        "packages/tests/surrealdb/typecheck/c.ts":
            "// @ts-expect-error a reason the compiler must give\nconst wrong: string = 1;",
    };
    const read = (path: string) => files[path];
    const problems = (titles: ReadonlyArray<string>) =>
        missingProofs(
            rowsIn(
                file([
                    `| \`C\` | \`C\`; \`unit/c.test.ts\` and \`typecheck/c.ts\`: ${titles.map((t) => `"${t}"`).join(", ")} | client | done |`,
                ]),
            ),
            read,
        ).map((problem) => problem.message);

    test("a title found only in a comment or a value is refused", () => {
        expect(problems(["in a comment", "in a block comment", "in a value"])).toEqual([
            '`C` quotes "in a comment", which no file it cites holds',
            '`C` quotes "in a block comment", which no file it cites holds',
            '`C` quotes "in a value", which no file it cites holds',
        ]);
    });

    test("a part of a title is refused: the quote is the whole title", () => {
        expect(problems(["by a wrap"])).toEqual([
            '`C` quotes "by a wrap", which no file it cites holds',
        ]);
    });

    test("a test's or a describe's title, a case's name and a type test's reason are accepted", () => {
        expect(
            problems([
                "by a wrapper",
                "by a bound wrapper",
                "in a skipped describe",
                "by a name",
                "a case of a table",
                "a reason the compiler must give",
            ]),
        ).toEqual([]);
        expect(
            declaredTitlesOf(files["packages/tests/surrealdb/unit/c.test.ts"] ?? ""),
        ).not.toContain("in a comment");
    });
});

describe("v3/NOT-IN-3.0-ALPHA.md lists every todo row, and nothing else", () => {
    const rows = rowsIn(
        file([
            "| `Open` | | client | todo |",
            "| `Built` | `Built`; `unit/b.test.ts` | client | done |",
            "| `Gone` | | client | removed: by decision 1 |",
        ]),
    );
    const messages = (notIn: string) => unlisted(notIn, rows).map((problem) => problem.message);

    test("passes a file that lists each todo row, beside what waits outside", () => {
        expect(messages("# Not in\n\n- `Open` (client): not built.\n- Check 14 waits.\n")).toEqual(
            [],
        );
    });

    test("fails on a todo row left out, and on a done or removed row listed", () => {
        expect(
            messages("# Not in\n\n- `Built` (client): built.\n- `Gone` (client): gone.\n"),
        ).toEqual([
            "`Open` is todo and v3/NOT-IN-3.0-ALPHA.md does not list it",
            "v3/NOT-IN-3.0-ALPHA.md:3 lists `Built`, which is no todo row",
            "v3/NOT-IN-3.0-ALPHA.md:4 lists `Gone`, which is no todo row",
        ]);
    });

    test("the file in the checkout agrees with v3/PARITY.md", () => {
        const root = resolve(import.meta.dir, "../../../../..");
        const read = (path: string) => readCited(root)(path) ?? "";
        expect(unlisted(read("v3/NOT-IN-3.0-ALPHA.md"), rowsIn(read("v3/PARITY.md")))).toEqual([]);
    });
});

describe("--require-proof, reading a cited path in the checkout", () => {
    const read = readCited(resolve(import.meta.dir, "../../../../.."));

    test("a path is read as written, a directory as empty, and a missing one as nothing", () => {
        expect(read("scripts/v3-parity.ts")).toContain("export const missingProofs");
        expect(read("packages/tests/surrealdb/fault")).toBe("");
        expect(read("packages/tests/surrealdb/unit/gone.test.ts")).toBeUndefined();
    });

    test("a bare file name is the one file of that name, and names nothing when two have it", () => {
        expect(read("parity-proof.test.ts")).toContain("reading a cited path in the checkout");
        expect(read("restore.test.ts")).toBeUndefined();
    });
});

describe("--require-proof, a title a template gives", () => {
    const file = [
        // A template's slot, joined from two pieces so that this file holds no slot of its own.
        'for (const name of ["a bearer key", "a record key"]) {',
        ["    test(`$", "{name} sends what 2.2.2 sends`, async () => {});"].join(""),
        "}",
        'test.each([["eq", eq], ["ne", ne]])("%s writes its value", () => {});',
        'test.each([[1], [2]])("case %d of 100%% is run", () => {});',
        'test("plain", () => {});',
        'const elsewhere = "gt";',
        "const operations = { select: 1, create: 2 };",
        'test.each(Object.keys(operations))("%s: a shorter limit fails it", () => {});',
        'for (const answer of ["sync", "async"]) {',
        [
            "    test(`answers $",
            '{answer === "sync" ? "at once" : "later"} and decodes`, () => {});',
        ].join(""),
        "}",
    ].join("\n");

    test("a template literal's or test.each's title matches what its table or loop gives", () => {
        expect(templatedTitleOf(file, "a bearer key sends what 2.2.2 sends")).toBe(true);
        expect(templatedTitleOf(file, "a record key sends what 2.2.2 sends")).toBe(true);
        expect(templatedTitleOf(file, "eq writes its value")).toBe(true);
        expect(templatedTitleOf(file, "ne writes its value")).toBe(true);
        expect(templatedTitleOf(file, "case 2 of 100% is run")).toBe(true);
        expect(templatedTitleOf(file, "create: a shorter limit fails it")).toBe(true);
        // A literal inside the slot is a value it gives.
        expect(templatedTitleOf(file, "answers at once and decodes")).toBe(true);
        expect(templatedTitleOf(file, "answers later and decodes")).toBe(true);
        // The template as written names the test, every case of it.
        expect(templatedTitleOf(file, "%s writes its value")).toBe(true);
    });

    test("a slot matches no text the file does not write, and test.each's none outside its table", () => {
        expect(templatedTitleOf(file, "an access key sends what 2.2.2 sends")).toBe(false);
        expect(templatedTitleOf(file, "anything writes its value")).toBe(false);
        // The file writes "gt", but not in the table of that test.each.
        expect(templatedTitleOf(file, "gt writes its value")).toBe(false);
        expect(templatedTitleOf(file, "case 3 of 100% is run")).toBe(false);
        expect(templatedTitleOf(file, "case 1 of 1002 is run")).toBe(false);
        expect(templatedTitleOf(file, "update: a shorter limit fails it")).toBe(false);
        expect(templatedTitleOf(file, "answers never and decodes")).toBe(false);
    });

    test("text the template does not give is no match, and a title with no slot is not a template", () => {
        expect(templatedTitleOf(file, "a bearer key sends what 2.2.2 sent")).toBe(false);
        expect(templatedTitleOf(file, " sends what 2.2.2 sends")).toBe(false);
        expect(templatedTitleOf(file, "plain")).toBe(false);
    });
});

describe("the parity control index", () => {
    const entries = rowsIn(
        file([
            "| `Thing` | `unit/test.test.ts`, `typecheck/test.ts` | client | done |",
            "| `Thing`, alternate | `unit/test.test.ts` | client | done |",
        ]),
    );
    const digest = "a".repeat(64);
    const changed = "b".repeat(64);
    const metadata = [
        `parity-proofs\t1\t${"1".repeat(40)}`,
        `file\t1\tpackages/sdk/src/Thing.ts\t${digest}`,
        `file\t2\tpackages/tests/surrealdb/unit/test.test.ts\t${digest}`,
        `file\t3\tpackages/tests/surrealdb/typecheck/test.ts\t${digest}`,
    ];
    const runtime = `proof\t["export","Thing",""]\truntime\toriginal\t1\t${changed}\t1\t2\t2:9:2\treturns the expected result`;
    const types = `proof\t["export","Thing",""]\ttype\tstronger\t1\t${changed}\t1\t3\t3:5:1\tTS2322`;
    const alternate = runtime.replace('"Thing",""', '"Thing","alternate"');
    const fingerprints = new Map([
        ["packages/sdk/src/Thing.ts", digest],
        ["packages/tests/surrealdb/unit/test.test.ts", digest],
        ["packages/tests/surrealdb/typecheck/test.ts", digest],
    ]);
    const read = (...proofs: string[]) =>
        proofEvidence(entries, [...metadata, ...proofs].join("\n"), proofPattern, fingerprints);
    test("refuses an absent or stale source or proof at unchanged row counts", () => {
        const text = [...metadata, runtime, types, alternate].join("\n");
        for (const name of fingerprints.keys()) {
            const changedFiles = new Map(fingerprints);
            changedFiles.delete(name);
            const failures = () => proofEvidence(entries, text, proofPattern, changedFiles);
            expect(failures().map((p) => p.message)).toEqual([expect.stringContaining(name)]);
            changedFiles.set(name, changed);
            expect(failures().map((p) => p.message)).toEqual([expect.stringContaining(name)]);
        }
    });
    test("covers each variant and every required side independently", () => {
        expect(read(runtime, types, alternate)).toEqual([]);
        expect(
            read(runtime, alternate).some((p) => p.message.includes("missing parity proof")),
        ).toBe(true);
        expect(read(runtime, types)).not.toEqual([]);
        expect(read(runtime, types, alternate, alternate)).not.toEqual([]);
    });
    test("rejects a different proof, failure kind, unchanged source or wrong restoration", () => {
        for (const wrong of [
            types.replace("3:5:1", "2:5:1"),
            types.replace("TS2322", "a runtime test"),
            types.replace(changed, digest),
            types.replace("\t1\t3\t", "\t2\t3\t"),
            types.replace("\t3\t3:5:1", "\t2\t2:5:1"),
            types.replace("3:5:1", "3:0:1"),
        ])
            expect(read(runtime, wrong, alternate)).not.toEqual([]);
    });
});
