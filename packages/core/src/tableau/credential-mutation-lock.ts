let credentialMutationLock: Promise<void> = Promise.resolve();
/** Serialize credential adoption with the reference checks and OS deletions in retirement and migration. */
export async function withCredentialMutationLock<T>(work: () => Promise<T>): Promise<T> {
  const previous = credentialMutationLock;
  let release!: () => void;
  credentialMutationLock = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await work(); } finally { release(); }
}
