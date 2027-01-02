/**
 * Resources
 */
import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common'
import { Request, Response } from 'express'

/**
 * Dependencies
 */
import { redact, redactText } from '@common/filters/redact-sensitive'
import { Logger } from '@common/services/logger/logger.service'

/**
 * Declaration
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: Error | HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp()
    const request = ctx.getRequest<Request>()
    const response = ctx.getResponse<Response>()

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR

    const requestId = Array.isArray(request.headers['x-request-id']) ? request.headers['x-request-id'][0] : request.headers['x-request-id']

    // Redact everything written to the logs: the message and the stack can quote the URL (unknown route) or the body (malformed JSON)
    const errorMessage = exception instanceof HttpException ? JSON.stringify(redact(exception.getResponse())) : redact(exception.message)
    const stack = exception.stack && redactText(exception.stack)

    // Detailed log for debugging
    this.logger.error(`Error occurred: ${errorMessage}`, stack, 'GlobalExceptionFilter', requestId, status)

    // Separate log for request details
    this.logger.debug(
      `Request details - Method: ${request.method}, Path: ${request.path}, Body: ${JSON.stringify(redact(request.body))}, Query: ${JSON.stringify(redact(request.query))}`,
      'GlobalExceptionFilter',
      requestId
    )

    response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
      message: exception instanceof HttpException ? exception.getResponse()['message'] || exception.message : process.env.NODE_ENV === 'production' ? 'Internal server error' : exception.message
    })
  }
}
