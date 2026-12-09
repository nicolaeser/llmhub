import type { Formats } from "next-intl";

export const formats = {
  dateTime: {
    short: { day: "numeric", month: "short", year: "numeric" },
    utcDay: { day: "numeric", month: "short", timeZone: "UTC" },
    utcDate: { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" },
    long: { day: "numeric", month: "long", year: "numeric" },
    month: { month: "long", year: "numeric" },
    full: { dateStyle: "full", timeStyle: "short" },
    time: { timeStyle: "medium" },
    dateTime: { dateStyle: "medium", timeStyle: "medium" },
    stamp: { dateStyle: "medium", timeStyle: "short" },
    zoned: {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    },
  },
  number: {
    integer: { maximumFractionDigits: 0 },
    factor: { maximumFractionDigits: 1 },
    percent: { style: "percent", maximumFractionDigits: 1 },
    percentPoints: { style: "unit", unit: "percent", maximumFractionDigits: 0 },
    markup: { style: "percent", signDisplay: "exceptZero", maximumFractionDigits: 2 },
    axis: { notation: "compact", maximumSignificantDigits: 3 },
    compact: { notation: "compact", maximumSignificantDigits: 3 },
    currency: {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    },
    currencyWhole: {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    },
    money: {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
      maximumSignificantDigits: 1,
      roundingPriority: "morePrecision",
    },
    price: {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 8,
    },
  },
  list: {
    enumeration: { type: "conjunction", style: "long" },
    alternatives: { type: "disjunction", style: "long" },
  },
} satisfies Formats;

export type NumberFormatName = keyof typeof formats.number;
