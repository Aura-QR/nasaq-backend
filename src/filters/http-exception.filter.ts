import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: any, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'خطأ داخلي في الخادم';
    // Payload deliberately attached to a thrown HttpException. Only forwarded
    // when the thrower supplied it, so no existing error response changes shape.
    // Used by teacher check-in so a 409 can still carry the existing record.
    let data: unknown;
    // Machine-readable reason, e.g. SCHOOL_EXPIRED, for a client that shows a
    // different screen per case. Same rule as data: only when supplied.
    let code: string | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'object' && exceptionResponse['message']) {
        const messages = exceptionResponse['message'];

        if (Array.isArray(messages)) {
          message = messages[0];
        } else {
          message = messages;
        }

        if (exceptionResponse['data'] !== undefined) {
          data = exceptionResponse['data'];
        }

        if (typeof exceptionResponse['code'] === 'string') {
          code = exceptionResponse['code'];
        }
      } else {
        message = exceptionResponse as string;
      }
    } else if (exception?.code === 11000) {
      // MongoDB duplicate key error — map to 409 Conflict
      status = HttpStatus.CONFLICT;
      message = 'البيانات المُدخلة مكررة — يوجد سجل بنفس المعلومات مسبقاً';
    } else if (exception?.name === 'ValidationError' && exception?.errors) {
      status = HttpStatus.BAD_REQUEST;
      const first = Object.values(exception.errors)[0] as any;
      message = first?.message || 'البيانات المُدخلة غير صحيحة';
    } else if (exception?.name === 'CastError') {
      status = HttpStatus.BAD_REQUEST;
      message = 'صيغة المعرف غير صحيحة';
    } else {
      console.error('[GlobalExceptionFilter] Unhandled exception:', exception);
      message = exception.message || 'خطأ داخلي في الخادم';
    }

    response.status(status).json({
      status: false,
      message: message,
      statusCode: status,
      ...(code !== undefined ? { code } : {}),
      ...(data !== undefined ? { data } : {}),
    });
  }
}