/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/db/index.ts',    // exclude DB connection (real Postgres, tested via integration)
    '!src/cache.ts',       // exclude Redis client bootstrap (tested via mock)
  ],
  coverageThreshold: {
    global: { lines: 85, branches: 80 },
  },
  moduleNameMapper: {
    // Redirect real DB and cache imports to manual mocks in all test files.
    '^../db/index$':   '<rootDir>/src/__tests__/__mocks__/db.ts',
    '^../../db/index$': '<rootDir>/src/__tests__/__mocks__/db.ts',
    '^../cache$':      '<rootDir>/src/__tests__/__mocks__/cache.ts',
    '^../../cache$':   '<rootDir>/src/__tests__/__mocks__/cache.ts',
  },
};
