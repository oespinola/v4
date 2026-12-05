import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { closeWithin, guardConsole, handleCrashes, handleStopSignals, MAX_RECORDS_WHILE_CLOSING } from '../../src/crash.ts';

function setup(opts: { recordFails?: boolean; logFails?: boolean } = {}) {
  const proc = new EventEmitter();
  const got = { records: [] as string[], logs: [] as string[], exits: [] as number[] };
  const crash = handleCrashes(proc, {
    record: (detail) => {
      if (opts.recordFails) throw new Error('disco lleno');
      got.records.push(detail);
    },
    log: (line) => {
      if (opts.logFails) throw Object.assign(new Error('write EIO'), { code: 'EIO' });
      got.logs.push(line);
    },
    shutdown: (code) => got.exits.push(code),
  });
  return { proc, crash, got };
}

const ENOENT = Object.assign(new Error('ENOENT: no such file or directory, chmod 013681.ldb'), { code: 'ENOENT' });

describe('caída del proceso (FR-077, AC-97)', () => {
  it('una promesa rechazada sin capturar se muestra, se registra y cierra con código 1', () => {
    const { proc, got } = setup();
    proc.emit('unhandledRejection', ENOENT);
    expect(got.logs).toEqual(['Caída (unhandledRejection): Error: ENOENT: no such file or directory, chmod 013681.ldb']);
    expect(got.records).toEqual(['unhandledRejection: Error: ENOENT: no such file or directory, chmod 013681.ldb']);
    expect(got.exits).toEqual([1]);
  });

  it('una excepción sin capturar también, y un rechazo con texto se registra tal cual', () => {
    const { proc, got } = setup();
    proc.emit('uncaughtException', new TypeError("Cannot read properties of null (reading 'Socket')"));
    expect(got.records).toEqual(["uncaughtException: TypeError: Cannot read properties of null (reading 'Socket')"]);
    const other = setup();
    other.proc.emit('unhandledRejection', 'auth timeout');
    expect(other.got.records).toEqual(['unhandledRejection: auth timeout']);
  });

  it('la caída del arranque usa la misma reacción', () => {
    const { crash, got } = setup();
    crash('arranque', new Error('Execution context was destroyed'));
    expect(got.records).toEqual(['arranque: Error: Execution context was destroyed']);
    expect(got.exits).toEqual([1]);
  });

  it('una segunda caída durante el cierre solo se registra', () => {
    const { proc, got } = setup();
    proc.emit('unhandledRejection', ENOENT);
    proc.emit('uncaughtException', new Error('otra'));
    expect(got.records).toHaveLength(2);
    expect(got.exits).toEqual([1]);
  });

  it('si registrar en el log falla, igual se avisa y se cierra', () => {
    const { proc, got } = setup({ recordFails: true });
    proc.emit('unhandledRejection', ENOENT);
    expect(got.logs).toContain('No se pudo registrar la caída en el log: Error: disco lleno');
    expect(got.exits).toEqual([1]);
  });

  // La terminal se cerró: cada console.log tira "write EIO", que volvía a entrar como
  // uncaughtException y llenaba el log a ~1000 líneas por segundo sin cerrar nunca.
  it('si la consola falla, igual se registra y se cierra sin propagar el error', () => {
    const { proc, got } = setup({ logFails: true });
    expect(() => proc.emit('uncaughtException', new Error('write EIO'))).not.toThrow();
    expect(got.records).toEqual(['uncaughtException: Error: write EIO']);
    expect(got.exits).toEqual([1]);
  });

  it('durante el cierre registra un número acotado de caídas', () => {
    const { proc, got } = setup();
    for (let i = 0; i < 1000; i++) proc.emit('uncaughtException', new Error('write EIO'));
    expect(got.records).toHaveLength(1 + MAX_RECORDS_WHILE_CLOSING);
    expect(got.exits).toEqual([1]);
  });
});

describe('consola sin terminal', () => {
  it('un error de escritura en stdout/stderr no se vuelve una excepción sin capturar', () => {
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    guardConsole([stdout, stderr]);
    const eio = Object.assign(new Error('write EIO'), { code: 'EIO' });
    expect(() => stdout.emit('error', eio)).not.toThrow();
    expect(() => stderr.emit('error', eio)).not.toThrow();
  });
});

describe('cierre con plazo', () => {
  it('si el cierre se cuelga, vence a los ms indicados', async () => {
    vi.useFakeTimers();
    try {
      const result = closeWithin(() => new Promise<void>(() => {}), 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(result).resolves.toBe('vencido');
    } finally {
      vi.useRealTimers();
    }
  });

  it('si el cierre termina a tiempo, informa "cerrado"', async () => {
    await expect(closeWithin(async () => {}, 60_000)).resolves.toBe('cerrado');
  });

  it('un cierre que falla cuenta como terminado', async () => {
    await expect(closeWithin(() => Promise.reject(new Error('x')), 60_000)).resolves.toBe('cerrado');
  });
});

describe('señales de parada', () => {
  // SIGHUP llega cuando se cierra la terminal: sin manejarlo, Node sale de golpe sin guardar la
  // sesión de WhatsApp ni cerrar Chromium.
  it.fails.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('%s cierra en orden con código 0', (signal) => {
    const proc = new EventEmitter();
    const exits: number[] = [];
    handleStopSignals(proc, (code) => exits.push(code));
    proc.emit(signal);
    expect(exits).toEqual([0]);
  });
});
