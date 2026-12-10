const ELLIPSIS = "…";

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function cutText(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 0) return "";
  const end = isHighSurrogate(value.charCodeAt(max - 1)) ? max - 1 : max;
  return value.slice(0, end);
}

export function cutTextWithEllipsis(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${cutText(value, max - ELLIPSIS.length)}${ELLIPSIS}`;
}
