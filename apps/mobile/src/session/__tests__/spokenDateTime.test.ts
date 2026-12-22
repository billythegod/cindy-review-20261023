import { afterEach, describe, expect, it, vi } from 'vitest';

import { spokenDateTime } from '../spokenDateTime';

const timestamps = [
  0,
  -1,
  Date.UTC(1900, 0, 1, 0, 30, 5, 123),
  Date.UTC(1969, 6, 20, 20, 17, 40),
  Date.UTC(1999, 11, 31, 23, 59, 59, 999),
  Date.UTC(2026, 2, 8, 6, 30),
  Date.UTC(2026, 11, 22, 8, 0, 0),
  Date.UTC(9999, 11, 31, 23, 59, 59),
];

describe('spokenDateTime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['en', 'de', 'zh-CN', 'ja'])('reads the same as toLocaleString in %s', (language) => {
    expect(timestamps.map((timestamp) => spokenDateTime(timestamp, language)))
      .toEqual(timestamps.map((timestamp) => new Date(timestamp).toLocaleString(language)));
  });

  it('speaks nothing for a date that is not valid', () => {
    expect(spokenDateTime(Number.NaN, 'en')).toBe('');
    expect(spokenDateTime(Number.POSITIVE_INFINITY, 'zh-CN')).toBe('');
    expect(spokenDateTime(9e15, 'ja')).toBe('');
  });

  it('builds one formatter per language', () => {
    const construct = vi.spyOn(Intl, 'DateTimeFormat');

    for (const timestamp of timestamps) {
      spokenDateTime(timestamp, 'fr');
      spokenDateTime(timestamp, 'ko');
    }

    expect(construct).toHaveBeenCalledTimes(2);
  });
});
