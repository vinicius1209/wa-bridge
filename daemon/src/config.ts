/**
 * Configuração e paths do wa-bridge.
 * Todo estado de runtime vive sob WA_BRIDGE_HOME e nada é escrito fora dele.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { VERSION } from './version.js';

/**
 * Identidade humana da instância, lida de `$WA_BRIDGE_HOME/account.json` (opcional).
 * Um daemon serve exatamente uma conta; com mais de uma instância rodando, é isto que
 * deixa painel e agentes dizerem de qual número se trata.
 */
export interface AccountInfo {
  /** Nome curto para o painel ("Pessoal", "Trabalho"). */
  label: string | null;
  /** Frase para o agente: o que é este número e quando usá-lo. */
  description: string | null;
  /** Cor de destaque do painel, `#rrggbb`. */
  color: string | null;
  /** Onde fica o token desta instância (para a dica da tela de login do painel). */
  tokenPath: string;
}

/** Janelas de retenção em dias; `0` desliga a limpeza daquele item. */
export interface RetentionConfig {
  /** Mensagens (e a mídia delas) mais velhas que isto saem do banco. */
  messagesDays: number;
  /** Arquivos de mídia no disco; a transcrição continua no banco. */
  mediaDays: number;
  /** `metrics_calls` e rascunhos já finalizados. */
  metricsDays: number;
}

/** Uma instância desta máquina, como vem de `WA_BRIDGE_INSTANCES`. */
export interface InstanceRef {
  /** Porta HTTP do daemon (em 127.0.0.1). */
  port: number;
  /** Porta que a tailnet (ou outro proxy) expõe para esse daemon; `null` se não houver. */
  publicPort: number | null;
}

export interface QuietHours {
  startMinute: number;
  endMinute: number;
  raw: string;
}

export interface Config {
  home: string;
  authDir: string;
  dbPath: string;
  mediaDir: string;
  logFile: string;
  blocklistPath: string;
  modelsDir: string;
  port: number;
  host: '127.0.0.1';
  token: string;
  whisperBin: string;
  whisperModel: string;
  /** Idioma passado ao whisper (`pt`, `en`, ... ou `auto` para detectar). */
  whisperLanguage: string;
  ffmpegBin: string;
  quietHours: QuietHours;
  sendMaxDelayMs: number;
  draftTtlMs: number;
  sendsPerHour: number;
  /** Teto de envios em 24h, somando todas as conversas. */
  sendsPerDay: number;
  /** Envios para quem nunca conversou com o usuário, em 24h; `0` não deixa iniciar conversa. */
  newContactsPerDay: number;
  /** Intervalo mínimo entre dois envios para a mesma conversa; `0` desliga. */
  chatMinIntervalMs: number;
  /** Dias de histórico importados no pareamento (`messaging-history.set`); `0` desliga. */
  historyDays: number;
  /** Teto de mídias processadas (download, transcrição, keyframes) ao mesmo tempo. */
  mediaConcurrency: number;
  /** Nome com que o daemon aparece em "Aparelhos conectados" no celular (só no pareamento). */
  deviceName: string;
  /**
   * Minutos com a conexão aberta sem nenhuma mensagem recebida de outra pessoa até o
   * daemon reconectar para puxar a fila do servidor; `0` desliga.
   */
  stallReconnectMinutes: number;
  retention: RetentionConfig;
  /** Instâncias desta máquina para o seletor de conta do painel; vazia desliga o seletor. */
  instances: InstanceRef[];
  logLevel: string;
  version: string;
  account: AccountInfo;
}

/** Converte "23:00-07:00" em minutos desde a meia-noite. */
function parseQuietHours(raw: string): QuietHours {
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) {
    throw new Error(`WA_QUIET_HOURS inválido: "${raw}" (esperado "HH:MM-HH:MM")`);
  }
  const [, sh, sm, eh, em] = match as unknown as [string, string, string, string, string];
  return {
    startMinute: Number(sh) * 60 + Number(sm),
    endMinute: Number(eh) * 60 + Number(em),
    raw: raw.trim(),
  };
}

/** Até onde o nome do aparelho cabe sem ser cortado na lista do celular. */
const DEVICE_NAME_MAX = 40;

/** Lê `WA_DEVICE_NAME`; ausente ou vazio usa `wa-bridge`, longo demais falha o boot. */
function deviceNameEnv(): string {
  const raw = process.env.WA_DEVICE_NAME?.trim();
  if (!raw) return 'wa-bridge';
  if (raw.length > DEVICE_NAME_MAX) {
    throw new Error(`WA_DEVICE_NAME inválido: "${raw}" (máximo ${DEVICE_NAME_MAX} caracteres)`);
  }
  return raw;
}

/** Lê uma variável inteira `>= min`; ausente usa o default, inválida falha o boot. */
function intEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} inválido: "${raw}" (esperado inteiro >= ${min})`);
  }
  return value;
}

/**
 * Lê `WA_BRIDGE_INSTANCES` (`7788:8443,7789:8444`): porta do daemon e, opcional, a porta
 * pública. Ausente ou vazia vira lista vazia; inválida falha o boot.
 */
export function parseInstances(raw: string | undefined): InstanceRef[] {
  const text = raw?.trim();
  if (!text) return [];
  const invalid = (why: string): Error =>
    new Error(`WA_BRIDGE_INSTANCES inválido: "${text}" (${why}; esperado "7788:8443,7789:8444")`);
  const port = (value: string | undefined): number => {
    if (value === undefined || !/^\d{1,5}$/.test(value)) throw invalid(`porta "${value ?? ''}" mal formada`);
    const n = Number(value);
    if (n < 1 || n > 65535) throw invalid(`porta ${n} fora de 1 a 65535`);
    return n;
  };

  const instances: InstanceRef[] = [];
  const seen = new Set<number>();
  const seenPublic = new Set<number>();
  for (const item of text.split(',')) {
    const parts = item.trim().split(':');
    if (parts.length > 2) throw invalid(`item "${item.trim()}" mal formado`);
    const ref: InstanceRef = { port: port(parts[0]), publicPort: parts.length === 2 ? port(parts[1]) : null };
    if (seen.has(ref.port)) throw invalid(`porta ${ref.port} repetida`);
    if (ref.publicPort !== null && seenPublic.has(ref.publicPort)) throw invalid(`porta ${ref.publicPort} repetida`);
    seen.add(ref.port);
    if (ref.publicPort !== null) seenPublic.add(ref.publicPort);
    instances.push(ref);
  }
  return instances;
}

/** Lê o Bearer token do disco; gera um na primeira execução com chmod 600. */
function loadOrCreateToken(home: string): string {
  const fromEnv = process.env.WA_BRIDGE_TOKEN;
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  const tokenPath = join(home, 'token');
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim();
    if (existing.length > 0) return existing;
  }
  const generated = randomBytes(32).toString('base64url');
  writeFileSync(tokenPath, `${generated}\n`, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  return generated;
}

/** Verdadeiro se o instante informado cai dentro da janela de silêncio. */
export function isQuietHour(config: Config, at: Date): boolean {
  const minute = at.getHours() * 60 + at.getMinutes();
  const { startMinute, endMinute } = config.quietHours;
  // Janela que cruza a meia-noite (ex.: 23:00-07:00).
  if (startMinute > endMinute) return minute >= startMinute || minute < endMinute;
  return minute >= startMinute && minute < endMinute;
}

/** Lê `account.json`. Ausente é o caso normal; inválido falha o boot, para o erro não passar calado. */
function loadAccount(home: string): AccountInfo {
  const path = join(home, 'account.json');
  const account: AccountInfo = { label: null, description: null, color: null, tokenPath: join(home, 'token') };
  if (!existsSync(path)) return account;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`account.json inválido em ${path}: ${(error as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`account.json inválido em ${path}: esperado um objeto`);
  }
  const data = raw as Record<string, unknown>;
  const text = (key: string): string | null => {
    const value = data[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new Error(`account.json: "${key}" precisa ser texto`);
    return value.trim() || null;
  };

  account.label = text('label');
  account.description = text('description');
  account.color = text('color');
  if (account.color && !/^#[0-9a-fA-F]{6}$/.test(account.color)) {
    throw new Error(`account.json: "color" precisa ser #rrggbb (veio "${account.color}")`);
  }
  return account;
}

/** Monta a configuração a partir do ambiente, criando os diretórios de estado. */
export function loadConfig(): Config {
  const home = resolve(process.env.WA_BRIDGE_HOME ?? join(homedir(), '.wa-bridge'));
  const dirs = [home, join(home, 'auth'), join(home, 'media'), join(home, 'logs'), join(home, 'models')];
  for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });

  return {
    home,
    authDir: join(home, 'auth'),
    dbPath: join(home, 'wa.db'),
    mediaDir: join(home, 'media'),
    logFile: join(home, 'logs', 'daemon.log'),
    blocklistPath: join(home, 'blocklist.json'),
    modelsDir: join(home, 'models'),
    port: Number(process.env.WA_BRIDGE_PORT ?? 7788),
    host: '127.0.0.1',
    token: loadOrCreateToken(home),
    whisperBin: process.env.WHISPER_BIN ?? 'whisper-cli',
    whisperModel:
      process.env.WHISPER_MODEL ?? join(home, 'models', 'ggml-large-v3-turbo.bin'),
    whisperLanguage: process.env.WHISPER_LANGUAGE?.trim() || 'pt',
    ffmpegBin: process.env.FFMPEG_BIN ?? 'ffmpeg',
    quietHours: parseQuietHours(process.env.WA_QUIET_HOURS ?? '23:00-07:00'),
    sendMaxDelayMs: Number(process.env.WA_SEND_MAX_DELAY_MS ?? 45_000),
    draftTtlMs: Number(process.env.WA_DRAFT_TTL_MS ?? 300_000),
    sendsPerHour: Number(process.env.WA_SENDS_PER_HOUR ?? 10),
    sendsPerDay: intEnv('WA_SENDS_PER_DAY', 40, 1),
    newContactsPerDay: intEnv('WA_NEW_CONTACTS_PER_DAY', 3, 0),
    chatMinIntervalMs: intEnv('WA_CHAT_MIN_INTERVAL_SECONDS', 30, 0) * 1000,
    historyDays: intEnv('WA_HISTORY_DAYS', 7, 0),
    mediaConcurrency: intEnv('WA_MEDIA_CONCURRENCY', 10, 1),
    deviceName: deviceNameEnv(),
    stallReconnectMinutes: intEnv('WA_STALL_RECONNECT_MINUTES', 15, 0),
    retention: {
      messagesDays: intEnv('WA_RETENTION_MESSAGES_DAYS', 0, 0),
      mediaDays: intEnv('WA_RETENTION_MEDIA_DAYS', 30, 0),
      metricsDays: intEnv('WA_RETENTION_METRICS_DAYS', 30, 0),
    },
    instances: parseInstances(process.env.WA_BRIDGE_INSTANCES),
    logLevel: process.env.LOG_LEVEL ?? 'info',
    version: VERSION,
    account: loadAccount(home),
  };
}

/**
 * Restringe a pasta de estado (e `auth/`) ao dono, com chmod 700.
 *
 * `mkdirSync(..., { mode })` só vale para pasta NOVA: quando o script `./wa-bridge` cria
 * a pasta antes (para os logs), ela nasce com o umask (755) e o banco, a mídia e as
 * conversas ficam legíveis por outros usuários da máquina. Devolve os avisos em vez de
 * lançar: num bind-mount de Docker o chmod pode ser recusado, e isso não pode derrubar o boot.
 */
export function restrictStateDirs(config: Pick<Config, 'home' | 'authDir'>): string[] {
  const warnings: string[] = [];
  for (const dir of [config.home, config.authDir]) {
    try {
      chmodSync(dir, 0o700);
    } catch (error) {
      warnings.push(`não foi possível aplicar chmod 700 em ${dir}: ${(error as Error).message}`);
    }
  }
  return warnings;
}

/**
 * Restringe a pasta de logs (700) e os `.log` dentro dela (600) ao dono.
 *
 * O `launchd.out.log` e o `launchd.err.log` são criados pelo launchd com 644, e versões
 * antigas do daemon deixaram neles as chaves da sessão Signal (ver `obs/signal-console.ts`).
 * Pasta inexistente não é erro (primeiro boot, ou logs fora da home). Devolve avisos em vez
 * de lançar, pelo mesmo motivo de `restrictStateDirs`.
 */
export function restrictLogFiles(logDir: string): string[] {
  if (!existsSync(logDir)) return [];
  const warnings: string[] = [];
  const targets: Array<[string, number]> = [[logDir, 0o700]];
  try {
    for (const name of readdirSync(logDir)) {
      if (name.endsWith('.log')) targets.push([join(logDir, name), 0o600]);
    }
  } catch (error) {
    warnings.push(`não foi possível listar ${logDir}: ${(error as Error).message}`);
  }
  for (const [path, mode] of targets) {
    try {
      chmodSync(path, mode);
    } catch (error) {
      warnings.push(`não foi possível aplicar chmod ${mode.toString(8)} em ${path}: ${(error as Error).message}`);
    }
  }
  return warnings;
}

/**
 * Mascara um JID deixando só os 4 últimos dígitos visíveis.
 *
 * REGRA DE SEGURANÇA: só formata como telefone o que de fato é telefone
 * (`@s.whatsapp.net` / `@c.us`). O WhatsApp hoje endereça muita conversa por LID
 * (`@lid`), que é identificador opaco; formatá-lo como número produz coisas como
 * "+82 27 ****-5740" para um contato brasileiro. O preview do gate existe para o
 * humano RECONHECER o destinatário — número inventado ali é pior que nenhum, porque
 * convida a aprovar com base em informação falsa. Quando houver o telefone real
 * (via `key.senderPn`, guardado em `contacts.phone_jid`), passe ELE para esta função.
 */
export function maskNumber(jid: string): string {
  const [local = '', domain = ''] = jid.split('@');

  if (domain === 'g.us') return 'grupo';
  if (domain === 'broadcast' || domain === 'newsletter') return domain;

  const digits = local.replace(/\D/g, '');

  if (domain !== 's.whatsapp.net' && domain !== 'c.us') {
    const tail = digits.slice(-4);
    return tail.length > 0 ? `sem número (id ****${tail})` : 'sem número';
  }

  if (digits.length <= 4) return digits.length > 0 ? `****${digits}` : '****';
  const tail = digits.slice(-4);
  const country = digits.slice(0, 2);
  const area = digits.length >= 10 ? digits.slice(2, 4) : '';
  return `+${country} ${area} ****-${tail}`.replace(/\s+/g, ' ').trim();
}
