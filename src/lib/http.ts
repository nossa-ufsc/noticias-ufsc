// Rede: segue redirects, UA de browser (sites da UFSC variam por UA), timeout
// generoso e retry com backoff exponencial + jitter — os runners do GitHub ficam nos EUA.
//
// Desde 2026-09-28 o export iCal da Agecom ora não conecta (timeout de ~2 min do SO),
// ora leva RST na hora (filtro na frente do nginx da UFSC). Por isso há um prazo TOTAL
// por URL: sem ele, 4 tentativas de connect-timeout seguravam o job por ~10 min.

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export type OpcoesHttp = {
  tentativas?: number;
  /** Timeout de cada tentativa (conexão + corpo). */
  timeoutMs?: number;
  /** Espera antes da 2ª tentativa; depois multiplica por 3 (±50% de jitter). */
  esperaBaseMs?: number;
  /** Teto de tempo somando todas as tentativas e esperas. */
  prazoTotalMs?: number;
  accept?: string;
  /** Limite máximo de bytes descomprimidos aceitos na resposta. */
  maxBytes?: number;
  /** Máximo de redirecionamentos seguidos por tentativa. */
  maxRedirects?: number;
};

export const MAX_BYTES_ICAL = 25 * 1024 * 1024;
export const MAX_BYTES_HTML = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 5;

// O export da Agecom (~8 MB, gerado na hora) já passou de 90 s a partir dos runners.
const PADRAO: Required<OpcoesHttp> = {
  tentativas: 4,
  timeoutMs: 240_000,
  esperaBaseMs: 5_000,
  prazoTotalMs: 6 * 60_000,
  accept: 'text/calendar,*/*',
  maxBytes: MAX_BYTES_ICAL,
  maxRedirects: MAX_REDIRECTS,
};

/** 4xx (exceto 429) e violações de segurança/limite: repetir não adianta. */
export class ErroHttpDefinitivo extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
    detalhe?: string
  ) {
    const sufixo = detalhe ? ` (${detalhe})` : status === 403 ? ' (bloqueado pelo servidor)' : '';
    super(`GET ${url} -> HTTP ${status}${sufixo}`);
  }
}

export function ehIpLiteral(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (!h) return true;
  if (h.startsWith('[') || h.includes(':')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  if (/^\d+$/.test(h)) return true;
  return false;
}

export function validarUrlRedirect(location: string, atual: string): URL {
  let destino: URL;
  try {
    destino = new URL(location, atual);
  } catch {
    throw new Error('Location inválido');
  }
  if (destino.protocol !== 'https:') {
    throw new Error(`protocolo não permitido: ${destino.protocol}`);
  }
  if (destino.username || destino.password) {
    throw new Error('credenciais na URL não são permitidas');
  }
  const host = destino.hostname.toLowerCase();
  if (ehIpLiteral(host)) {
    throw new Error(`IP literal não permitido: ${host}`);
  }
  if (host !== 'ufsc.br' && !host.endsWith('.ufsc.br')) {
    throw new Error(`host fora de ufsc.br: ${host}`);
  }
  return destino;
}

async function lerTextoLimitado(
  res: Response,
  maxBytes: number,
  url: string,
  controller: AbortController
): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let texto = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        await reader.cancel().catch(() => {});
        throw new ErroHttpDefinitivo(url, res.status, `resposta excede limite de ${maxBytes} bytes`);
      }
      texto += decoder.decode(value, { stream: true });
    }
    texto += decoder.decode();
    return texto;
  } finally {
    reader.releaseLock();
  }
}

/** "ECONNRESET: The socket connection…" — o Bun às vezes põe o código na mensagem, às vezes não. */
export function descreverErro(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === 'TimeoutError') return 'timeout';
  const code = (e as Error & { code?: string }).code;
  const texto = e.message.replace(/\. For more information, pass `verbose: true`.*$/, '');
  return code && !texto.startsWith(code) ? `${code}: ${texto}` : texto;
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function baixarTexto(url: string, opcoes: OpcoesHttp = {}): Promise<string> {
  const o = { ...PADRAO, ...opcoes };
  const inicio = Date.now();
  let ultimoErro: Error = new Error(`GET ${url}: nenhuma tentativa`);
  for (let tentativa = 1; tentativa <= o.tentativas; tentativa++) {
    const restante = o.prazoTotalMs - (Date.now() - inicio);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, Math.min(o.timeoutMs, restante)))]);
    try {
      let atual = url;
      let res!: Response;
      for (let hop = 0; ; hop++) {
        res = await fetch(atual, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'pt-BR,pt;q=0.9', Accept: o.accept },
          redirect: 'manual',
          signal,
        });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          if (hop >= o.maxRedirects) {
            throw new ErroHttpDefinitivo(atual, res.status, `muitos redirecionamentos (máx. ${o.maxRedirects})`);
          }
          const location = res.headers.get('location');
          if (!location) {
            throw new ErroHttpDefinitivo(atual, res.status, 'redirecionamento sem cabeçalho Location');
          }
          let proximo: URL;
          try {
            proximo = validarUrlRedirect(location, atual);
          } catch (err) {
            throw new ErroHttpDefinitivo(atual, res.status, `redirecionamento bloqueado: ${descreverErro(err)}`);
          }
          atual = proximo.toString();
          continue;
        }
        break;
      }
      if (res.ok) return await lerTextoLimitado(res, o.maxBytes, atual, controller);
      await res.body?.cancel().catch(() => {});
      if (res.status < 500 && res.status !== 429) throw new ErroHttpDefinitivo(atual, res.status);
      ultimoErro = new Error(`GET ${atual} -> HTTP ${res.status}`);
    } catch (e) {
      if (e instanceof ErroHttpDefinitivo) throw e;
      ultimoErro = new Error(`GET ${url} falhou: ${descreverErro(e)}`);
    }
    if (tentativa === o.tentativas) break;
    const espera = Math.round(o.esperaBaseMs * 3 ** (tentativa - 1) * (0.5 + Math.random()));
    if (Date.now() - inicio + espera >= o.prazoTotalMs) {
      console.error(`⚠ Prazo de ${Math.round(o.prazoTotalMs / 1000)} s esgotado para ${url}`);
      break;
    }
    console.error(
      `⚠ Tentativa ${tentativa}/${o.tentativas}: ${ultimoErro.message}; nova tentativa em ${Math.round(espera / 1000)} s…`
    );
    await dormir(espera);
  }
  throw ultimoErro;
}
