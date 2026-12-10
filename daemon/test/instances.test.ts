/**
 * Mais de um número na mesma máquina: a lista `WA_BRIDGE_INSTANCES` e o diretório que o
 * seletor de conta do painel consulta (`GET /instances`).
 */
import { strict as assert } from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { AccountInfo } from '../src/config.js';
import { parseInstances } from '../src/config.js';
import { InstanceDirectory, type InstanceView } from '../src/obs/instances.js';
import type { SessionStatus } from '../src/types.js';

test('parseInstances: ausente ou vazia vira lista vazia', () => {
  assert.deepEqual(parseInstances(undefined), []);
  assert.deepEqual(parseInstances(''), []);
  assert.deepEqual(parseInstances('   '), []);
});

test('parseInstances: porta do daemon com e sem porta pública, na ordem dada', () => {
  assert.deepEqual(parseInstances('7789:8444, 7788:8443,7790'), [
    { port: 7789, publicPort: 8444 },
    { port: 7788, publicPort: 8443 },
    { port: 7790, publicPort: null },
  ]);
});

test('parseInstances: item mal formado, porta fora do intervalo ou repetida falha o boot', () => {
  for (const raw of ['abc', '7788:', ':8443', '7788:8443:1', '0', '65536', '7788:70000', '77.8', '7788,,7789']) {
    assert.throws(() => parseInstances(raw), /WA_BRIDGE_INSTANCES inválido/, raw);
  }
  assert.throws(() => parseInstances('7788,7788:8443'), /porta 7788 repetida/);
  assert.throws(() => parseInstances('7788:8443,7789:8443'), /porta 8443 repetida/);
});

const ACCOUNT: AccountInfo = { label: 'Pessoal', description: 'meu número', color: '#2563eb', tokenPath: '/x/token' };

/** Monta o diretório com a sessão e os `/health` das outras instâncias simulados. */
function directory(
  instances: { port: number; publicPort: number | null }[],
  health: Record<number, unknown>,
  opts: { port?: number; state?: SessionStatus; account?: AccountInfo } = {},
): { dir: InstanceDirectory; calls: number[] } {
  const calls: number[] = [];
  const dir = new InstanceDirectory({
    config: { port: opts.port ?? 7788, account: opts.account ?? ACCOUNT, instances },
    wa: { getSessionState: () => ({ state: opts.state ?? 'open', me: null, qrDataUrl: null, since: 0 }) as never },
    fetchHealth: async (port) => {
      calls.push(port);
      const value = health[port];
      if (value instanceof Error) throw value;
      return value;
    },
  });
  return { dir, calls };
}

test('sem lista, devolve só a própria instância, sem HTTP', async () => {
  const { dir, calls } = directory([], {});
  assert.deepEqual(await dir.list(), [
    { port: 7788, publicPort: null, label: 'Pessoal', color: '#2563eb', state: 'open', self: true },
  ]);
  assert.deepEqual(calls, []);
});

test('própria instância vem da config e da sessão; a outra, do /health dela', async () => {
  const { dir, calls } = directory(
    [{ port: 7788, publicPort: 8443 }, { port: 7789, publicPort: 8444 }],
    {
      7789: {
        ok: true,
        version: '1.0.0',
        session: { state: 'pairing', since: 1 },
        account: { label: 'Business', description: 'segredo', color: '#16a34a', tokenPath: '/y/token' },
      },
    },
    { state: 'connecting' },
  );
  const list = await dir.list();
  assert.deepEqual(list, [
    { port: 7788, publicPort: 8443, label: 'Pessoal', color: '#2563eb', state: 'connecting', self: true },
    { port: 7789, publicPort: 8444, label: 'Business', color: '#16a34a', state: 'pairing', self: false },
  ]);
  assert.deepEqual(calls, [7789], 'a própria instância não se consulta por HTTP');
  for (const item of list) {
    assert.deepEqual(Object.keys(item).sort(), ['color', 'label', 'port', 'publicPort', 'self', 'state'],
      'nada de description, tokenPath ou versão das outras instâncias');
  }
});

test('outra instância fora do ar (erro ou timeout) aparece como offline, sem rótulo nem cor', async () => {
  const { dir } = directory(
    [{ port: 7788, publicPort: null }, { port: 7789, publicPort: null }, { port: 7790, publicPort: null }],
    { 7789: new Error('ECONNREFUSED'), 7790: new Error('The operation was aborted due to timeout') },
  );
  const [, a, b] = await dir.list();
  assert.deepEqual(a, { port: 7789, publicPort: null, label: null, color: null, state: 'offline', self: false });
  assert.deepEqual(b, { port: 7790, publicPort: null, label: null, color: null, state: 'offline', self: false });
});

test('resposta inválida de outra instância é saneada', async () => {
  const { dir } = directory(
    [
      { port: 7788, publicPort: null },
      { port: 7789, publicPort: null },
      { port: 7790, publicPort: null },
      { port: 7791, publicPort: null },
      { port: 7792, publicPort: null },
    ],
    {
      7789: { ok: true, session: { state: 'hacked' }, account: { label: '  x'.padEnd(80, 'y'), color: 'red;background:url(x)' } },
      7790: { session: { state: 'open' }, account: { label: 'Sem ok' } },
      7791: 'não é objeto',
      7792: { ok: true, session: null, account: { label: 42, color: '#12345' } },
    },
  );
  const [, bad, noOk, notObject, wrongTypes] = (await dir.list()) as InstanceView[];
  assert.equal(bad!.state, 'unknown');
  assert.equal(bad!.color, null, 'cor fora de #rrggbb nunca passa');
  assert.equal(bad!.label!.length, 40, 'rótulo aparado e cortado em 40');
  assert.ok(bad!.label!.startsWith('x'));
  assert.equal(noOk!.state, 'offline');
  assert.equal(noOk!.label, null);
  assert.equal(notObject!.state, 'offline');
  assert.deepEqual(
    { label: wrongTypes!.label, color: wrongTypes!.color, state: wrongTypes!.state },
    { label: null, color: null, state: 'unknown' },
  );
});

test('própria porta fora da lista entra no começo, sem porta pública', async () => {
  const { dir } = directory(
    [{ port: 7789, publicPort: 8444 }],
    { 7789: { ok: true, session: { state: 'open' }, account: { label: 'Business', color: null } } },
    { port: 7788 },
  );
  const list = await dir.list();
  assert.deepEqual(list.map((i) => [i.port, i.publicPort, i.self]), [[7788, null, true], [7789, 8444, false]]);
});

test('instância sem account.json aparece com rótulo e cor nulos', async () => {
  const { dir } = directory([], {}, { account: { label: null, description: null, color: null, tokenPath: '/t' } });
  const [self] = await dir.list();
  assert.equal(self!.label, null);
  assert.equal(self!.color, null);
});

/** Sobe um /health local de verdade numa porta livre. */
async function healthServer(status: number, body: unknown): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, port: (server.address() as AddressInfo).port };
}

test('fetch padrão: lê o /health de verdade, e 500 ou porta fechada vira offline', async () => {
  const good = await healthServer(200, { ok: true, session: { state: 'open' }, account: { label: 'Business', color: '#16a34a' } });
  const broken = await healthServer(500, { ok: true, session: { state: 'open' }, account: { label: 'Quebrada' } });
  const closed = await healthServer(200, {});
  const closedPort = closed.port;
  await new Promise<void>((done) => closed.server.close(() => done()));
  try {
    const dir = new InstanceDirectory({
      config: { port: 1, account: ACCOUNT, instances: [
        { port: good.port, publicPort: null },
        { port: broken.port, publicPort: null },
        { port: closedPort, publicPort: null },
      ] },
      wa: { getSessionState: () => ({ state: 'open', me: null, qrDataUrl: null, since: 0 }) as never },
    });
    const [, ok, bad, off] = await dir.list();
    assert.deepEqual([ok!.label, ok!.state], ['Business', 'open']);
    assert.deepEqual([bad!.label, bad!.state], [null, 'offline']);
    assert.deepEqual([off!.label, off!.state], [null, 'offline']);
  } finally {
    good.server.close();
    broken.server.close();
  }
});

test('fetch padrão: instância que trava (sem resposta ou com o corpo pela metade) vira offline pelo timeout', async () => {
  const silent = createServer(() => { /* aceita e nunca responde */ });
  const stalled = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"ok":true,"session":{"state":"open"},');
  });
  const ports: number[] = [];
  for (const server of [silent, stalled]) {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    ports.push((server.address() as AddressInfo).port);
  }
  try {
    const dir = new InstanceDirectory({
      config: { port: 1, account: ACCOUNT, instances: ports.map((port) => ({ port, publicPort: null })) },
      wa: { getSessionState: () => ({ state: 'open', me: null, qrDataUrl: null, since: 0 }) as never },
    });
    const started = Date.now();
    const [, a, b] = await dir.list();
    const elapsed = Date.now() - started;
    assert.equal(a!.state, 'offline');
    assert.equal(b!.state, 'offline');
    assert.ok(elapsed < 4_000, `as duas em paralelo, dentro do timeout (levou ${elapsed}ms)`);
  } finally {
    for (const server of [silent, stalled]) {
      server.closeAllConnections();
      server.close();
    }
  }
});
