import type { NextApiRequest, NextApiResponse } from 'next';

type CatalogRow = Record<string, any>;

const CATALOG_VERIFY_CACHE_MS = 5000;
let catalogVerifyCache: { base: string; at: number; items: CatalogRow[] } | null = null;

function joinUrl(base: string, path: string) {
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

function normalizePath(value: any) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function getItemsFromCatalog(payload: any): CatalogRow[] {
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.catalog)) return payload.catalog;
  if (Array.isArray(payload?.rows)) return payload.rows;
  if (Array.isArray(payload)) return payload;
  return [];
}

function getCatalogPath(row: CatalogRow) {
  return row?.path || row?.material_path || row?.materialPath || row?.file_path || row?.filePath || row?.fullPath || row?.full_path || '';
}

function getCatalogId(row: CatalogRow) {
  return row?.id ?? row?.material_id ?? row?.materialId ?? row?.MaterialID ?? row?.MaterialId;
}

function getRequestedPath(body: any) {
  const explicit = body?.material_path || body?.materialPath || body?.file_path || body?.filePath || body?.full_path || body?.fullPath || '';
  if (explicit) return explicit;

  // Some older clients used `path`; only treat it as a file path if it is a
  // string. An array here normally means folder segments and must not be used
  // as the selected file.
  if (typeof body?.path === 'string') return body.path;
  return '';
}

async function fetchJsonWithTimeout(url: string, init: RequestInit, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { response, json };
  } finally {
    clearTimeout(timer);
  }
}

async function loadCatalogForVerification(base: string, token: string, timeoutMs: number) {
  const now = Date.now();
  if (catalogVerifyCache && catalogVerifyCache.base === base && now - catalogVerifyCache.at < CATALOG_VERIFY_CACHE_MS) {
    return catalogVerifyCache.items;
  }

  const catalogUrl = joinUrl(base, '/api/catalog');
  const { response, json } = await fetchJsonWithTimeout(
    catalogUrl,
    { method: 'GET', headers: { 'X-PRINT-TOKEN': token } },
    timeoutMs,
  );

  if (!response.ok) {
    const message = json?.error || `Could not verify printer catalog (${response.status})`;
    const error = new Error(message) as Error & { status?: number; raw?: any };
    error.status = 502;
    error.raw = json;
    throw error;
  }

  const items = getItemsFromCatalog(json);
  catalogVerifyCache = { base, at: now, items };
  return items;
}

async function resolvePrintBodyAgainstCatalog(args: {
  base: string;
  token: string;
  body: any;
  timeoutMs: number;
}) {
  const requestedPath = normalizePath(getRequestedPath(args.body));
  if (!requestedPath) return args.body;

  const items = await loadCatalogForVerification(args.base, args.token, args.timeoutMs);
  const match = items.find((item) => normalizePath(getCatalogPath(item)) === requestedPath);

  if (!match) {
    const error = new Error('Selected print file is no longer in the current printer catalog. Refresh the Print page and try again.') as Error & { status?: number; raw?: any };
    error.status = 409;
    error.raw = { requestedPath: getRequestedPath(args.body) };
    throw error;
  }

  const resolvedId = getCatalogId(match);
  if (resolvedId === undefined || resolvedId === null || resolvedId === '') {
    const error = new Error('Selected print file was found, but the printer catalog did not include a material id.') as Error & { status?: number; raw?: any };
    error.status = 409;
    error.raw = { requestedPath: getRequestedPath(args.body), matched: match };
    throw error;
  }

  const verifiedPath = getCatalogPath(match);

  return {
    ...args.body,
    // Keep every common field aligned to the verified file path. This avoids
    // a local print service accidentally treating an old folder `path` value as
    // the thing to print.
    path: verifiedPath,
    material_path: verifiedPath,
    materialPath: verifiedPath,
    file_path: verifiedPath,
    filePath: verifiedPath,
    full_path: verifiedPath,
    material_id: resolvedId,
    requested_material_id: args.body?.material_id ?? null,
    resolved_material_id: resolvedId,
    catalog_path_verified: true,
  };
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const base = process.env.PRINT_API_URL;
  const token = process.env.PRINT_API_TOKEN;
  if (!base || !token) return res.status(500).json({ ok: false, error: 'Print API not configured' });

  const action = (req.query.action as string) || 'health';
  const route = action === 'health' ? '/api/health'
    : action === 'catalog' ? '/api/catalog'
    : action === 'print' ? '/api/print'
    : action === 'print-topic' ? '/api/print-topic'
    : '/healthz';
  const url = joinUrl(base, route);

  const timeout = parseInt(process.env.PRINT_PROXY_TIMEOUT_MS || '15000', 10);

  try {
    let body = req.body || {};
    if (req.method === 'POST' && action === 'print') {
      body = await resolvePrintBodyAgainstCatalog({ base, token, body, timeoutMs: timeout });
    }

    const init: RequestInit = {
      method: req.method,
      headers: { 'X-PRINT-TOKEN': token },
    };

    if (req.method === 'POST') {
      (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body || {});
    }

    const { response, json } = await fetchJsonWithTimeout(url, init, timeout);
    return res.status(response.status).json(json);
  } catch (e: any) {
    return res.status(e?.status || 502).json({
      ok: false,
      error: e?.message || 'Bad gateway',
      raw: e?.raw || undefined,
    });
  }
}
