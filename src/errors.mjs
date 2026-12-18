export class InboxError extends Error {
  constructor(code) {
    super(code);
    this.name = 'InboxError';
    this.code = code;
  }
}
