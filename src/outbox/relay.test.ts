import { describe, expect, it } from 'vitest';
import { isSupportedVersion, retryDelayMs } from './relay.js';

describe('Relay del outbox', () => {
  it('reintenta con espera creciente hasta un máximo de 5 minutos', () => {
    expect([0, 1, 2, 3].map(retryDelayMs)).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(retryDelayMs(20)).toBe(300_000);
  });

  it('acepta la versión actual del contrato y la anterior, no otras', () => {
    expect(isSupportedVersion(1)).toBe(true);
    expect(isSupportedVersion(0)).toBe(true);
    expect(isSupportedVersion(2)).toBe(false);
  });
});
