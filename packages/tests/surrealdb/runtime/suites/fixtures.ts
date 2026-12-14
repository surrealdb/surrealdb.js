import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Resolve the installed protocol fixtures on the host, including for the Chromium bundle. */
export function vectorText(file: string): string {
    for (let dir = import.meta.dir; dir !== dirname(dir); dir = dirname(dir)) {
        const path = join(dir, "node_modules", "@surrealdb", "protocol", "spec", "vectors", file);
        if (existsSync(path)) return readFileSync(path, "utf8");
    }
    throw new Error(`Missing protocol fixture ${file}`);
}
