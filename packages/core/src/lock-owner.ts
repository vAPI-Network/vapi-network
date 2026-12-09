export function lockOwnerPid(owner: string): number | undefined {
  try {
    const value: unknown = JSON.parse(owner);
    if (typeof value !== "object" || value === null) return undefined;
    const pid = Reflect.get(value, "pid");
    return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}
