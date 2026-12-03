export type Bounds<T> = { gte?: T; gt?: T; lt?: T; lte?: T };

type Comparable<T, C> = { gte(value: T): C; gt(value: T): C; lt(value: T): C; lte(value: T): C };

export function within<T, C>(field: Comparable<T, C>, bounds: Bounds<T>): C[] {
  return [
    ...(bounds.gte === undefined ? [] : [field.gte(bounds.gte)]),
    ...(bounds.gt === undefined ? [] : [field.gt(bounds.gt)]),
    ...(bounds.lt === undefined ? [] : [field.lt(bounds.lt)]),
    ...(bounds.lte === undefined ? [] : [field.lte(bounds.lte)]),
  ];
}

export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}
