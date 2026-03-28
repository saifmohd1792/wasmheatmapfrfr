/**
 * Manual mock for src/db/index.ts.
 * jest.config.js maps all imports of the db module to this file so no real
 * Postgres connection is made during unit / integration tests.
 */

export const mockQueryFn = jest.fn();

export async function query<T = Record<string, unknown>>(
  _text: string,
  _params?: unknown[]
): Promise<{ rows: T[]; rowCount: number | null }> {
  return mockQueryFn(_text, _params);
}

// Reset between tests.
beforeEach(() => {
  mockQueryFn.mockReset();
});

const pool = { query: mockQueryFn };
export default pool;
