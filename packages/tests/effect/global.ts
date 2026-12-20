import { afterAll, beforeAll } from "bun:test";
import { killServer, spawnServer } from "../surrealdb/integration/__helpers__/surreal";

beforeAll(async () => {
    await spawnServer();
});

afterAll(async () => {
    await killServer();
});
