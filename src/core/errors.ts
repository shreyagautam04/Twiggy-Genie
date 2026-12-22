/** A business-rule failure. Surfaces as HTTP 4xx and as an MCP tool result with isError=true. */
export class TwiggyError extends Error {
  constructor(
    public code: string,
    message: string,
    public hint?: string,
    public status = 400,
  ) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, hint: this.hint };
  }
}
