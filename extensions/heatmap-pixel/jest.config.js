/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'jsdom',
  rootDir: '.',
  testMatch: [
    '<rootDir>/src/__tests__/**/*.test.ts',
    '<rootDir>/__tests__/**/*.test.ts',
  ],
  moduleNameMapper: {
    // Mock the Wasm package — not built in test environment
    // Imported by src/index.ts (3 levels up from src/)
    '^../../../packages/engine-wasm/pkg$':
      '<rootDir>/src/__tests__/__mocks__/engine-wasm.ts',
    // Imported directly by test files (4 levels up from src/__tests__/)
    '^../../../../packages/engine-wasm/pkg$':
      '<rootDir>/src/__tests__/__mocks__/engine-wasm.ts',
  },
  collectCoverageFrom: ['src/**/*.ts', '!src/__tests__/**'],
  coverageThreshold: {
    global: { lines: 90, functions: 90, branches: 80 },
  },
};
