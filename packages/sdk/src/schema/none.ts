/**
 * `NoneAsAbsent`: a field that the server may send as NONE, read as a field that is absent.
 *
 * NONE, NULL and an absent key stay distinct on the wire (decision 26). A record read from the
 * server can hold a field whose value is NONE, which the codec gives as `undefined`, while an
 * application's type usually says only that the field may be missing. `NoneAsAbsent` bridges the
 * two for one field: on decoding, NONE becomes an absent key; NULL stays NULL, so a schema that
 * allows NULL says so; and on encoding, an absent key stays absent and is never sent as NONE.
 *
 * ```ts
 * const Person = Schema.Struct({ name: Schema.String, nickname: NoneAsAbsent(Schema.String) });
 * // { name: "ada", nickname: undefined } decodes to { name: "ada" }
 * ```
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

/** The schema of a field that may be NONE on the wire and is absent in the application. */
export interface NoneAsAbsent<S extends Schema.Top>
    extends Schema.decodeTo<Schema.optionalKey<Schema.toType<S>>, Schema.optional<S>> {}

export const NoneAsAbsent = <S extends Schema.Top>(schema: S): NoneAsAbsent<S> =>
    Schema.optional(schema).pipe(
        Schema.decodeTo(Schema.optionalKey(Schema.toType(schema)), {
            decode: SchemaGetter.transformOptional(
                Option.filter((value): value is S["Type"] => value !== undefined),
            ),
            encode: SchemaGetter.transformOptional((value) => value),
        }),
    );
