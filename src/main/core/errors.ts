export class AppError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof Error) return new AppError('INTERNAL', error.message || '操作失败');
  return new AppError('INTERNAL', String(error) || '操作失败');
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
