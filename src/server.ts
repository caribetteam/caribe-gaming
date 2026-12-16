import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express from 'express';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const browserDistFolder = join(import.meta.dirname, '../browser');

const app = express();
const angularApp = new AngularNodeAppEngine();

// Toda a API (pedidos, pagamentos, Steam, admin...) fica no backend (pasta backend/).
// O site chama /api relativo; aqui o servidor do site só repassa para o backend.
const BACKEND_URL = (process.env['BACKEND_URL'] || 'http://127.0.0.1:3000').replace(/\/$/, '');
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length']);

app.use('/api', async (req, res) => {
  try {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(key)) continue;
      headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    headers.set('x-forwarded-for', req.ip ?? '');

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const upstream = await fetch(`${BACKEND_URL}${req.originalUrl}`, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
      // necessário para enviar o corpo como stream
      ...(hasBody ? { duplex: 'half' } : {}),
      redirect: 'manual',
    } as RequestInit);

    res.status(upstream.status);
    upstream.headers.forEach((value, key) => {
      if (!HOP_BY_HOP.has(key) && key !== 'content-encoding') res.setHeader(key, value);
    });
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch (error) {
    console.error('Backend indisponível', error);
    res.status(502).json({ error: { code: 'backend_unavailable', message: 'Serviço indisponível. Tente novamente.' } });
  }
});

// Plano B da vitrine (mesmos rewrites do vercel.json): só GET, direto na Steam, e só nas três
// consultas que o site faz (jogos-api.service.ts). Qualquer outro caminho não é repassado,
// para o site não virar um proxy aberto da Steam.
const STEAM_RESERVA: { rota: string; prefixo: string; destino: string }[] = [
  { rota: '/steam/api/appdetails', prefixo: '/steam', destino: 'https://store.steampowered.com' },
  { rota: '/steam/appreviews/:appid', prefixo: '/steam', destino: 'https://store.steampowered.com' },
  { rota: '/webapi/IStoreBrowseService/GetItems/v1', prefixo: '/webapi', destino: 'https://api.steampowered.com' },
];
for (const { rota, prefixo, destino } of STEAM_RESERVA) {
  app.get(rota, async (req, res) => {
    if (req.params['appid'] !== undefined && !/^\d{1,10}$/.test(String(req.params['appid']))) {
      res.status(400).json({ error: { code: 'invalid_steam_query', message: 'Consulta inválida.' } });
      return;
    }
    try {
      const upstream = await fetch(`${destino}${req.originalUrl.slice(prefixo.length)}`, {
        signal: AbortSignal.timeout(10_000),
      });
      res.status(upstream.status);
      res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json');
      res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      res.status(502).json({ error: { code: 'steam_unavailable', message: 'Steam indisponível.' } });
    }
  });
}

app.use(
  express.static(browserDistFolder, {
    maxAge: '1y',
    index: false,
    redirect: false,
  }),
);

app.use((req, res, next) => {
  angularApp
    .handle(req)
    .then((response) => (response ? writeResponseToNodeResponse(response, res) : next()))
    .catch(next);
});

if (isMainModule(import.meta.url) || process.env['pm_id']) {
  const port = process.env['PORT'] || 4000;
  app.listen(port, (error) => {
    if (error) {
      throw error;
    }
    console.log(`Node Express server listening on http://localhost:${port}`);
  });
}

export const reqHandler = createNodeRequestHandler(app);
