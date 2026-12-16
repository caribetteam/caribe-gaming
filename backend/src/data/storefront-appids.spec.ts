import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STOREFRONT_APPIDS } from './storefront-appids.js';

describe('STOREFRONT_APPIDS', () => {
  it('matches the CATALOGO of the site (run `node scripts/sync-catalog.mjs` if this fails)', () => {
    const source = readFileSync(new URL('../../../src/app/core/models/jogo.ts', import.meta.url), 'utf8');
    const catalog = source.slice(source.indexOf('export const CATALOGO'));
    const appids = [...new Set([...catalog.matchAll(/appid:\s*(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    expect(appids.length).toBeGreaterThan(0);
    expect([...STOREFRONT_APPIDS]).toEqual(appids);
  });
});
