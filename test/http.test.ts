// Retry/backoff do baixarTexto contra servidores locais (sem rede externa).

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { createServer, type Server } from 'node:net';
import { baixarTexto, ehIpLiteral, ErroHttpDefinitivo, validarUrlRedirect } from '../src/lib/http.js';

const RAPIDO = { esperaBaseMs: 1, timeoutMs: 2_000, prazoTotalMs: 10_000 };

let hits = 0;
let roteiro: number[] = [];
let respostaCustom: (() => Response) | null = null;
const http = Bun.serve({
  port: 0,
  fetch() {
    hits++;
    if (respostaCustom) return respostaCustom();
    const status = roteiro.shift() ?? 200;
    return new Response(status === 200 ? 'BEGIN:VCALENDAR' : 'erro', { status });
  },
});
const URL_HTTP = `http://127.0.0.1:${http.port}/feed`;

// Servidor TCP que derruba a conexão assim que ela abre — o que a UFSC faz com o export.
let conexoes = 0;
const reset: Server = createServer((s) => {
  conexoes++;
  s.resetAndDestroy?.() ?? s.destroy();
});
await new Promise<void>((r) => reset.listen(0, '127.0.0.1', r));
const portaReset = (reset.address() as { port: number }).port;

afterAll(() => {
  http.stop(true);
  reset.close();
});

describe('baixarTexto', () => {
  test('5xx/429 são repetidos até dar certo', async () => {
    hits = 0;
    roteiro = [503, 429, 200];
    expect(await baixarTexto(URL_HTTP, RAPIDO)).toBe('BEGIN:VCALENDAR');
    expect(hits).toBe(3);
  });

  test('403 não é repetido e diz que foi bloqueio', async () => {
    hits = 0;
    roteiro = [403];
    const erro = await baixarTexto(URL_HTTP, RAPIDO).catch((e) => e);
    expect(erro).toBeInstanceOf(ErroHttpDefinitivo);
    expect(erro.message).toContain('HTTP 403 (bloqueado');
    expect(hits).toBe(1);
  });

  test('conexão derrubada: repete todas as tentativas e o erro final traz a URL', async () => {
    conexoes = 0;
    const url = `http://127.0.0.1:${portaReset}/x`;
    const erro = await baixarTexto(url, { ...RAPIDO, tentativas: 3 }).catch((e) => e);
    expect(erro).toBeInstanceOf(Error);
    expect(erro.message).toStartWith(`GET ${url} falhou:`);
    expect(conexoes).toBe(3);
  });

  test('prazo total corta as tentativas restantes', async () => {
    hits = 0;
    roteiro = [500, 500, 500, 500];
    const erro = await baixarTexto(URL_HTTP, { tentativas: 4, esperaBaseMs: 400, timeoutMs: 2_000, prazoTotalMs: 300 }).catch(
      (e) => e
    );
    expect(erro.message).toContain('HTTP 500');
    expect(hits).toBe(1);
  });

  test('validarUrlRedirect só permite https em ufsc.br sem IP literal nem credenciais', () => {
    expect(validarUrlRedirect('/event/teste/', 'https://ara.ufsc.br/').toString()).toBe('https://ara.ufsc.br/event/teste/');
    expect(validarUrlRedirect('https://ufsc.br/ok', 'https://noticias.ufsc.br/').toString()).toBe('https://ufsc.br/ok');
    expect(() => validarUrlRedirect('http://noticias.ufsc.br/x', 'https://noticias.ufsc.br/')).toThrow(/protocolo/);
    expect(() => validarUrlRedirect('https://evil.com/x', 'https://noticias.ufsc.br/')).toThrow(/ufsc\.br/);
    expect(() => validarUrlRedirect('https://ufsc.br.evil.com/x', 'https://noticias.ufsc.br/')).toThrow(/ufsc\.br/);
    expect(() => validarUrlRedirect('https://127.0.0.1/x', 'https://noticias.ufsc.br/')).toThrow(/IP literal/);
    expect(() => validarUrlRedirect('https://[::1]/x', 'https://noticias.ufsc.br/')).toThrow(/IP literal/);
    expect(() => validarUrlRedirect('https://user:pass@noticias.ufsc.br/x', 'https://noticias.ufsc.br/')).toThrow(/credenciais/);
    expect(ehIpLiteral('169.254.169.254')).toBe(true);
    expect(ehIpLiteral('[::1]')).toBe(true);
    expect(ehIpLiteral('noticias.ufsc.br')).toBe(false);
  });

  test('redirect bloqueado falha de forma definitiva sem repetir', async () => {
    hits = 0;
    respostaCustom = () => new Response(null, { status: 302, headers: { Location: 'https://evil.com/pwn' } });
    try {
      const erro = await baixarTexto(URL_HTTP, RAPIDO).catch((e) => e);
      expect(erro).toBeInstanceOf(ErroHttpDefinitivo);
      expect(erro.message).toContain('redirecionamento bloqueado');
      expect(hits).toBe(1);
    } finally {
      respostaCustom = null;
    }
  });

  test('redirect em loop para após o limite de saltos', async () => {
    let chamadas = 0;
    const spy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
      chamadas++;
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(null, { status: 302, headers: { Location: `${u}x` } });
    }) as typeof fetch);
    try {
      const erro = await baixarTexto('https://noticias.ufsc.br/a', { ...RAPIDO, maxRedirects: 5 }).catch((e) => e);
      expect(erro).toBeInstanceOf(ErroHttpDefinitivo);
      expect(erro.message).toContain('muitos redirecionamentos');
      expect(chamadas).toBe(6); // inicial + 5 saltos
    } finally {
      spy.mockRestore();
    }
  });

  test('resposta que excede maxBytes é abortada sem repetir', async () => {
    hits = 0;
    respostaCustom = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(600));
            controller.enqueue(new Uint8Array(600));
            controller.close();
          },
        }),
        { status: 200 }
      );
    try {
      const erro = await baixarTexto(URL_HTTP, { ...RAPIDO, maxBytes: 1000 }).catch((e) => e);
      expect(erro).toBeInstanceOf(ErroHttpDefinitivo);
      expect(erro.message).toContain('excede limite');
      expect(hits).toBe(1);
    } finally {
      respostaCustom = null;
    }
  });
});
