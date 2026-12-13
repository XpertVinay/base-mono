import { Request, Response, NextFunction } from 'express';
import { logger } from '../infrastructure/logger.js';
import {
  AppError,
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  ValidationError,
  BadGatewayError
} from '../domain/errors.js';

export {
  AppError,
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  ValidationError,
  BadGatewayError
};

export function errorHandlerMiddleware(
  err: any,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const correlationId =
    req.context?.correlationId ||
    (req.header('x-request-id') as string) ||
    (req.header('x-correlation-id') as string) ||
    `req-${Date.now()}`;
  const isDev = process.env.NODE_ENV !== 'production';
  const serviceName = process.env.SERVICE_NAME || 'microservice';

  if (err instanceof AppError) {
    logger.warn(`AppError: ${err.message}`, {
      code: err.code,
      statusCode: err.statusCode,
      correlationId
    });

    res.status(err.statusCode).json({
      status: false,
      message: err.message,
      data: null,
      errors: [
        {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {})
        }
      ],
      meta_data: {
        requestId: correlationId,
        timestamp: new Date().toISOString(),
        pagination: null,
        further_steps: ['Verify request parameters or permissions'],
        ...(isDev
          ? {
              debug: {
                service: serviceName,
                env: process.env.NODE_ENV || 'development',
                code: err.code
              }
            }
          : {})
      }
    });
    return;
  }

  if (err.name === 'ZodError') {
    const errorList = (err.errors || []).map((e: any) => ({
      code: 'VALIDATION_ERROR',
      field: Array.isArray(e.path) ? e.path.join('.') : String(e.path),
      message: e.message
    }));

    res.status(400).json({
      status: false,
      message: 'Validation error: invalid request input',
      data: null,
      errors: errorList,
      meta_data: {
        requestId: correlationId,
        timestamp: new Date().toISOString(),
        pagination: null,
        further_steps: ['Check request payload schema in /api-docs'],
        ...(isDev
          ? {
              debug: {
                service: serviceName,
                env: process.env.NODE_ENV || 'development'
              }
            }
          : {})
      }
    });
    return;
  }

  if (err?.code === '22021' || err?.code === '22P02') {
    res.status(400).json({
      status: false,
      message: 'Validation error: malformed input syntax or unsupported byte sequence',
      data: null,
      errors: [
        {
          code: 'VALIDATION_ERROR',
          message: 'Input contains invalid characters or malformed identifier format'
        }
      ],
      meta_data: {
        requestId: correlationId,
        timestamp: new Date().toISOString(),
        pagination: null,
        further_steps: ['Verify path and payload characters']
      }
    });
    return;
  }

  logger.error('Unhandled internal server error', err, { correlationId });

  res.status(500).json({
    status: false,
    message:
      process.env.NODE_ENV === 'production'
        ? 'An unexpected internal error occurred'
        : err.message || 'Internal Server Error',
    data: null,
    errors: [
      {
        code: 'INTERNAL_SERVER_ERROR',
        message:
          process.env.NODE_ENV === 'production'
            ? 'An unexpected internal error occurred'
            : err.message || 'Internal Server Error'
      }
    ],
    meta_data: {
      requestId: correlationId,
      timestamp: new Date().toISOString(),
      pagination: null,
      further_steps: [`Retry operation or inspect ${serviceName} logs`],
      ...(isDev
        ? {
            debug: {
              service: serviceName,
              env: process.env.NODE_ENV || 'development',
              stack: err.stack
            }
          }
        : {})
    }
  });
}
