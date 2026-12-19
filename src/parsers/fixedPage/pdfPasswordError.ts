// PDF.js rejects encrypted documents with a PasswordException:
// code 1 = a password is required and none/wrong was supplied as the first
// attempt, code 2 = the supplied password is incorrect. Errors crossing the
// worker boundary lose their class, so detect them structurally.
export function pdfPasswordErrorCode(error: unknown): 1 | 2 | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const { name, code } = error as { name?: unknown; code?: unknown };
  if (name !== 'PasswordException') return undefined;
  return code === 2 ? 2 : code === 1 ? 1 : undefined;
}
