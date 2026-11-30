import { afterEach, describe, expect, test } from "bun:test";
import { RecordId, type Surreal, Table, Uuid } from "surrealdb";
import { connectFake } from "./__helpers__/mock-engine";

let opened: Surreal | undefined;

afterEach(async () => {
    await opened?.close();
    opened = undefined;
});

describe("operation", () => {
    test("every builder names the operation it performs", async () => {
        const { db } = await connectFake();
        opened = db;
        const person = new Table("person");
        const id = new RecordId("person", 1);

        const builders: [unknown, string][] = [
            [db.query("RETURN 1"), "query"],
            [db.gql("{ person { id } }"), "gql"],
            [db.select(person), "select"],
            [db.create(id), "create"],
            [db.insert(person, [{}]), "insert"],
            [db.update(id), "update"],
            [db.upsert(id), "upsert"],
            [db.delete(id), "delete"],
            [db.relate(id, new Table("likes"), id), "relate"],
            [db.run("fn::x"), "run"],
            [db.auth(), "auth"],
            [db.api().get("/x"), "api"],
            [db.live(person), "live"],
            [db.liveOf(new Uuid("018f0d5a-4d1c-7f1a-9c3e-1d2b3c4d5e6f")), "live"],
            [db.import("RETURN 1;"), "import"],
            [db.export(), "export"],
            [db.exportModel("m", "1.0.0"), "exportModel"],
        ];

        for (const [builder, operation] of builders) {
            expect((builder as { operation: string }).operation).toBe(operation);
        }
    });
});
