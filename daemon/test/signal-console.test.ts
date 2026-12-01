/**
 * A libsignal imprime a sessão Signal (com chaves privadas) direto no console; o daemon
 * descarta essas linhas e deixa o resto do console intacto.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import pino from 'pino';
import { signalPrefixOf, silenceSignalConsole } from '../src/obs/signal-console.js';

/** Console falso que guarda o que recebeu, por método. */
function fakeConsole(): { target: Console; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const target = {} as Console;
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    (target as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => calls.push([method, args]);
  }
  return { target, calls };
}

test('deve reconhecer as mensagens da libsignal pelo prefixo', () => {
  assert.equal(signalPrefixOf('Closing session:'), 'Closing session');
  assert.equal(signalPrefixOf('Closing open session in favor of incoming prekey bundle'), 'Closing open session in favor of incoming prekey bundle');
  assert.equal(signalPrefixOf('Session error:Error: Bad MAC'), 'Session error:');
  assert.equal(signalPrefixOf('servidor no ar'), null);
  assert.equal(signalPrefixOf({ privKey: 'x' }), null);
});

test('deve descartar a sessão impressa pela libsignal sem repassar o objeto', () => {
  const { target, calls } = fakeConsole();
  const restore = silenceSignalConsole(pino({ level: 'silent' }), target);
  const session = { currentRatchet: { rootKey: 'segredo', ephemeralKeyPair: { privKey: 'segredo' } } };
  target.info('Closing session:', session);
  target.info('Opening session:', session);
  target.warn('Session already closed', session);
  target.info('Removing old closed session:', session);
  target.warn('Closing open session in favor of incoming prekey bundle');
  assert.deepEqual(calls, []);
  restore();
});

test('deve deixar passar o que não é da libsignal e restaurar o console', () => {
  const { target, calls } = fakeConsole();
  const originalLog = target.log;
  const restore = silenceSignalConsole(pino({ level: 'silent' }), target);
  target.log('QR gerado');
  target.error('falha qualquer', 42);
  assert.deepEqual(calls, [
    ['log', ['QR gerado']],
    ['error', ['falha qualquer', 42]],
  ]);
  restore();
  assert.equal(target.log, originalLog);
});
