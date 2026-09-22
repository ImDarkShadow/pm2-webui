import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'web',
    globals: true,
    environment: 'happy-dom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
