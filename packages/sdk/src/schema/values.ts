/**
 * Schemas of SurrealDB's values, as `@surrealdb/sqon` gives them.
 *
 * The codec of the wire already gives a value its class: a record id is a `RecordId`, a datetime a
 * `DateTime`. So each schema whose name ends in `Schema` checks that an answer holds a value of
 * that class, and encodes it as it is, for the codec of the wire to write. `RecordIdOf` and
 * `TableOf` check the table too, and give a type that names it. Each schema whose name ends in
 * `FromString` reads the value from its SurrealQL text and writes it back, for text that comes
 * from configuration, a URL or JSON; text that does not parse is refused with the schema's issue.
 *
 * The classes are the core's own, reached through the package's name, so a value decoded here is
 * the class the core exports, whatever entry loaded it.
 */

import {
    DateTime,
    Decimal,
    Duration,
    F16,
    F32,
    FileRef,
    Float,
    Geometry,
    GeometryCollection,
    GeometryLine,
    GeometryMultiLine,
    GeometryMultiPoint,
    GeometryMultiPolygon,
    GeometryPoint,
    GeometryPolygon,
    I8,
    I16,
    I32,
    Range,
    RecordId,
    RecordIdRange,
    StringRecordId,
    Table,
    U8,
    U16,
    U32,
    U64,
    Uuid,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

// ---------------------------------------------------------------------------------------------
// Tables and record ids
// ---------------------------------------------------------------------------------------------

/** Any table. */
export const TableSchema: Schema.instanceOf<Table> = Schema.instanceOf(Table, {
    identifier: "Table",
});

/** A table of this name, typed by it. */
export const TableOf = <const Name extends string>(name: Name): Schema.declare<Table<Name>> =>
    Schema.declare((input): input is Table<Name> => input instanceof Table && input.name === name, {
        identifier: `Table<${name}>`,
    });

/** Any record id. */
export const RecordIdSchema: Schema.instanceOf<RecordId> = Schema.instanceOf(RecordId, {
    identifier: "RecordId",
});

/**
 * A record id of this table, typed by it. A record id of another table is refused, so a link to
 * the wrong table is found where the answer is read.
 */
export const RecordIdOf = <const Name extends string>(
    table: Name,
): Schema.declare<RecordId<Name>> =>
    Schema.declare(
        (input): input is RecordId<Name> => input instanceof RecordId && input.table.name === table,
        { identifier: `RecordId<${table}>` },
    );

/** A record id written as text, `table:id`, which the server parses. */
export const StringRecordIdSchema: Schema.instanceOf<StringRecordId> = Schema.instanceOf(
    StringRecordId,
    {
        identifier: "StringRecordId",
    },
);

/** A range of record ids in one table. */
export const RecordIdRangeSchema: Schema.instanceOf<RecordIdRange> = Schema.instanceOf(
    RecordIdRange,
    { identifier: "RecordIdRange" },
);

// ---------------------------------------------------------------------------------------------
// Times, numbers and ids
// ---------------------------------------------------------------------------------------------

export const DateTimeSchema: Schema.instanceOf<DateTime> = Schema.instanceOf(DateTime, {
    identifier: "DateTime",
});
export const DurationSchema: Schema.instanceOf<Duration> = Schema.instanceOf(Duration, {
    identifier: "Duration",
});
export const DecimalSchema: Schema.instanceOf<Decimal> = Schema.instanceOf(Decimal, {
    identifier: "Decimal",
});
export const UuidSchema: Schema.instanceOf<Uuid> = Schema.instanceOf(Uuid, { identifier: "Uuid" });
export const FileRefSchema: Schema.instanceOf<FileRef> = Schema.instanceOf(FileRef, {
    identifier: "FileRef",
});
export const RangeSchema: Schema.instanceOf<Range<unknown, unknown>> = Schema.instanceOf(Range, {
    identifier: "Range",
});

/**
 * A value read from its text by a constructor that throws when the text does not parse, and
 * written back with `toString`. A throw is the parser's refusal, so it becomes the schema's issue.
 */
const fromString = <A extends { toString(): string }>(
    to: Schema.Codec<A>,
    parse: (text: string) => A,
    what: string,
): Schema.decodeTo<Schema.Codec<A>, Schema.String> =>
    Schema.String.pipe(
        Schema.decodeTo(to, {
            decode: SchemaGetter.transformEffect((text: string, options) =>
                Effect.try({
                    try: () => parse(text),
                    catch: () =>
                        new SchemaIssue.InvalidValue(
                            { message: `not a ${what}: ${JSON.stringify(text)}` },
                            text,
                            options,
                        ),
                }),
            ),
            encode: SchemaGetter.transform((value: A) => value.toString()),
        }),
    );

/** A datetime from its ISO text. */
export const DateTimeFromString = fromString(
    DateTimeSchema,
    (text) => new DateTime(text),
    "datetime",
);
/** A duration from its SurrealQL text, such as `1h30m`. */
export const DurationFromString = fromString(
    DurationSchema,
    (text) => new Duration(text),
    "duration",
);
/** A decimal from its text, without the loss of a float. */
export const DecimalFromString = fromString(DecimalSchema, (text) => new Decimal(text), "decimal");
/** A UUID from its text. */
export const UuidFromString = fromString(UuidSchema, (text) => new Uuid(text), "UUID");

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

export const GeometrySchema: Schema.instanceOf<Geometry> = Schema.instanceOf(Geometry, {
    identifier: "Geometry",
});
export const GeometryPointSchema: Schema.instanceOf<GeometryPoint> = Schema.instanceOf(
    GeometryPoint,
    { identifier: "GeometryPoint" },
);
export const GeometryLineSchema: Schema.instanceOf<GeometryLine> = Schema.instanceOf(GeometryLine, {
    identifier: "GeometryLine",
});
export const GeometryPolygonSchema: Schema.instanceOf<GeometryPolygon> = Schema.instanceOf(
    GeometryPolygon,
    {
        identifier: "GeometryPolygon",
    },
);
export const GeometryMultiPointSchema: Schema.instanceOf<GeometryMultiPoint> = Schema.instanceOf(
    GeometryMultiPoint,
    {
        identifier: "GeometryMultiPoint",
    },
);
export const GeometryMultiLineSchema: Schema.instanceOf<GeometryMultiLine> = Schema.instanceOf(
    GeometryMultiLine,
    {
        identifier: "GeometryMultiLine",
    },
);
export const GeometryMultiPolygonSchema: Schema.instanceOf<GeometryMultiPolygon> =
    Schema.instanceOf(GeometryMultiPolygon, {
        identifier: "GeometryMultiPolygon",
    });
export const GeometryCollectionSchema: Schema.instanceOf<GeometryCollection> = Schema.instanceOf(
    GeometryCollection,
    {
        identifier: "GeometryCollection",
    },
);

// ---------------------------------------------------------------------------------------------
// Explicit floats and sized numbers
// ---------------------------------------------------------------------------------------------

/**
 * Each `FromNumber` schema makes the requested numeric value. The constructor checks
 * any width restriction. A plain Float leaves the number at its original precision.
 */
const numeric = <A extends { readonly value: number | bigint }>(
    Class: abstract new (...args: never) => A,
    make: (value: number) => A,
    what: string,
): readonly [Schema.declare<A>, Schema.decodeTo<Schema.declare<A>, Schema.Number>] => {
    const self = Schema.declare((input): input is A => input instanceof Class, {
        identifier: what,
    });
    const fromNumber = Schema.Number.pipe(
        Schema.decodeTo(self, {
            decode: SchemaGetter.transformEffect((value: number, options) =>
                Effect.try({
                    try: () => make(value),
                    catch: () =>
                        new SchemaIssue.InvalidValue(
                            { message: `${value} does not fit ${what}` },
                            value,
                            options,
                        ),
                }),
            ),
            encode: SchemaGetter.transform((sizedValue: A) => Number(sizedValue.value)),
        }),
    );
    return [self, fromNumber] as const;
};

/** A float with explicit wire kind. Primitive numbers still use Schema.Number. */
export const [FloatSchema, FloatFromNumber] = numeric(Float, (value) => new Float(value), "Float");
export const [I8Schema, I8FromNumber] = numeric(I8, (value) => new I8(value), "I8");
export const [U8Schema, U8FromNumber] = numeric(U8, (value) => new U8(value), "U8");
export const [I16Schema, I16FromNumber] = numeric(I16, (value) => new I16(value), "I16");
export const [U16Schema, U16FromNumber] = numeric(U16, (value) => new U16(value), "U16");
export const [I32Schema, I32FromNumber] = numeric(I32, (value) => new I32(value), "I32");
export const [U32Schema, U32FromNumber] = numeric(U32, (value) => new U32(value), "U32");
export const [U64Schema, U64FromNumber] = numeric(U64, (value) => new U64(value), "U64");
export const [F16Schema, F16FromNumber] = numeric(F16, (value) => new F16(value), "F16");
export const [F32Schema, F32FromNumber] = numeric(F32, (value) => new F32(value), "F32");
