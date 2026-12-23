/**
 * The public surface of `@surrealdb/sqon`, pinned by types. Nothing here runs.
 *
 * `v3/PARITY.md` has a row for every export of 2.2.2. Each value export of the package is named
 * below, and the set of names must equal the set the package exports: an export removed, renamed
 * or added fails `v3:types`, so none changes silently. Each type export is imported, so a removed
 * one fails too, and the ones a caller fills in or reads, the options of each codec among them,
 * are pinned to their exact shape.
 */
import type * as Sqon from "../../../../sqon/src/index.ts";
import type {
    Bound,
    BoundExcluded,
    BoundIncluded,
    CborCodec,
    CborCodecOptions,
    CodecOptions,
    Column,
    DateTime,
    Decimal,
    DynamicDecoder,
    DynamicEncoder,
    FlatBufferCodec,
    Float,
    IntervalParts,
    JsonCodec,
    Jsonify,
    Kind,
    RecordId,
    RecordIdRange,
    ShapedCodec,
    ShapedCodecOptions,
    SizedNumberKind,
    Table,
    TextCodec,
    TextCodecOptions,
    TimestampTuple,
    U8,
    U64,
    Uuid,
    ValueCodec,
} from "../../../../sqon/src/index.ts";

/** True when the two types are the same type, not only assignable both ways */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

/** Compiles only when given `true` */
function holds<_Claim extends true>(): void {}

/** Every value the package exports, by name */
type ValueExports =
    | "BLOCK_THRESHOLD"
    | "BigDecimal"
    | "BlockReader"
    | "BoundExcluded"
    | "BoundIncluded"
    | "ByteReader"
    | "CborCodec"
    | "Columns"
    | "DateTime"
    | "Decimal"
    | "Duration"
    | "F16"
    | "F32"
    | "FileRef"
    | "FlatBufferCodec"
    | "Float"
    | "Future"
    | "Geometry"
    | "GeometryCollection"
    | "GeometryLine"
    | "GeometryMultiLine"
    | "GeometryMultiPoint"
    | "GeometryMultiPolygon"
    | "GeometryPoint"
    | "GeometryPolygon"
    | "I16"
    | "I32"
    | "I8"
    | "Interval"
    | "InvalidDateError"
    | "InvalidDecimalError"
    | "InvalidDurationError"
    | "InvalidNumberError"
    | "InvalidRecordIdError"
    | "InvalidRegexError"
    | "InvalidTableError"
    | "JsonCodec"
    | "Kind"
    | "MAX_COLUMNS"
    | "MAX_DEPTH"
    | "MAX_FIXED"
    | "MAX_SHAPES"
    | "MAY_BE_ABSENT"
    | "MAY_BE_NULL"
    | "NO_SLOT"
    | "PlainDate"
    | "PlainTime"
    | "Range"
    | "RecordId"
    | "RecordIdRange"
    | "Regex"
    | "SHAPED_TAG"
    | "SHAPED_VERSION"
    | "Shape"
    | "ShapedBlock"
    | "ShapedCodec"
    | "ShapedFrameError"
    | "SizedNumber"
    | "Slices"
    | "SqonError"
    | "StringRecordId"
    | "Table"
    | "TextCodec"
    | "TextParseError"
    | "Timestamp"
    | "U16"
    | "U32"
    | "U64"
    | "U8"
    | "UnsupportedValueError"
    | "Uuid"
    | "Value"
    | "WireValueError"
    | "decodeRow"
    | "deriveShape"
    | "equals"
    | "escapeIdPart"
    | "escapeIdent"
    | "escapeNumber"
    | "escapeRangeBound"
    | "jsonOnlyWireRejections"
    | "jsonify"
    | "kindOf"
    | "toSurqlString"
    | "toSurrealqlString"
    | "wireRejections"
    | "writeBlock"
    | "writeRow";

export function valueExports(): void {
    holds<Equals<keyof typeof Sqon, ValueExports>>();
}

export function errors(): void {
    // Every error of the package is a `SqonError`, so one `instanceof` catches them all
    type Errors =
        | Sqon.InvalidDateError
        | Sqon.InvalidDecimalError
        | Sqon.InvalidDurationError
        | Sqon.InvalidNumberError
        | Sqon.InvalidRecordIdError
        | Sqon.InvalidRegexError
        | Sqon.InvalidTableError
        | Sqon.ShapedFrameError
        | Sqon.TextParseError
        | Sqon.UnsupportedValueError
        | Sqon.WireValueError;
    holds<Errors extends Sqon.SqonError ? true : false>();
    holds<Sqon.SqonError extends Error ? true : false>();
    holds<Sqon.WireValueError extends Sqon.UnsupportedValueError ? true : false>();
}

export function codecOptions(): void {
    type Visitor = ((value: unknown) => unknown) | undefined;

    holds<
        Equals<
            Required<CodecOptions>,
            {
                useNativeDates: boolean;
                valueEncodeVisitor: (value: unknown) => unknown;
                valueDecodeVisitor: (value: unknown) => unknown;
            }
        >
    >();
    holds<
        Equals<keyof CborCodecOptions, keyof CodecOptions | "version" | "preserveIntegralFloats">
    >();
    holds<Equals<CborCodecOptions["preserveIntegralFloats"], boolean | undefined>>();
    holds<Equals<CborCodecOptions["version"], 1 | 2 | undefined>>();
    holds<Equals<CborCodecOptions["valueEncodeVisitor"], Visitor>>();
    holds<Equals<CborCodecOptions["valueDecodeVisitor"], Visitor>>();
    holds<Equals<CborCodecOptions["useNativeDates"], boolean | undefined>>();
    holds<Equals<ShapedCodecOptions["useNativeDates"], boolean | undefined>>();
    holds<Equals<ShapedCodecOptions["valueEncodeVisitor"], Visitor>>();
    holds<Equals<ShapedCodecOptions["valueDecodeVisitor"], Visitor>>();
    // A shaped codec speaks cbor.2, so it takes no version
    holds<
        Equals<
            keyof ShapedCodecOptions,
            keyof CodecOptions | "blockThreshold" | "preserveIntegralFloats"
        >
    >();
    holds<Equals<ShapedCodecOptions["blockThreshold"], number | undefined>>();
    holds<Equals<keyof TextCodecOptions, "useNativeDates">>();
    holds<Equals<TextCodecOptions["useNativeDates"], boolean | undefined>>();

    // Every option may be left out
    const none: [CodecOptions, CborCodecOptions, ShapedCodecOptions, TextCodecOptions] = [
        {},
        {},
        {},
        {},
    ];
    void none;
}

export function wrongOptions(): void {
    // @ts-expect-error there is no cbor.3
    const version: CborCodecOptions = { version: 3 };
    // @ts-expect-error a shaped codec speaks cbor.2 and takes no version
    const shaped: ShapedCodecOptions = { version: 2 };
    // @ts-expect-error the text codec has no visitor
    const text: TextCodecOptions = { valueDecodeVisitor: (value: unknown) => value };
    void [version, shaped, text];
}

export function codecs(): void {
    // A binary codec gives bytes; JSON gives the tree of values `JSON.stringify` writes
    holds<CborCodec extends ValueCodec<Uint8Array> ? true : false>();
    holds<ShapedCodec extends ValueCodec<Uint8Array> ? true : false>();
    holds<FlatBufferCodec extends ValueCodec<Uint8Array> ? true : false>();
    holds<JsonCodec extends ValueCodec<unknown> ? true : false>();
    holds<Equals<ValueCodec, ValueCodec<Uint8Array>>>();
    holds<Equals<ReturnType<TextCodec["encode"]>, string>>();
}

export function valueShapes(): void {
    holds<
        Equals<SizedNumberKind, "i8" | "u8" | "i16" | "u16" | "i32" | "u32" | "u64" | "f16" | "f32">
    >();
    holds<Equals<Sqon.SizedNumber["kind"], SizedNumberKind>>();
    holds<Equals<U8["kind"], "u8">>();
    holds<Equals<U64["kind"], "u64">>();
    holds<Equals<TimestampTuple, [seconds: number | bigint, nanoseconds: number | bigint]>>();
    holds<Equals<IntervalParts, { months?: number; days?: number; micros?: number | bigint }>>();
    holds<Equals<Bound<string>, BoundIncluded<string> | BoundExcluded<string> | undefined>>();
}

export function jsonified(): void {
    // What `jsonify` gives for each kind of value, as its type says
    holds<Equals<Jsonify<Float>, number>>();
    holds<Equals<Jsonify<U64>, string>>();
    holds<Equals<Jsonify<U8>, number>>();
    holds<Equals<Jsonify<DateTime>, string>>();
    holds<Equals<Jsonify<Decimal>, string>>();
    holds<Equals<Jsonify<Uuid>, string>>();
    holds<Equals<Jsonify<Date>, string>>();
    holds<Equals<Jsonify<RecordId<"person">>, `person:${string}`>>();
    holds<Equals<Jsonify<RecordIdRange<"person">>, `person:${string}..${string}`>>();
    holds<Equals<Jsonify<Table<"person">>, "person">>();
    holds<Equals<Jsonify<undefined>, undefined>>();
    holds<
        Equals<
            Jsonify<{ id: RecordId<"person">; at: DateTime; n: number }>,
            { id: `person:${string}`; at: string; n: number }
        >
    >();
    holds<Equals<Jsonify<[U64, Decimal]>, [string, string]>>();
    holds<Equals<Jsonify<readonly DateTime[]>, readonly string[]>>();
    holds<Equals<Jsonify<unknown>, unknown>>();
    holds<Equals<Jsonify<null>, null>>();
    holds<Equals<Jsonify<string & { readonly brand: "id" }>, string & { readonly brand: "id" }>>();
    holds<Equals<Jsonify<{ data: Uint8Array }>, { data: Uint8Array }>>();
    holds<Equals<Jsonify<{ run: (n: number) => string }>, { run: (n: number) => string }>>();
    holds<Equals<Jsonify<Map<string, Decimal>>, Map<string, string>>>();
}

/** An interface converts as the type alias of the same shape does. */
export function jsonifiedInterfaces(): void {
    interface Person {
        id: RecordId<"person">;
        born: DateTime;
        name: string;
    }
    type PersonAlias = {
        id: RecordId<"person">;
        born: DateTime;
        name: string;
    };
    holds<Equals<Jsonify<Person>, { id: `person:${string}`; born: string; name: string }>>();
    holds<Equals<Jsonify<Person>, Jsonify<PersonAlias>>>();

    interface Team {
        lead: Person;
        members: Person[];
        founded?: DateTime;
        readonly budget: Decimal;
    }
    type TeamAlias = {
        lead: PersonAlias;
        members: PersonAlias[];
        founded?: DateTime;
        readonly budget: Decimal;
    };
    type JsonPerson = { id: `person:${string}`; born: string; name: string };
    holds<
        Equals<
            Jsonify<Team>,
            {
                lead: JsonPerson;
                members: JsonPerson[];
                founded?: string;
                readonly budget: string;
            }
        >
    >();
    holds<Equals<Jsonify<Team>, Jsonify<TeamAlias>>>();
    holds<Equals<Jsonify<Person[]>, JsonPerson[]>>();
    holds<Equals<Jsonify<[Person, Team]>, [JsonPerson, Jsonify<TeamAlias>]>>();

    // A field named like a member of a value class does not make the object that class
    interface Reading {
        value: DateTime;
        buffer: Decimal;
    }
    holds<Equals<Jsonify<Reading>, { value: string; buffer: string }>>();
}

export function shapedParts(): void {
    holds<Equals<DynamicDecoder, (bytes: Uint8Array) => unknown>>();
    holds<Equals<DynamicEncoder, (value: unknown) => Uint8Array>>();
    holds<
        Equals<
            Column,
            {
                name: string;
                kind: Kind;
                element: Kind | undefined;
                flags: number;
                presence: number;
                slot: number;
                table: string;
                children: number;
                rest: number;
            }
        >
    >();
}
