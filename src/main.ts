// Punto de entrada (pnpm dev = DRY, pnpm start = LIVE): arma los adaptadores reales y arranca la app
// (src/app.ts). DRY opera contra Binance Demo y LIVE contra producción (FR-051).
import path from 'node:path';
import { BinancePublicMarketData, publicDataUrls } from './adapters/binance-public.ts';
import { createExchange, isConnectionError } from './adapters/binance-trading.ts';
import { ClaudeExtractor } from './adapters/claude-extractor.ts';
import { SystemClock } from './adapters/clock.ts';
import { Store } from './adapters/store.ts';
import { WhatsAppSource } from './adapters/whatsapp.ts';
import { startApp, type AppFactories } from './app.ts';
import { loadDotEnv } from './config.ts';
import { closeWithin, guardConsole, handleCrashes } from './crash.ts';

/** El log de la app, para registrar una caída (FR-077); se abre dentro de startApp. */
let openedStore: Store | null = null;

const factories: AppFactories = {
  clock: () => new SystemClock(),
  store: (config, clock) => (openedStore = Store.open(config.dataDir, clock)),
  market: (config, clock, log) =>
    new BinancePublicMarketData({
      clock,
      // Ranking y velas de producción; en DRY, filtros de órdenes de Demo (FR-017, FR-066).
      ...publicDataUrls(config.mode),
      onRefreshError: (e) => log(`No se pudo refrescar símbolos/ranking: ${(e as Error).message}`),
    }),
  exchange: (config) => createExchange(config.mode, config.binance).exchange,
  isConnectionError,
  exit: (code) => void fatal(code),
  extractor: (config) => (config.anthropicApiKey ? new ClaudeExtractor({ apiKey: config.anthropicApiKey }) : null),
  whatsapp: (config, clock, log) =>
    new WhatsAppSource({
      authDir: path.resolve('.wwebjs_auth'),
      sessionKey: config.whatsappSessionKey,
      groupName: config.whatsappGroupName,
      now: () => clock.now(),
      log,
      verbose: config.verbose,
    }),
};

// Si la terminal se cierra, escribir en consola no debe volverse una caída (ni un bucle de caídas).
guardConsole([process.stdout, process.stderr]);

const log = (line: string) => console.log(`[${new Date().toISOString()}] ${line}`);
/** Plazo del cierre ordenado: si se cuelga, se sale igual para que el supervisor relance. */
const SHUTDOWN_TIMEOUT_MS = 60_000;
let stopApp: (() => Promise<void>) | null = null;
let stopping = false;

/** Cierra con calma (guarda la sesión de WhatsApp) y sale con `code`: 0 para el operador, 1 para
 *  que el supervisor relance la app (FR-055, FR-056). */
async function fatal(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  log('Cerrando…');
  const stop = stopApp;
  const result = await closeWithin(
    async () => {
      await stop?.().catch((e: unknown) => log(`Error al cerrar: ${String(e)}`));
    },
    SHUTDOWN_TIMEOUT_MS,
  );
  if (result === 'vencido') log(`El cierre no terminó en ${SHUTDOWN_TIMEOUT_MS / 1000} s; se sale igual.`);
  process.exit(code);
}

const crash = handleCrashes(process, {
  record: (detail) => {
    if (!openedStore) throw new Error('el log todavía no está abierto');
    openedStore.logError({ source: 'caída', alertId: null, detail });
  },
  log: (line, err) => {
    log(line);
    console.error(err);
  },
  shutdown: (code) => fatal(code),
});

async function main(): Promise<void> {
  loadDotEnv();
  process.on('SIGINT', () => void fatal(0));
  process.on('SIGTERM', () => void fatal(0));

  const started = await startApp(process.env, factories, log, (stop) => (stopApp = stop));
  if (!started.ok) process.exit(started.exitCode);
}

main().catch((e: unknown) => crash('arranque', e));
