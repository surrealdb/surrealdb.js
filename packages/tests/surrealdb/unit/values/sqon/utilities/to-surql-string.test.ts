/**
 * Ported from 2.x `packages/tests/surrealdb/unit/utilities/to-surql-string.test.ts`, against
 * `@surrealdb/sqon`. 2.x compared with a snapshot file; the text it held is written out here,
 * with a value range's text bound as a string (D35).
 */
import { describe, expect, test } from "bun:test";
import { toSurqlString } from "@surrealdb/sqon";
import { mockValue } from "./mock-value.ts";

describe("toSurqlString()", () => {
    test("writes each value as SurrealQL", () => {
        expect(toSurqlString(mockValue())).toBe(
            '{ "rid": r"⟨some:thing⟩:under_score", "id_looks_like_number": r"⟨some:thing⟩:⟨123⟩", "id_almost_a_number": r"⟨some:thing⟩:⟨1e23⟩", "id_is_a_number": r"⟨some:thing⟩:123", "str_rid": r"⟨some:thing⟩:under_score", "rng_rid": bla:a..z, "range": r"bla:a"..s"z", "range_unbounded": ..s"z", "dec": 3.333333dec, "dur": 1d2h, "geo": { "type": s"GeometryCollection", "geometries": [ { "type": s"Point", "coordinates": [ 1, 2 ] }, { "type": s"MultiPolygon", "coordinates": [ [ [ [ 1, 2 ], [ 3, 4 ], [ 1, 2 ] ], [ [ 5, 6 ], [ 7, 8 ], [ 5, 6 ] ] ] ] }, { "type": s"Polygon", "coordinates": [ [ [ 1, 2 ], [ 3, 4 ], [ 1, 2 ] ], [ [ 5, 6 ], [ 7, 8 ], [ 5, 6 ] ] ] } ] }, "tb": ⟨some super _ cool table⟩, "uuid": u"92b84bde-39c8-4b4b-92f7-626096d6c4d9", "date": d"2024-05-06T17:44:57.085Z", "file": f"my\\\\ bucket:/file/name", "undef": NONE, "null": NULL, "num": 123, "float": 123.456, "true": true, "false": false, "string": s"I am a string" }',
        );
    });
});
