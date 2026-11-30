/**
 * Puts a built `effect-surrealkit` into this fixture's `node_modules`, where `tsc` finds its content
 * mapper and Bun its loader. Its JavaScript is not published, so the package is built from its tag
 * (surrealkit `v1.0.0-rc.2`, `packages/effect-surrealkit`) and handed here by its directory:
 *
 *     bun packages/tests/surrealdb/mapper/install.ts <surrealkit>/packages/effect-surrealkit
 *
 * Only `package.json`, `dist` and `LICENSE` are copied, not linked: the package's own
 * `node_modules` stays behind, so its `effect` is the workspace's one copy and its `surrealdb` is the
 * workspace's 3.0 package. No lockfile changes.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const source = process.argv[2];
if (source === undefined) {
    console.error("usage: bun install.ts <directory of a built effect-surrealkit>");
    process.exit(1);
}
if (!existsSync(join(source, "dist", "mapper-server.js"))) {
    console.error(`${source} has no dist/mapper-server.js: build effect-surrealkit first`);
    process.exit(1);
}
const manifest: unknown = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("name" in manifest) ||
    manifest.name !== "effect-surrealkit"
) {
    console.error(`${source} is not effect-surrealkit`);
    process.exit(1);
}

const target = join(import.meta.dir, "node_modules", "effect-surrealkit");
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const entry of ["package.json", "dist", "LICENSE"]) {
    cpSync(join(source, entry), join(target, entry), { recursive: true });
}
console.log(`effect-surrealkit installed in ${target}`);
