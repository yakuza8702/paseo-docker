import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The SFTP and terminal-bridge fixtures open real sockets and a real PTY.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
})
