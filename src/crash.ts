// FR-077: un error que nada maneja (una promesa rechazada sin catch en una librería, una excepción o
// una falla del arranque) no debe matar el proceso de golpe: se muestra, se registra en el log y se
// cierra en orden con código 1 para que el supervisor (FR-056) relance con Chromium cerrado y la
// sesión guardada. Traído de v3 (src/crash.ts).

export type CrashOrigin = 'unhandledRejection' | 'uncaughtException' | 'arranque';

/** Lo que handleCrashes usa del proceso (en los tests alcanza un EventEmitter). */
export interface CrashSource {
  on(event: 'unhandledRejection' | 'uncaughtException', listener: (err: unknown) => void): unknown;
}

export interface CrashOptions {
  /** Registro `error` con `source: "caída"` en el log; `detail` es `<origen>: <error>`. */
  record: (detail: string) => void;
  /** Consola; recibe también el error para mostrar su stack. */
  log: (line: string, err: unknown) => void;
  /** Cierre ordenado y salida con `code`. */
  shutdown: (code: number) => unknown;
}

/** "Error: …" para un Error; el texto tal cual para un rechazo con otra cosa ("auth timeout"). */
export function describeCrash(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** Cuántas caídas más se registran durante el cierre; las siguientes se descartan para que una
 *  falla que se repite (la terminal cerrada tira "write EIO" en cada línea) no llene el log. */
export const MAX_RECORDS_WHILE_CLOSING = 20;

/**
 * Escucha las caídas del proceso y devuelve la misma reacción para las del arranque. La primera
 * cierra; las que llegan durante el cierre solo se muestran y se registran, hasta
 * MAX_RECORDS_WHILE_CLOSING (un segundo cierre cortaría el primero a mitad, con Chromium abierto).
 * Si la consola falla al mostrar la caída, se sigue igual: un error ahí volvería a entrar como
 * uncaughtException y armaría un bucle.
 */
export function handleCrashes(proc: CrashSource, opts: CrashOptions): (origin: CrashOrigin, err: unknown) => void {
  let crashed = false;
  let recordedWhileClosing = 0;
  const show = (line: string, err: unknown) => {
    try {
      opts.log(line, err);
    } catch {
      // Sin consola no hay dónde avisar; el registro en el log sigue.
    }
  };
  const crash = (origin: CrashOrigin, err: unknown) => {
    if (crashed && recordedWhileClosing >= MAX_RECORDS_WHILE_CLOSING) return;
    if (crashed) recordedWhileClosing++;
    const error = describeCrash(err);
    show(`Caída (${origin}): ${error}`, err);
    try {
      opts.record(`${origin}: ${error}`);
    } catch (recordErr) {
      show(`No se pudo registrar la caída en el log: ${describeCrash(recordErr)}`, recordErr);
    }
    if (crashed) return;
    crashed = true;
    void opts.shutdown(1);
  };
  proc.on('unhandledRejection', (err) => crash('unhandledRejection', err));
  proc.on('uncaughtException', (err) => crash('uncaughtException', err));
  return crash;
}

/** Un stream de consola (process.stdout, process.stderr). */
export interface ConsoleStream {
  on(event: 'error', listener: (err: unknown) => void): unknown;
}

/**
 * Si la terminal se cierra (WSL, SSH, ventana cerrada), escribir en stdout/stderr da "write EIO"
 * o EPIPE como evento 'error'; sin quien lo escuche, Node lo convierte en uncaughtException. No hay
 * a dónde mostrar nada, así que se ignora: el log JSONL sigue siendo el registro.
 */
export function guardConsole(streams: ConsoleStream[]): void {
  for (const stream of streams) stream.on('error', () => {});
}

/**
 * Espera el cierre ordenado como mucho `ms`. 'vencido' si se colgó (el que llama sale igual, para
 * que el supervisor relance); un cierre que falla cuenta como terminado.
 */
export function closeWithin(stop: () => Promise<void>, ms: number): Promise<'cerrado' | 'vencido'> {
  return new Promise((resolve) => {
    // Sin unref: si el loop quedara vacío, Node saldría con 0 y el supervisor no relanzaría.
    const timer = setTimeout(() => resolve('vencido'), ms);
    stop()
      .catch(() => {})
      .then(() => {
        clearTimeout(timer);
        resolve('cerrado');
      });
  });
}

/** Señales con las que el operador (o el sistema) pide parar. SIGHUP llega al cerrar la terminal:
 *  sin manejarlo, Node sale de golpe sin guardar la sesión de WhatsApp ni cerrar Chromium. */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
export type StopSignal = (typeof STOP_SIGNALS)[number];

/** Cada señal de parada cierra en orden con código 0: el supervisor no relanza (FR-055, FR-056). */
export function handleStopSignals(
  proc: { on(event: StopSignal, listener: () => void): unknown },
  stop: (code: number) => unknown,
): void {
  for (const signal of STOP_SIGNALS) proc.on(signal, () => void stop(0));
}
