export class ZedwError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ZedwError";
    this.code = code;
  }
}
