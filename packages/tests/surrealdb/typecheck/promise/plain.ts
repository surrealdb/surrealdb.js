/**
 * A Promise program that imports nothing but the facade: every value it writes into a call is a
 * plain JavaScript value. A test checks that this file imports no `effect` module, so each line
 * here is a call a caller of the `surrealdb` package can make without importing `effect`.
 * Nothing here runs.
 */

import {
    and,
    type Capability,
    DateTime,
    eq,
    expr,
    RecordId,
    reveal,
    SurrealClient,
    surql,
    Table,
    type Tokens,
} from "@surrealdb/effect/promise";

export async function main() {
    await using db = await SurrealClient.connect("ws://localhost:8000/rpc", {
        namespace: "test",
        database: "test",
        auth: { username: "root", password: "root" },
        reconnect: { attempts: 10, retryDelay: 500, retryDelayMax: 10_000 },
        requestTimeout: 30_000,
    });
    const typed: SurrealClient<Capability.All> = db;

    // ---- Selection and authentication, each with strings.
    await typed.use({ namespace: "test", database: "test" });
    const tokens: Tokens = await db.signin({ username: "root", password: "root" });
    await db.signin({ access: "user", namespace: "test", database: "test", variables: {} });
    await db.signup({ access: "api", key: "a-key" });
    await db.authenticate(reveal(tokens.access));
    if (tokens.refresh !== undefined) {
        await db.refresh({ access: reveal(tokens.access), refresh: reveal(tokens.refresh) });
    }
    await db.revoke({ access: "an.access.token", refresh: "a.refresh.token" });
    await db.invalidate();

    // ---- The other forms of `auth`, and of `reconnect`.
    await using _byToken = await SurrealClient.connect("wss://example.com/rpc", {
        auth: "an.access.token",
        reconnect: false,
    });
    await using _byProvider = await SurrealClient.connect("ws://localhost:8000/rpc", {
        auth: async () => ({ username: "root", password: "root" }),
        reconnect: {
            catch: (failure) => failure._tag === "SurrealConnectError",
            resendPending: true,
        },
    });
    await using _overHttp = await SurrealClient.connect("http://localhost:8000/rpc", {
        auth: () => "an.access.token",
    });

    // ---- Values, queries and expressions.
    const person = new Table("person");
    await db.create(new RecordId("person", "tobie"), {
        content: { name: "Tobie", joined: DateTime.now() },
    });
    await db.select(person);
    const where = await expr(and(eq("name", "Tobie")));
    await db.query(surql`SELECT * FROM person WHERE ${where}`);

    // ---- A live query attached by its id, as a string.
    for await (const event of await db.liveOf("0189d6e3-8eac-703a-9a48-d9faa78b44b9")) {
        event.action;
        break;
    }

    // ---- A second session, with its own selection and credentials.
    await using session = await db.newSession({
        namespace: "test",
        database: "other",
        auth: { username: "root", password: "root" },
    });
    await session.use({ database: "test" });
}
