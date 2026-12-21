import { onTestFinished, spyOn } from "bun:test";

export function spyDuringTest<T extends object, K extends keyof T>(object: T, method: K) {
  const spy = spyOn(object, method);
  onTestFinished(() => spy.mockRestore());
  return spy;
}
