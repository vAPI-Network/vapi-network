/** Whether `error` carries `code`, as Node system errors and vAPI errors do. */
export function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return hasErrorCode(error, "ENOENT");
}

export function isAlreadyExists(error: unknown): error is NodeJS.ErrnoException {
  return hasErrorCode(error, "EEXIST");
}
