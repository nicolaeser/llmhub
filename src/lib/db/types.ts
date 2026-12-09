import type { CodecTypes, FieldInputTypes, FieldOutputTypes, Models } from "@/generated/prisma/contract";
import type { FunctionCondition } from "@prisma/orm-postgres/orm-client";
import type { AnyExpression } from "@prisma/orm-postgres/relational-core/ast";
import type { Scalars, Shape } from "@prisma/orm-postgres/family-contract/types";
import type { ResultType } from "@prisma/orm-postgres/components/runtime";

export type { Models, ResultType, Scalars, Shape };
export type ModelName = keyof FieldOutputTypes["public"] & string;
export type Row<M extends ModelName> = { [K in keyof FieldOutputTypes["public"][M]]: FieldOutputTypes["public"][M][K] };
export type RowInput<M extends ModelName> = { [K in keyof FieldInputTypes["public"][M]]: FieldInputTypes["public"][M][K] };
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type Condition = AnyExpression | FunctionCondition<CodecTypes>;
