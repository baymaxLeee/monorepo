export class AppError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AppError";
  }
}

export class NotFoundError extends AppError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message, 404, "not_found", details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message: string) {
    super(message, 401, "unauthorized");
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string) {
    super(message, 403, "forbidden");
  }
}

export class RequestError extends AppError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message, 400, "bad_request", details);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = "conflict", details: Record<string, unknown> = {}) {
    super(message, 409, code, details);
  }
}

export class ProviderNotConfiguredError extends AppError {
  constructor(message: string) {
    super(message, 412, "provider_not_configured");
  }
}

export class CapabilityBindingError extends AppError {
  constructor(message: string) {
    super(message, 502, "capability_binding_failed");
  }
}

export class MediaGenerationError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, 502, "media_generation_failed");
    this.cause = cause;
  }
}

export class AgentRunCancelledError extends Error {
  readonly code = "agent_run_cancelled";

  constructor(message = "agent run cancelled") {
    super(message);
    this.name = "AgentRunCancelledError";
  }
}
