/**
 * Drenagem da fila offline: depois do `offline_preview` (cujo 1º lote o Baileys já pede),
 * o próximo `offline_batch` sai quando um lote chega inteiro ou quando a entrega para,
 * até o servidor mandar `ib > offline`.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import pino from 'pino';
import { type FrameNode, OfflineDrain } from '../src/whatsapp/offline-drain.js';

const preview: FrameNode = { tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: '350', message: '300' } }] };
const done: FrameNode = { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '350' } }] };
const offlineMsg: FrameNode = { tag: 'message', attrs: { offline: '1', id: 'x' } };
const liveMsg: FrameNode = { tag: 'message', attrs: { id: 'y' } };

function setup(opts: { batchSize?: number; idleMs?: number; maxRequests?: number } = {}) {
  let clock = 1_000;
  const sent: FrameNode[] = [];
  const drain = new OfflineDrain({
    sendNode: async (node) => {
      sent.push(node);
    },
    log: pino({ level: 'silent' }),
    now: () => clock,
    batchSize: opts.batchSize ?? 3,
    idleMs: opts.idleMs ?? 4_000,
    maxRequests: opts.maxRequests,
  });
  return { drain, sent, advance: (ms: number) => (clock += ms) };
}

test('deve pedir o próximo lote quando o lote anterior chega inteiro', () => {
  const { drain, sent } = setup();
  drain.onFrame(preview);
  assert.equal(drain.isOpen, true);
  drain.onFrame(offlineMsg);
  drain.onFrame(offlineMsg);
  assert.equal(sent.length, 0);
  drain.onFrame(offlineMsg);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '3' } }] });
});

test('deve pedir de novo quando a entrega para com a fila aberta', () => {
  const { drain, sent, advance } = setup();
  drain.onFrame(preview);
  drain.onFrame(offlineMsg);
  advance(3_999);
  drain.tick();
  assert.equal(sent.length, 0);
  advance(1);
  drain.tick();
  assert.equal(sent.length, 1);
  // Logo depois do pedido, espera de novo o intervalo antes de repetir.
  drain.tick();
  assert.equal(sent.length, 1);
});

test('deve parar de pedir quando o servidor avisa que a fila acabou', () => {
  const { drain, sent, advance } = setup();
  drain.onFrame(preview);
  drain.onFrame(done);
  assert.equal(drain.isOpen, false);
  advance(60_000);
  drain.tick();
  drain.onFrame(offlineMsg);
  drain.onFrame(offlineMsg);
  drain.onFrame(offlineMsg);
  assert.equal(sent.length, 0);
});

test('não deve contar mensagem ao vivo nem pedir nada sem fila anunciada', () => {
  const { drain, sent, advance } = setup();
  drain.onFrame(offlineMsg);
  drain.onFrame(liveMsg);
  advance(60_000);
  drain.tick();
  assert.equal(sent.length, 0);

  drain.onFrame(preview);
  drain.onFrame(liveMsg);
  drain.onFrame(liveMsg);
  drain.onFrame(liveMsg);
  assert.equal(sent.length, 0);
});

test('deve desistir depois do teto de pedidos na mesma conexão', () => {
  const { drain, sent } = setup({ batchSize: 1, maxRequests: 3 });
  drain.onFrame(preview);
  for (let i = 0; i < 10; i++) drain.onFrame(offlineMsg);
  // O preview conta como o 1º pedido (feito pelo Baileys); sobram 2 nossos.
  assert.equal(sent.length, 2);
  assert.equal(drain.isOpen, false);
});

test('reset deve fechar a fila da conexão que caiu', () => {
  const { drain, sent, advance } = setup();
  drain.onFrame(preview);
  drain.reset();
  advance(60_000);
  drain.tick();
  assert.equal(sent.length, 0);
});
