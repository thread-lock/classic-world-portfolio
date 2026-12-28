/** 클라이언트(월드 서버)에 그대로 돌려줄 수 있는 업무 오류. */
export class AppError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string) => new AppError(409, code);
export const badRequest = (code: string) => new AppError(400, code);
