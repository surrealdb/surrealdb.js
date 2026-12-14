// Two separate builds must recognize each other's values, without accepting their copies.
import assert from "node:assert/strict";
import { CborCodec, Float, jsonify, toSurqlString } from "../../../../sdk/dist/index.mjs";
import { Float as SqonFloat } from "../../../../sqon/dist/sqon.mjs";

const { test } = await import(process.versions.bun ? "bun:test" : "node:test");

test("a genuine Float from another bundle retains its value", () => {
    assert.notEqual(SqonFloat, Float);
    const foreign = new SqonFloat(2);
    assert.ok(foreign instanceof Float);
    assert.ok(new Float(2) instanceof SqonFloat);
    assert.ok(!({ ...foreign } instanceof Float));
    assert.equal(toSurqlString(foreign), "2f");
    assert.equal(jsonify(foreign), 2);
    assert.deepEqual(new CborCodec({ version: 2 }).encode(foreign), Uint8Array.of(0xf9, 0x40, 0));
});
