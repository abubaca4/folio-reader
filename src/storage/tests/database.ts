import { resetFolioDBForTests } from '../db';

export async function resetTestDatabase(): Promise<void> {
  resetFolioDBForTests();
  await deleteTestDatabases();
}

export async function deleteTestDatabases(): Promise<void> {
  const databases = await indexedDB.databases();
  for (const { name } of databases) {
    if (!name) continue;
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => resolve();
    });
  }
}
