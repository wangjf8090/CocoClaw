export default {
  test: {
    environment: 'node',
    testTimeout: 10000,
    bail: 0,
    passWithNoTests: false,
  },
  esbuild: {
    target: 'node18',
  },
};
