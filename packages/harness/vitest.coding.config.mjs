export default {
  test: {
    environment: 'node',
    testTimeout: 30000,
    bail: 0,
    passWithNoTests: false,
  },
  esbuild: { target: 'node22' },
};
