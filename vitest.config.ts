import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Los tests contra Binance Demo Trading (test/demo) solo corren con BINANCE_DEMO_TESTS=1:
// `pnpm test` nunca toca la red ni usa credenciales.
const demo = process.env.BINANCE_DEMO_TESTS === '1';

// Los tests abren un SQLite real en tmpdir(), y cada escritura espera un fsync (synchronous=FULL).
// En WSL2 un fsync tarda de <1 ms a más de 600 ms: con la suite en paralelo, tests del ejecutor y
// de la reconciliación pasaban los 5 s y fallaban al azar. En RAM (/dev/shm) eso desaparece; la app
// sigue escribiendo en disco con fsync.
const ramTmp = process.platform === 'linux' && existsSync('/dev/shm') ? '/dev/shm' : null;

export default defineConfig({
  test: {
    env: ramTmp ? { TMPDIR: ramTmp } : {},
    include: ['test/**/*.test.ts'],
    exclude: demo ? ['node_modules/**'] : ['node_modules/**', 'test/demo/**'],
  },
});
