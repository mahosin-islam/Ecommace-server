import { Request, Response, NextFunction } from 'express';
import { AnyZodObject } from 'zod';

/**
 * Validates req.body or req.params with a Zod schema and replaces it with the parsed value.
 * ZodErrors are forwarded to the global error handler (VALIDATION_ERROR envelope).
 * Query strings should be parsed in the controller because req.query is read-only in Express 5.
 */
export function validate(schema: AnyZodObject, part: 'body' | 'params' = 'body') {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req[part]);
    if (!result.success) {
      return next(result.error);
    }
    req[part] = result.data;
    next();
  };
}
