export class SignInRequired extends Error {
  constructor() {
    super('Scout sign-in is required. Open /scout to connect.');
    this.name = 'SignInRequired';
  }
}

export class IdentityMismatch extends Error {
  constructor() {
    super(
      'Scout authenticated to a different organization. The connection was not changed. Open /scout to sign in to the saved organization.',
    );
    this.name = 'IdentityMismatch';
  }
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
