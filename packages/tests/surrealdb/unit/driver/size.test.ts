/**
 * Tests of `bun run v3:size` (decision 28): the report has the three programs of check 10, each
 * beside 2.2.2, and the committed `v3/SIZE.md` is such a report.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { programs, report } from "../../../../../scripts/v3-size.ts";

const root = resolve(import.meta.dir, "../../../../..");

describe("decision 28: size is measured", () => {
    test("the programs are the three of check 10, and each has a 2.2.2 counterpart", () => {
        expect(programs.map((program) => program.name)).toEqual([
            "A minimal WebSocket client",
            "The same with a schema",
            "The Promise facade",
        ]);
        for (const program of programs) {
            expect(program.current).toContain("surrealdb");
            expect(program.legacy).toContain('from "@surrealdb/effect"');
        }
    });

    test("the report gives each size in both columns", () => {
        const one = { minified: 2048, gzipped: 1024 };
        const text = report(
            programs.map((program) => ({ program, current: one, legacy: one })),
            { bun: "1.4.5", effect: "4.1.7" },
        );
        expect(text).toContain(
            "| A minimal WebSocket client | 1.0 KiB | 2.0 KiB | 1.0 KiB | 2.0 KiB |",
        );
        expect(text).toContain("Bun 1.4.5");
    });

    test("v3/SIZE.md is a report of the three programs", () => {
        const text = readFileSync(resolve(root, "v3/SIZE.md"), "utf8");
        for (const program of programs) expect(text).toContain(`| ${program.name} |`);
    });
});
