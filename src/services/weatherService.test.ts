import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchWeather, getSameDayCachedWeather, updateWeatherLocation } from './weatherService';

const CACHE_KEY = 'sangnav_weather_cache_cma_v3';

test('weather loading requests location without coordinates and reuses coordinates across days', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const values = new Map<string, string>();
  const locationKey = 'sangnav_weather_location_v1';
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  try {
    globalThis.fetch = async (input) => new Response(JSON.stringify(
      String(input).includes('getCurrentCity')
        ? { data: { lat: 28.22, lon: 112.92, cname: '长沙' } }
        : { data: { data: { condition: { temp: '16' } } } }
    ), { headers: { 'Content-Type': 'application/json' } });

    for (const scenario of [
      { state: 'granted', forceRefresh: false, expected: 1 },
      { state: 'granted', forceRefresh: true, expected: 1 },
      { state: 'prompt', forceRefresh: false, expected: 1 },
      { state: 'denied', forceRefresh: false, expected: 1 },
      { state: 'prompt', forceRefresh: true, expected: 1 },
      { state: 'denied', forceRefresh: true, expected: 1 },
      { state: 'unsupported', forceRefresh: false, expected: 1 },
      { state: 'unsupported', forceRefresh: true, expected: 1 },
      { state: 'error', forceRefresh: false, expected: 1 },
      { state: 'timeout', forceRefresh: false, expected: 1 },
      { state: 'unavailable', forceRefresh: false, expected: 0 },
    ]) {
      values.clear();
      values.set(CACHE_KEY, JSON.stringify({
        cachedAt: yesterday.getTime(),
        forecast: Array.from({ length: 15 }, () => ({})),
      }));
      let locationRequests = 0;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          permissions: scenario.state === 'unsupported' ? undefined : {
            query: async () => {
              if (scenario.state === 'error') throw new Error('permission query failed');
              return { state: scenario.state };
            },
          },
          geolocation: scenario.state === 'unavailable' ? undefined : {
            getCurrentPosition: (success: PositionCallback, error: PositionErrorCallback) => {
              locationRequests += 1;
              if (scenario.state === 'denied') error({ code: 1 } as GeolocationPositionError);
              else if (scenario.state === 'timeout') error({ code: 3 } as GeolocationPositionError);
              else success({ coords: { latitude: 31.23, longitude: 121.47 } } as GeolocationPosition);
            },
          },
        },
      });
      const weather = await fetchWeather({ forceRefresh: scenario.forceRefresh });
      assert.equal(weather.fetchStatus, 'fresh');
      assert.equal(locationRequests, scenario.expected, JSON.stringify(scenario));
      values.set(locationKey, JSON.stringify({ lat: 31.23, lon: 121.47 }));
      values.delete(CACHE_KEY);
      await fetchWeather({ forceRefresh: scenario.forceRefresh });
      assert.equal(locationRequests, scenario.expected, 'cached coordinates avoid another request');
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  }
});

test('updated location persists independently and survives permission changes and failures', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const values = new Map<string, string>();
  const requests: string[] = [];
  const locationKey = 'sangnav_weather_location_v1';
  let permission = 'prompt';
  let failLocation = false;
  let locationErrorCode = 1;
  let failIp = false;
  let failStorage = false;
  let locationRequests = 0;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failStorage) throw new Error('storage unavailable');
        values.set(key, value);
      },
      removeItem: (key: string) => values.delete(key),
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      permissions: { query: async () => ({ state: permission }) },
      geolocation: {
        getCurrentPosition: (success: PositionCallback, error: PositionErrorCallback, options: PositionOptions) => {
          locationRequests += 1;
          assert.equal(options.timeout, 10000);
          if (failLocation) error({ code: locationErrorCode } as GeolocationPositionError);
          else success({ coords: { latitude: 31.234, longitude: 121.473 } } as GeolocationPosition);
        },
      },
    },
  });
  try {
    globalThis.fetch = async (input) => {
      requests.push(String(input));
      return new Response(JSON.stringify(String(input).includes('getCurrentCity')
        ? { data: { lat: failIp ? null : 28.22, lon: 112.92 } }
        : { data: { data: { condition: { temp: '16' } } } }),
      { headers: { 'Content-Type': 'application/json' } });
    };
    const location = await updateWeatherLocation();
    const coordinates = { lat: 31.23, lon: 121.47 };
    assert.deepEqual(location, { ...coordinates, source: 'geolocation' });
    assert.deepEqual(JSON.parse(values.get(locationKey)!), coordinates);
    await fetchWeather({ forceRefresh: true, ...location });
    assert.equal(locationRequests, 1);
    assert.ok(requests.at(-1)?.includes('lat=31.23&lon=121.47'));

    values.delete(CACHE_KEY);
    await fetchWeather();
    assert.equal(locationRequests, 1);
    assert.ok(requests.at(-1)?.includes('lat=31.23&lon=121.47'));
    assert.ok(requests.every((url) => !url.includes('getCurrentCity')));

    failLocation = true;
    const ipLocation = await updateWeatherLocation();
    assert.deepEqual(ipLocation, { lat: 28.22, lon: 112.92, source: 'ip' });
    assert.deepEqual(JSON.parse(values.get(locationKey)!), coordinates);
    await fetchWeather({ forceRefresh: true, ...ipLocation });
    assert.ok(requests.at(-1)?.includes('lat=28.22&lon=112.92'));
    for (const code of [2, 3]) {
      locationErrorCode = code;
      assert.deepEqual(await updateWeatherLocation(), ipLocation);
      assert.deepEqual(JSON.parse(values.get(locationKey)!), coordinates);
    }
    failIp = true;
    await assert.rejects(updateWeatherLocation(), /IP 定位暂不可用/);
    assert.deepEqual(JSON.parse(values.get(locationKey)!), coordinates);
    failIp = false;
    permission = 'granted';
    await fetchWeather({ forceRefresh: true });
    assert.ok(requests.at(-1)?.includes('lat=31.23&lon=121.47'));

    failLocation = false;
    failStorage = true;
    await assert.rejects(updateWeatherLocation(), /无法保存位置/);
    failStorage = false;
    values.delete(locationKey);
    await fetchWeather({ forceRefresh: true });
    assert.deepEqual(JSON.parse(values.get(locationKey)!), coordinates);

    permission = 'prompt';
    failLocation = true;
    for (const invalid of ['{', '{"lat":91,"lon":121}', '{"lat":"31","lon":121}', '{"lat":31,"lon":181}']) {
      values.set(locationKey, invalid);
      await fetchWeather({ forceRefresh: true });
      assert.ok(requests.at(-1)?.includes('lat=28.22&lon=112.92'));
    }
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    assert.deepEqual(await updateWeatherLocation(), ipLocation);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of [
      ['localStorage', originalStorage], ['navigator', originalNavigator],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('weather refresh distinguishes fresh responses from stale and fallback data', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      data: {
        data: {
          condition: { temp: '16', condition: '阴' },
          forecast: Array.from({ length: 15 }, (_, index) => ({
            predictDate: `2026-11-${String(index + 1).padStart(2, '0')}`,
          })),
          hourly: [
            { hour: '9', windDir: 'NNE', windlevel: '2' },
            { hour: '10', windDir: 'N', windlevel: 0 },
          ],
        },
      },
    }), { headers: { 'Content-Type': 'application/json' } });

    const fresh = await fetchWeather({ lat: 28.22, lon: 112.92, forceRefresh: true });
    assert.equal(fresh.fetchStatus, 'fresh');
    assert.equal(fresh.hourly?.[0].windDir, '北偏东风 2级');
    assert.equal(fresh.hourly?.[1].windDir, '北风 0级');

    values.set(CACHE_KEY, JSON.stringify({
      ...fresh,
      fetchStatus: 'fresh',
      cachedAt: Date.now(),
      current: { ...fresh.current, temperature: 12 },
    }));
    assert.equal(getSameDayCachedWeather()?.current.temperature, 12);

    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    values.set(CACHE_KEY, JSON.stringify({ ...fresh, cachedAt: yesterday.getTime() }));
    assert.equal(getSameDayCachedWeather(), null);

    values.set(CACHE_KEY, JSON.stringify({
      ...fresh,
      fetchStatus: 'fresh',
      cachedAt: Date.now(),
      current: { ...fresh.current, temperature: 12 },
    }));
    globalThis.fetch = async () => { throw new Error('offline'); };

    const stale = await fetchWeather({ lat: 28.22, lon: 112.92, forceRefresh: true });
    assert.equal(stale.fetchStatus, 'stale');
    assert.equal(stale.current.temperature, 12);

    values.delete(CACHE_KEY);
    const fallback = await fetchWeather({ lat: 28.22, lon: 112.92, forceRefresh: true });
    assert.equal(fallback.fetchStatus, 'fallback');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});