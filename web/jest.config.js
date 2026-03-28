/** @type {import('jest').Config} */
module.exports = {
  preset:      'ts-jest',
  testEnvironment: 'jest-environment-jsdom',
  roots:       ['<rootDir>/app'],
  testMatch:   ['**/__tests__/**/*.test.{ts,tsx}'],
  moduleNameMapper: {
    // Stub CSS/asset imports that Remix projects typically include.
    '\\.(css|svg|png|jpg)$': '<rootDir>/__mocks__/fileMock.js',
  },
  coverageDirectory: 'coverage',
  collectCoverageFrom: [
    'app/**/*.{ts,tsx}',
    '!app/**/*.d.ts',
  ],
  coverageThreshold: {
    global: {
      lines:      90,
      functions:  90,
      branches:   85,
      statements: 90,
    },
  },
};
