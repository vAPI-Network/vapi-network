/** Local diagnostics may cross the CLI/MCP boundary. RPC/server errors never retain their original cause. */
export class TasksValidationError extends Error {}

export class TaskOperationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly manifestHash?: `0x${string}`,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TaskOperationError";
  }
}

export class TaskInputError extends TaskOperationError {
  constructor(message: string) {
    super("invalid_input", message);
    this.name = "TaskInputError";
  }
}
