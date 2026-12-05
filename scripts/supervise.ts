// `pnpm dev` y `pnpm start` corren la app bajo este supervisor (FR-056): si sale con un código
// distinto de 0 y de 78, o la mata una señal, la vuelve a arrancar; Ctrl+C la detiene del todo.
//
// La app corre como proceso hijo en la misma terminal (mismo QR) y con el mismo Node y el mismo
// cargador de tsx. Ctrl+C le llega a los dos: la app cierra con calma y el supervisor solo anota
// que el operador pidió parar.
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { cleanupChromium, systemCleanupDeps } from '../src/chromium-lock.ts';
import { guardConsole } from '../src/crash.ts';
import { loadDotEnv } from '../src/config.ts';
import { appendCriticalLog, supervise, type AppExit } from '../src/supervisor.ts';

// Con la terminal cerrada, escribir en consola da "write EIO": sin esto el supervisor se caería
// y nadie relanzaría la app.
guardConsole([process.stdout, process.stderr]);

// SIGNALBRIDGE_DATA_DIR puede venir del .env: el supervisor lo necesita para el log (FR-074).
loadDotEnv();
const mode = process.env.SIGNALBRIDGE_MODE;
if (mode !== 'DRY' && mode !== 'LIVE') {
  console.error('SIGNALBRIDGE_MODE debe ser DRY o LIVE.');
  process.exit(1);
}
// Perfil de trabajo de RemoteAuth (src/adapters/whatsapp.ts).
const profileDir = path.resolve('.wwebjs_auth', 'RemoteAuth-signalbridge');
// Un Chromium que sobrevivió a un kill -9 seguiría conectado con la misma sesión: el arranque
// siguiente falla con "Execution context was destroyed". Se revisa también antes del primer
// arranque, por si el supervisor anterior ya no está.
const freeSession = async () => {
  try {
    await cleanupChromium(systemCleanupDeps(profileDir, (line) => console.error(line)));
  } catch (err) {
    console.error(`No se pudo revisar Chromium antes de arrancar: ${(err as Error).message}`);
  }
};

let stop = false;
let child: ChildProcess | null = null;
let wakeUp: (() => void) | null = null;
const requestStop = () => {
  stop = true;
  wakeUp?.();
};
// Ctrl+C también le llega a la app (mismo grupo de procesos): no se reenvía.
process.on('SIGINT', requestStop);
for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    requestStop();
    child?.kill(signal);
  });
}

console.log(`Reinicio automático activo (modo ${mode}).`);
await freeSession();
const code = await supervise({
  runApp: () =>
    new Promise<AppExit>((resolve) => {
      child = spawn(process.execPath, [...process.execArgv, 'src/main.ts'], { stdio: 'inherit' });
      child.on('exit', (exitCode, signal) => {
        child = null;
        resolve({ code: exitCode, signal });
      });
    }),
  wait: (ms) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    }).finally(() => {
      wakeUp = null;
    }),
  now: () => Date.now(),
  stopRequested: () => stop,
  log: (line) => console.error(line),
  beforeRestart: freeSession,
  // FR-074: al mismo log JSONL que escribe la app (SIGNALBRIDGE_DATA_DIR, por defecto data/).
  onCritical: (e) => {
    const logFile = path.resolve(process.env.SIGNALBRIDGE_DATA_DIR?.trim() || 'data', 'alerts.log');
    try {
      appendCriticalLog(logFile, e, new Date());
    } catch (err) {
      console.error(`No se pudo registrar el evento crítico en ${logFile}: ${(err as Error).message}`);
    }
  },
});
process.exit(code);
