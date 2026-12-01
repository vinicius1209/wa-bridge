/**
 * Vigia da entrada de mensagens: com a conexão aberta e nenhuma mensagem de outra pessoa
 * por `stallReconnectMs`, reconecta para puxar a fila que ficou no servidor. Sem socket:
 * os campos e métodos privados são exercitados direto, com `connect` substituído.
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pino from 'pino';
import { Store } from '../src/store/store.js';
import { WhatsAppConnection } from '../src/whatsapp/connection.js';

const MIN = 60_000;
const T0 = 1_800_000_000_000;

interface Internals {
  checkStall(now?: number): boolean;
  noteIncoming(at?: number): void;
  connect(): Promise<void>;
  requireSocket(): unknown;
  sessionState: { state: string };
  socket: unknown;
  reconnectTimer: NodeJS.Timeout | null;
  lastIncomingAt: number;
  lastOutboundAt: number;
  stallStrikes: number;
  closed: boolean;
}

let dir: string;
let store: Store;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'wa-stall-'));
  store = new Store(join(dir, 'wa.db'));
});

after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Conexão "aberta" sem socket real, com `connect` contando as reconexões. */
function openConnection(stallReconnectMs = 15 * MIN): { internals: Internals; reconnects: () => number } {
  const wa = new WhatsAppConnection({
    store,
    log: pino({ level: 'silent' }),
    metrics: { recordCall: () => {} },
    home: dir,
    historyDays: 7,
    deviceName: 'wa-bridge',
    stallReconnectMs,
  });
  const internals = wa as unknown as Internals;
  let count = 0;
  internals.connect = async () => {
    count += 1;
  };
  internals.sessionState = { ...internals.sessionState, state: 'open' };
  internals.socket = {};
  internals.lastIncomingAt = T0;
  internals.lastOutboundAt = 0;
  return { internals, reconnects: () => count };
}

test('deve reconectar quando passa o limite sem mensagem de outra pessoa', () => {
  const { internals, reconnects } = openConnection();
  assert.equal(internals.checkStall(T0 + 14 * MIN), false);
  assert.equal(reconnects(), 0);
  assert.equal(internals.checkStall(T0 + 15 * MIN), true);
  assert.equal(reconnects(), 1);
  assert.equal(internals.stallStrikes, 1);
});

test('deve dobrar a espera a cada reconexão sem mensagem, até 4x o limite', () => {
  const { internals, reconnects } = openConnection();
  internals.checkStall(T0 + 15 * MIN);
  // Depois da 1ª, a espera é 30 min a partir dela.
  assert.equal(internals.checkStall(T0 + 15 * MIN + 29 * MIN), false);
  assert.equal(internals.checkStall(T0 + 15 * MIN + 30 * MIN), true);
  // Depois da 2ª, 60 min; e não passa disso.
  const second = T0 + 45 * MIN;
  assert.equal(internals.checkStall(second + 59 * MIN), false);
  assert.equal(internals.checkStall(second + 60 * MIN), true);
  const third = second + 60 * MIN;
  assert.equal(internals.checkStall(third + 59 * MIN), false);
  assert.equal(internals.checkStall(third + 60 * MIN), true);
  assert.equal(reconnects(), 4);
});

test('deve voltar ao limite inicial quando chega mensagem de outra pessoa', () => {
  const { internals, reconnects } = openConnection();
  internals.checkStall(T0 + 15 * MIN);
  internals.checkStall(T0 + 45 * MIN);
  assert.equal(internals.stallStrikes, 2);
  internals.noteIncoming(T0 + 50 * MIN);
  assert.equal(internals.stallStrikes, 0);
  assert.equal(internals.checkStall(T0 + 64 * MIN), false);
  assert.equal(internals.checkStall(T0 + 65 * MIN), true);
  assert.equal(reconnects(), 3);
});

test('não deve reconectar com o vigia desligado', () => {
  const { internals, reconnects } = openConnection(0);
  assert.equal(internals.checkStall(T0 + 600 * MIN), false);
  assert.equal(reconnects(), 0);
});

test('não deve reconectar sem conexão aberta, com reconexão já agendada ou depois de close', () => {
  const fechada = openConnection();
  fechada.internals.sessionState = { ...fechada.internals.sessionState, state: 'close' };
  assert.equal(fechada.internals.checkStall(T0 + 60 * MIN), false);

  const semSocket = openConnection();
  semSocket.internals.socket = null;
  assert.equal(semSocket.internals.checkStall(T0 + 60 * MIN), false);

  const agendada = openConnection();
  agendada.internals.reconnectTimer = setTimeout(() => {}, 0);
  assert.equal(agendada.internals.checkStall(T0 + 60 * MIN), false);
  clearTimeout(agendada.internals.reconnectTimer);

  const encerrada = openConnection();
  encerrada.internals.closed = true;
  assert.equal(encerrada.internals.checkStall(T0 + 60 * MIN), false);

  assert.equal(fechada.reconnects() + semSocket.reconnects() + agendada.reconnects() + encerrada.reconnects(), 0);
});

test('não deve derrubar o socket logo depois de um envio ou digitação', () => {
  const { internals, reconnects } = openConnection();
  const now = Date.now();
  internals.lastIncomingAt = now - 60 * MIN;
  internals.requireSocket();
  assert.equal(internals.checkStall(now + MIN), false);
  assert.equal(reconnects(), 0);
  assert.equal(internals.checkStall(now + 2 * MIN), true);
  assert.equal(reconnects(), 1);
});
