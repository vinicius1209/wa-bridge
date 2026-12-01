/**
 * Drena a fila offline do WhatsApp lote a lote.
 *
 * Ao conectar, o servidor avisa quantas mensagens ficaram na fila (`ib > offline_preview`)
 * e só as entrega quando o cliente pede um lote (`ib > offline_batch count=N`). O Baileys 7
 * pede UM lote de 100 e nunca o próximo: o servidor entrega 100 e espera, o aviso de fim
 * (`ib > offline`) nunca chega, e tudo que chega depois (inclusive mensagem nova) fica
 * preso atrás da fila até a próxima conexão, que de novo traz só mais 100. Com dezenas de
 * grupos a fila passa de 100 em minutos: em 01/12/2026 as mensagens chegavam com mais de
 * 1 h de atraso, sempre em blocos a cada reconexão.
 *
 * Aqui o próximo lote é pedido quando o anterior chega inteiro, ou quando a entrega para
 * por `idleMs` com a fila ainda aberta, até o servidor mandar `ib > offline`.
 */
import type { Logger } from '../types.js';

/** Nó binário mínimo do protocolo, no formato que o Baileys emite em `frame`. */
export interface FrameNode {
  tag: string;
  attrs?: Record<string, string | undefined>;
  content?: unknown;
}

export interface OfflineDrainDeps {
  /** Envia um nó ao servidor (`socket.sendNode`). */
  sendNode: (node: FrameNode) => Promise<void>;
  log: Logger;
  now?: () => number;
  /** Tamanho do lote pedido; o mesmo que o Baileys usa. */
  batchSize?: number;
  /** Sem item da fila por esse tempo, com a fila aberta, pede de novo. */
  idleMs?: number;
  /** Teto de pedidos por conexão, contra laço infinito se o servidor nunca fechar a fila. */
  maxRequests?: number;
}

const DEFAULT_BATCH = 100;
const DEFAULT_IDLE_MS = 4_000;
const DEFAULT_MAX_REQUESTS = 500;

/** Filho `tag` de um nó `ib`, se houver. */
function ibChild(node: FrameNode, tag: string): FrameNode | undefined {
  if (node.tag !== 'ib' || !Array.isArray(node.content)) return undefined;
  return (node.content as FrameNode[]).find((child) => child?.tag === tag);
}

export class OfflineDrain {
  private readonly sendNode: OfflineDrainDeps['sendNode'];
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly idleMs: number;
  private readonly maxRequests: number;

  /** A fila foi anunciada e ainda não terminou. */
  private open = false;
  private receivedSinceRequest = 0;
  private receivedTotal = 0;
  private requests = 0;
  private lastActivityAt = 0;
  private announced: Record<string, string | undefined> = {};

  constructor(deps: OfflineDrainDeps) {
    this.sendNode = deps.sendNode;
    this.log = deps.log;
    this.now = deps.now ?? Date.now;
    this.batchSize = deps.batchSize ?? DEFAULT_BATCH;
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
    this.maxRequests = deps.maxRequests ?? DEFAULT_MAX_REQUESTS;
  }

  get isOpen(): boolean {
    return this.open;
  }

  get requestCount(): number {
    return this.requests;
  }

  /** Recebe cada nó que chega do servidor (evento `frame` do socket). */
  onFrame(node: FrameNode): void {
    if (!node || typeof node !== 'object') return;
    const preview = ibChild(node, 'offline_preview');
    if (preview) {
      // O próprio Baileys já pede o primeiro lote ao ver o preview; daqui em diante é conosco.
      this.open = true;
      this.receivedSinceRequest = 0;
      this.receivedTotal = 0;
      this.requests = 1;
      this.lastActivityAt = this.now();
      this.announced = { ...(preview.attrs ?? {}) };
      this.log.info({ fila: this.announced }, 'WhatsApp anunciou a fila offline');
      return;
    }
    const done = ibChild(node, 'offline');
    if (done) {
      const wasOpen = this.open;
      this.open = false;
      this.log.info(
        { recebidos: this.receivedTotal, pedidos: this.requests, informado: done.attrs?.count, anunciado: this.announced },
        wasOpen ? 'fila offline do WhatsApp entregue por completo' : 'WhatsApp confirmou fila offline vazia',
      );
      return;
    }
    if (node.attrs?.offline !== undefined && this.open) {
      this.receivedSinceRequest += 1;
      this.receivedTotal += 1;
      this.lastActivityAt = this.now();
      if (this.receivedSinceRequest >= this.batchSize) void this.request('lote completo');
    }
  }

  /** Chamado periodicamente: pede de novo se a fila está aberta e a entrega parou. */
  tick(): void {
    if (!this.open) return;
    if (this.now() - this.lastActivityAt < this.idleMs) return;
    void this.request('entrega parou');
  }

  /** A conexão caiu: a fila desta conexão não vale mais. */
  reset(): void {
    this.open = false;
  }

  private async request(reason: string): Promise<void> {
    if (!this.open) return;
    if (this.requests >= this.maxRequests) {
      this.log.warn(
        { pedidos: this.requests, recebidos: this.receivedTotal },
        'fila offline sem fim depois do teto de pedidos; desistindo nesta conexão',
      );
      this.open = false;
      return;
    }
    this.requests += 1;
    this.receivedSinceRequest = 0;
    this.lastActivityAt = this.now();
    this.log.debug({ motivo: reason, pedido: this.requests, recebidos: this.receivedTotal }, 'pedindo próximo lote da fila offline');
    try {
      await this.sendNode({
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'offline_batch', attrs: { count: String(this.batchSize) } }],
      });
    } catch (error) {
      this.log.warn({ error }, 'falha ao pedir o próximo lote da fila offline');
    }
  }
}
