/**
 * Cala o que a libsignal (dependência do Baileys) escreve direto no `console`.
 *
 * Ela imprime a sessão Signal inteira em "Closing session:", "Opening session:" e afins,
 * com `privKey`, `rootKey` e `chainKey` em claro. Com o daemon rodando como serviço, isso
 * vai parar no `launchd.out.log`: a chave de cada conversa gravada num arquivo de log. O
 * logger do daemon não alcança essas linhas, porque não passam por ele.
 *
 * As mensagens conhecidas viram uma linha de `debug` sem o objeto da sessão; o resto do
 * console segue igual.
 */
import type { Logger } from 'pino';

/** Prefixos das mensagens da libsignal (`session_record.js`, `session_builder.js`, `session_cipher.js`). */
const SIGNAL_PREFIXES = [
  'Closing session',
  'Opening session',
  'Removing old closed session',
  'Session already closed',
  'Session already open',
  'Migrating session to',
  'Closing open session in favor of incoming prekey bundle',
  'Decrypted message with closed session',
  'Failed to decrypt message with any known session',
  'Session error:',
  'V1 session storage migration error',
] as const;

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';
const METHODS: readonly ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];

/** Prefixo da libsignal com que a mensagem começa, ou `null` se não for dela. */
export function signalPrefixOf(first: unknown): string | null {
  if (typeof first !== 'string') return null;
  return SIGNAL_PREFIXES.find((prefix) => first.startsWith(prefix)) ?? null;
}

/**
 * Troca os métodos do `console` por versões que descartam as mensagens da libsignal.
 * Devolve a função que restaura o `console` original (usada nos testes).
 */
export function silenceSignalConsole(log: Logger, target: Console = console): () => void {
  const originals = new Map<ConsoleMethod, Console[ConsoleMethod]>();
  for (const method of METHODS) {
    const original = target[method];
    originals.set(method, original);
    target[method] = (...args: unknown[]) => {
      const prefix = signalPrefixOf(args[0]);
      if (prefix === null) {
        original.apply(target, args);
        return;
      }
      log.debug({ module: 'libsignal', aviso: prefix }, 'mensagem da libsignal suprimida (continha a sessão)');
    };
  }
  return () => {
    for (const [method, original] of originals) target[method] = original;
  };
}
