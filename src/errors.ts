/** Thrown when server config or the connection registry is missing or malformed, or a connection key is unknown. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Thrown when the permission gate refuses a tool call against its resolved target. */
export class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

/** Thrown by a `DatabaseAdapter` for connection or execution failures. */
export class AdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterError";
  }
}
