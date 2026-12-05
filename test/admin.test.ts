import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { podarEventos } from '../src/lib/admin.js';

const origUrl = process.env.EVENTS_ADMIN_URL;
const origToken = process.env.EVENTS_ADMIN_TOKEN;

afterEach(() => {
  if (origUrl === undefined) delete process.env.EVENTS_ADMIN_URL;
  else process.env.EVENTS_ADMIN_URL = origUrl;
  if (origToken === undefined) delete process.env.EVENTS_ADMIN_TOKEN;
  else process.env.EVENTS_ADMIN_TOKEN = origToken;
});

describe('admin', () => {
  test('rejeita EVENTS_ADMIN_URL sem HTTPS ou inválida', async () => {
    process.env.EVENTS_ADMIN_TOKEN = 'tok';
    process.env.EVENTS_ADMIN_URL = 'http://example.com/events-admin';
    expect(podarEventos(['ara'], [])).rejects.toThrow(/HTTPS/);

    process.env.EVENTS_ADMIN_URL = 'nao-e-url';
    expect(podarEventos(['ara'], [])).rejects.toThrow(/inválida/);
  });

  test('chama fetch com redirect: error', async () => {
    process.env.EVENTS_ADMIN_TOKEN = 'tok';
    process.env.EVENTS_ADMIN_URL = 'https://example.supabase.co/functions/v1/events-admin';
    let initRecebido: RequestInit | undefined;
    const spy = spyOn(globalThis, 'fetch').mockImplementation((async (_input: unknown, init?: RequestInit) => {
      initRecebido = init;
      return new Response(JSON.stringify({ ok: true, output: 'ok' }), { status: 200 });
    }) as typeof fetch);
    try {
      expect(await podarEventos(['ara'], ['ara:1'])).toBe('ok');
      expect(initRecebido?.redirect).toBe('error');
    } finally {
      spy.mockRestore();
    }
  });
});
