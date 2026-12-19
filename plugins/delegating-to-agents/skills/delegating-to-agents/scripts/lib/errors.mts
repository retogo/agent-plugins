// Narrowing helpers for values caught as `unknown`.

export function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

export function errorMessage(err: unknown): string {
  return (err as Error | null)?.message ?? String(err);
}
