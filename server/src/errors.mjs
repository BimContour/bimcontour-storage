// Typed API errors shared by routes and services.
export class ApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(code, message, details) { return new ApiError(400, code, message, details); }
export function notFound(code, message, details) { return new ApiError(404, code, message, details); }
export function conflict(code, message, details) { return new ApiError(409, code, message, details); }
export function unavailable(code, message, details) { return new ApiError(503, code, message, details); }
