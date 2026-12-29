export class GoogleNewsError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, statusCode?: number, details?: Record<string, any> }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = options.code || 'INTERNAL_ERROR';
    this.statusCode = options.statusCode || 500;
    this.details = options.details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        status: this.statusCode,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export class ValidationError extends GoogleNewsError {
  constructor(message, details) {
    super(message, { code: 'VALIDATION_ERROR', statusCode: 400, details });
  }
}

export class SecurityError extends GoogleNewsError {
  constructor(message, details) {
    super(message, { code: 'SECURITY_ERROR', statusCode: 403, details });
  }
}

export class AuthError extends GoogleNewsError {
  constructor(message = 'Unauthorized') {
    super(message, { code: 'UNAUTHORIZED', statusCode: 401 });
  }
}

export class PaymentRequiredError extends GoogleNewsError {
  constructor(message, details) {
    super(message, { code: 'PAYMENT_REQUIRED', statusCode: 402, details });
  }
}

export class PayloadTooLargeError extends GoogleNewsError {
  constructor(message = 'Request body exceeds maximum allowed size.') {
    super(message, { code: 'PAYLOAD_TOO_LARGE', statusCode: 413 });
  }
}

export class UpstreamError extends GoogleNewsError {
  constructor(message, options = {}) {
    super(message, {
      code: options.code || 'UPSTREAM_ERROR',
      statusCode: options.statusCode || 502,
      details: options.details,
    });
  }
}
