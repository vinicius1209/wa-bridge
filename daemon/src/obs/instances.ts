/**
 * Contas desta máquina para o seletor do painel (`GET /instances`). Cada número é uma
 * instância com daemon próprio; as outras são consultadas pelo `/health` delas, que não
 * pede token, então nenhum token sai desta instância. O host é sempre 127.0.0.1 e as
 * portas vêm só de `WA_BRIDGE_INSTANCES`, nunca do request.
 */
import type { Config } from '../config.js';
import type { SessionStatus } from '../types.js';
import type { WhatsAppConnection } from '../whatsapp/connection.js';

/** Quanto esperar pelo `/health` de outra instância antes de dá-la como fora do ar. */
const HEALTH_TIMEOUT_MS = 1_500;
const LABEL_MAX = 40;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SESSION_STATES: readonly string[] = ['connecting', 'open', 'close', 'pairing'] satisfies SessionStatus[];

/** Estado da sessão de uma conta, mais `offline` (sem resposta) e `unknown` (estado que não conhecemos). */
export type InstanceState = SessionStatus | 'offline' | 'unknown';

/** Uma conta como o painel a vê: só o necessário para o seletor. */
export interface InstanceView {
  port: number;
  publicPort: number | null;
  label: string | null;
  /** Sempre `#rrggbb` ou `null`. */
  color: string | null;
  state: InstanceState;
  self: boolean;
}

/** Dependências do diretório: a config desta instância e a sessão dela. */
export interface InstanceDirectoryDeps {
  config: Pick<Config, 'port' | 'account' | 'instances'>;
  wa: Pick<WhatsAppConnection, 'getSessionState'>;
  /** Busca o `/health` de outra instância; lança se ela não responder. Injetável nos testes. */
  fetchHealth?: (port: number) => Promise<unknown>;
}

/** Busca `GET http://127.0.0.1:<porta>/health` com timeout curto e sem seguir redirecionamento. */
async function fetchLocalHealth(port: number): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${port}/health`, {
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function cleanLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().slice(0, LABEL_MAX);
  return text || null;
}

function cleanColor(value: unknown): string | null {
  return typeof value === 'string' && COLOR_RE.test(value) ? value : null;
}

/** Lê o `/health` de outra instância como dado não confiável. */
function fromHealth(health: unknown): Pick<InstanceView, 'label' | 'color' | 'state'> {
  const data = asObject(health);
  if (!data || data.ok !== true) return { label: null, color: null, state: 'offline' };
  const account = asObject(data.account);
  const state = asObject(data.session)?.state;
  return {
    label: cleanLabel(account?.label),
    color: cleanColor(account?.color),
    state: typeof state === 'string' && SESSION_STATES.includes(state) ? (state as SessionStatus) : 'unknown',
  };
}

/** Monta a lista de contas da máquina para `GET /instances`. */
export class InstanceDirectory {
  private readonly fetchHealth: (port: number) => Promise<unknown>;

  constructor(private readonly deps: InstanceDirectoryDeps) {
    this.fetchHealth = deps.fetchHealth ?? fetchLocalHealth;
  }

  /** Lista as contas na ordem de `WA_BRIDGE_INSTANCES`; a própria entra no começo se faltar. */
  async list(): Promise<InstanceView[]> {
    const { config, wa } = this.deps;
    const refs = config.instances.some((i) => i.port === config.port)
      ? config.instances
      : [{ port: config.port, publicPort: null }, ...config.instances];

    return Promise.all(
      refs.map(async (ref): Promise<InstanceView> => {
        if (ref.port === config.port) {
          return {
            ...ref,
            label: cleanLabel(config.account.label),
            color: cleanColor(config.account.color),
            state: wa.getSessionState().state,
            self: true,
          };
        }
        const info = await this.fetchHealth(ref.port).then(fromHealth, () => fromHealth(null));
        return { ...ref, ...info, self: false };
      }),
    );
  }
}
