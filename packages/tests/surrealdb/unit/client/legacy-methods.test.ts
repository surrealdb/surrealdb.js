import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import * as Client from "@surrealdb/effect";
import { frozen } from "../../../../../scripts/v3-parity.ts";

describe("the RPC methods are those 2.2.2 sends", () => {
    test("every method the 2.x engines name, and each SQL dialect, is in rpcMethods", () => {
        // The 2.x source is gone from the checkout: it is read from git, at the last commit
        // that had it.
        const root = resolve(import.meta.dir, "../../../../..");
        const read = (path: string) => {
            const shown = Bun.spawnSync(["git", "show", `${frozen}:packages/sdk/src/${path}`], {
                cwd: root,
            });
            if (shown.exitCode !== 0) throw new Error(shown.stderr.toString());
            return shown.stdout.toString();
        };
        const listed = Bun.spawnSync(
            ["git", "ls-tree", "--name-only", `${frozen}:packages/sdk/src/engine`],
            { cwd: root },
        );
        const named = new Set<string>();
        for (const file of listed.stdout.toString().split("\n").filter(Boolean)) {
            const text = read(`engine/${file}`);
            for (const match of text.matchAll(
                /method: "([a-z_]+)"|dispatchQuery<T>\("([a-z_]+)"/g,
            )) {
                named.add(match[1] ?? match[2] ?? "");
            }
        }
        const dialects = /export type SqlDialect = ([^;]+);/.exec(read("types/sql.ts"))?.[1];
        for (const dialect of dialects?.matchAll(/"([a-z]+)"/g) ?? []) named.add(dialect[1] ?? "");
        expect(named.size).toBeGreaterThan(20);
        const known: ReadonlyArray<string> = Client.rpcMethods;
        expect([...named].filter((method) => !known.includes(method))).toEqual([]);
    });
});
