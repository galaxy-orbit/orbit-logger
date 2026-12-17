import { describe, test, expect, spyOn, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  LoggerModule,
  LoggerService,
  ConsoleTransport,
  FileTransport,
  RequestLoggerMiddleware,
  createRequestLoggerMiddleware,
  InjectLogger,
  getInjectLoggerMetadata,
  LogBuffer,
  getGlobalLogBuffer,
  setGlobalLogBuffer,
  PrettyFormatter,
  JsonFormatter,
  LOGGER_OPTIONS,
  type LogEntry,
  type LogTransport,
} from './index';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function captureTransports(): { entries: LogEntry[]; transport: LogTransport } {
  const entries: LogEntry[] = [];
  return {
    entries,
    transport: { log: (entry) => { entries.push(entry); } },
  };
}

describe('LoggerModule wiring', () => {
  test('forRoot provides options + LoggerService and is global by default', () => {
    const dyn = LoggerModule.forRoot({ level: 'debug', context: 'root' });
    expect(dyn.global).toBe(true);
    expect(dyn.module).toBe(LoggerModule);
    const tokens = dyn.providers!.map((p: any) => (typeof p === 'function' ? p : p.provide));
    expect(tokens).toContain(LOGGER_OPTIONS);
    expect(tokens).toContain(LoggerService);
    expect(dyn.exports).toContain(LoggerService);
    expect(dyn.exports).toContain(LOGGER_OPTIONS);
    expect((dyn.providers!.find((p: any) => (p as any).provide === LOGGER_OPTIONS) as any).useValue).toEqual({
      level: 'debug',
      context: 'root',
    });
  });

  test('forRoot defaults and global: false', () => {
    const dyn = LoggerModule.forRoot();
    expect(dyn.global).toBe(true);
    const nonGlobal = LoggerModule.forRoot({ global: false });
    expect(nonGlobal.global).toBe(false);
  });

  test('forRootAsync builds options factory and respects inject/global', async () => {
    const dyn = LoggerModule.forRootAsync({
      inject: ['CONFIG'],
      useFactory: async (_config: any) => ({ level: 'warn', context: 'async-svc' }),
      global: false,
    });
    expect(dyn.global).toBe(false);
    const optionsProvider = dyn.providers!.find((p: any) => p.provide === LOGGER_OPTIONS) as any;
    expect(optionsProvider.inject).toEqual(['CONFIG']);
    const options = await optionsProvider.useFactory({});
    expect(options).toEqual({ level: 'warn', context: 'async-svc' });

    const bare = LoggerModule.forRootAsync({ useFactory: () => ({}) });
    expect(bare.global).toBe(true);
    expect((bare.providers!.find((p: any) => p.provide === LOGGER_OPTIONS) as any).inject).toEqual([]);
  });

  test('forFeature builds a child logger provider bound to the context', () => {
    const dyn = LoggerModule.forFeature('orders');
    expect(dyn.global).toBeUndefined();
    const provider = dyn.providers![0] as any;
    expect(provider.provide).toBe('LOGGER_orders');
    expect(provider.inject).toEqual([LoggerService]);
    expect(dyn.exports).toEqual(['LOGGER_orders']);

    const captured = captureTransports();
    const root = new LoggerService({ level: 'debug', transports: [captured.transport], buffer: false });
    const child = provider.useFactory(root);
    expect(child).toBeInstanceOf(LoggerService);
    child.info('from feature');
    expect(captured.entries[0].context).toBe('orders');
  });
});

describe('LoggerService — constructor options and formatting', () => {
  test('defaults to info level, pretty formatter, console transport, and global buffer', () => {
    const spy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const logger = new LoggerService();
      logger.debug('hidden');
      logger.info('visible', { a: 1 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toContain('visible');
      expect(getGlobalLogBuffer().entries({ q: 'visible' }).length).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('json formatter when prettyPrint is false, custom formatter, custom transports', () => {
    const captured = captureTransports();
    const logger = new LoggerService({
      prettyPrint: false,
      colorize: false,
      transports: [captured.transport],
      buffer: false,
      level: 'trace',
      timestampFormat: 'unix',
    });
    logger.trace('trace-msg');
    logger.debug('debug-msg');
    logger.warn('warn-msg');
    logger.error('error-msg');
    logger.fatal('fatal-msg');
    expect(captured.entries.map((e) => e.level)).toEqual(['trace', 'debug', 'warn', 'error', 'fatal']);
    expect(captured.entries[0].timestamp).toMatch(/^\d+$/);

    const customEntries: LogEntry[] = [];
    const custom = new LoggerService({
      formatter: { format: (entry) => `CUSTOM:${entry.level}:${entry.message}` },
      transports: [{ log: (_entry, _message) => { customEntries.push(_entry); } }],
      buffer: false,
    });
    custom.info('hello');
    expect(customEntries[0].level).toBe('info');
  });

  test('locale timestamp format and error object handling', () => {
    const captured = captureTransports();
    const logger = new LoggerService({
      transports: [captured.transport],
      buffer: false,
      level: 'trace',
      timestampFormat: 'locale',
    });
    logger.error('failed', new Error('boom'), { extra: 1 });
    expect(captured.entries[0].error?.name).toBe('Error');
    expect(captured.entries[0].error?.message).toBe('boom');
    expect(captured.entries[0].error?.stack).toBeTruthy();
    expect(captured.entries[0].data).toEqual({ extra: 1 });
    expect(Number.isNaN(Date.parse(captured.entries[0].timestamp))).toBe(false);

    logger.error('structured', { code: 500 });
    expect(captured.entries[1].data).toEqual({ code: 500 });
    expect(captured.entries[1].error).toBeUndefined();

    logger.fatal('fatal error', new Error('fatal boom'));
    expect(captured.entries[2].level).toBe('fatal');
    expect(captured.entries[2].error?.message).toBe('fatal boom');

    logger.fatal('fatal data', { reason: 'x' });
    expect(captured.entries[3].data).toEqual({ reason: 'x' });
  });

  test('setContext / setCorrelationId are chainable and child inherits or overrides', () => {
    const captured = captureTransports();
    const root = new LoggerService({
      transports: [captured.transport],
      buffer: false,
      level: 'trace',
    });
    expect(root.setContext('root')).toBe(root);
    expect(root.setCorrelationId('corr-root')).toBe(root);
    root.info('root-line');

    const child = root.child('child');
    child.info('child-line');
    const childOverride = root.child('child2', 'corr-child');
    childOverride.info('override-line');

    expect(captured.entries[0]).toMatchObject({ context: 'root', correlationId: 'corr-root' });
    expect(captured.entries[1]).toMatchObject({ context: 'child', correlationId: 'corr-root' });
    expect(captured.entries[2]).toMatchObject({ context: 'child2', correlationId: 'corr-child' });
  });

  test('child of a logger without correlation id keeps undefined', () => {
    const captured = captureTransports();
    const root = new LoggerService({ transports: [captured.transport], buffer: false });
    const child = root.child('sub');
    child.info('x');
    expect(captured.entries[0].correlationId).toBeUndefined();
  });

  test('startTimer returns elapsed ms and time() logs sync/async successes and failures', async () => {
    const captured = captureTransports();
    const logger = new LoggerService({
      transports: [captured.transport],
      buffer: false,
      level: 'debug',
    });

    const stop = logger.startTimer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stop()).toBeGreaterThanOrEqual(4);

    const syncValue = logger.time('sync-label', () => 21 * 2);
    expect(syncValue).toBe(42);
    expect(captured.entries[0].message).toBe('sync-label');
    expect(typeof captured.entries[0].data?.duration).toBe('number');

    const asyncValue = await logger.time('async-label', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return 'done';
    });
    expect(asyncValue).toBe('done');
    expect(captured.entries[1].message).toBe('async-label');

    await expect(logger.time('async-fail', async () => {
      throw new Error('async time failure');
    })).rejects.toThrow('async time failure');
    expect(captured.entries[2].level).toBe('error');
    expect(captured.entries[2].error?.message).toBe('async time failure');

    expect(() => logger.time('sync-fail', () => {
      throw new Error('sync time failure');
    })).toThrow('sync time failure');
    expect(captured.entries[3].level).toBe('error');
  });
});

describe('ConsoleTransport', () => {
  test('routes each level to the matching console method', () => {
    const spies = {
      trace: spyOn(console, 'trace').mockImplementation(() => {}),
      debug: spyOn(console, 'debug').mockImplementation(() => {}),
      log: spyOn(console, 'log').mockImplementation(() => {}),
      warn: spyOn(console, 'warn').mockImplementation(() => {}),
      error: spyOn(console, 'error').mockImplementation(() => {}),
    };
    try {
      const transport = new ConsoleTransport();
      const entry = (level: any): LogEntry => ({ level, message: 'm', timestamp: new Date().toISOString() });
      transport.log(entry('trace'), 'trace-line');
      transport.log(entry('debug'), 'debug-line');
      transport.log(entry('info'), 'info-line');
      transport.log(entry('warn'), 'warn-line');
      transport.log(entry('error'), 'error-line');
      transport.log(entry('fatal'), 'fatal-line');
      expect(spies.trace).toHaveBeenCalledWith('trace-line');
      expect(spies.debug).toHaveBeenCalledWith('debug-line');
      expect(spies.log).toHaveBeenCalledWith('info-line');
      expect(spies.warn).toHaveBeenCalledWith('warn-line');
      expect(spies.error).toHaveBeenCalledWith('error-line');
      expect(spies.error).toHaveBeenCalledWith('fatal-line');
    } finally {
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });
});

describe('LoggerService + transports', () => {
  test('writes entries through a custom transport in order', () => {
    const messages: string[] = [];
    const logger = new LoggerService({
      transports: [{ log: (_entry, formatted) => { messages.push(formatted); } }],
      prettyPrint: false,
      buffer: false,
    });
    logger.info('first');
    logger.warn('second');
    expect(messages).toHaveLength(2);
    const parsed = JSON.parse(messages[0]);
    expect(parsed.message).toBe('first');
  });
});

describe('FileTransport behaviour', () => {
  test('creates parent directory, buffers, flushes to disk, and close clears interval', async () => {
    const dir = makeTempDir('orbit-logger-');
    const file = join(dir, 'nested', 'app.log');
    const transport = new FileTransport({ filename: file });
    try {
      expect(existsSync(join(dir, 'nested'))).toBe(true);
      const entry: LogEntry = { level: 'info', message: 'file-entry', timestamp: new Date().toISOString() };
      await transport.log(entry, 'line-one');
      await transport.log(entry, 'line-two');
      await transport.flush();
      const content = readFileSync(file, 'utf8');
      expect(content).toBe('line-one\nline-two\n');
    } finally {
      transport.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  test('rotates when size limit is exceeded and keeps maxFiles', async () => {
    const dir = makeTempDir('orbit-logger-rotate-');
    const file = join(dir, 'rotate.log');
    writeFileSync(file, 'seed-content');
    const transport = new FileTransport({ filename: file, maxSize: 20, maxFiles: 2 });
    try {
      const entry: LogEntry = { level: 'info', message: 'm', timestamp: new Date().toISOString() };
      await transport.log(entry, 'x'.repeat(15));
      await transport.flush(); // triggers rotation (currentSize read async may be 0; force via repeated writes)
      await transport.log(entry, 'y'.repeat(25));
      await transport.flush();
      await transport.log(entry, 'z'.repeat(25));
      await transport.flush();
      await transport.log(entry, 'w'.repeat(25));
      await transport.flush();
      expect(existsSync(file)).toBe(true);
      // At most maxFiles backups are kept (files .1 and .2)
      expect(existsSync(file + '.1')).toBe(true);
      expect(existsSync(file + '.2')).toBe(true);
      expect(existsSync(file + '.3')).toBe(false);
    } finally {
      transport.close();
    }
  });

  test('auto-flush interval writes buffered entries and close flushes remaining', async () => {
    const dir = makeTempDir('orbit-logger-auto-');
    const file = join(dir, 'auto.log');
    const transport = new FileTransport({ filename: file });
    const entry: LogEntry = { level: 'info', message: 'auto', timestamp: new Date().toISOString() };
    try {
      await transport.log(entry, 'auto-line');
      await new Promise((resolve) => setTimeout(resolve, 1150));
      expect(readFileSync(file, 'utf8')).toContain('auto-line');
      await transport.log(entry, 'close-line');
      transport.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(readFileSync(file, 'utf8')).toContain('close-line');
    } finally {
      transport.close();
    }
  });

  test('flush is a no-op for empty buffer and reports write failures without throwing', async () => {
    const dir = makeTempDir('orbit-logger-fail-');
    // Point at an existing directory so appendFile fails.
    const transport = new FileTransport({ filename: dir });
    const originalError = console.error;
    const errors: any[] = [];
    console.error = (...args: any[]) => errors.push(args);
    try {
      await transport.flush();
      const entry: LogEntry = { level: 'info', message: 'm', timestamp: new Date().toISOString() };
      await transport.log(entry, 'will-fail');
      await transport.flush();
      expect(errors.length).toBeGreaterThanOrEqual(1);
    } finally {
      console.error = originalError;
      transport.close();
    }
  });

  test('auto-flushes when buffer reaches 100 lines', async () => {
    const dir = makeTempDir('orbit-logger-bulk-');
    const file = join(dir, 'bulk.log');
    const transport = new FileTransport({ filename: file });
    try {
      const entry: LogEntry = { level: 'info', message: 'm', timestamp: new Date().toISOString() };
      for (let i = 0; i < 100; i++) {
        await transport.log(entry, `bulk-${i}`);
      }
      // Wait for the async flush triggered at line 100.
      await new Promise((resolve) => setTimeout(resolve, 100));
      await transport.flush();
      const content = readFileSync(file, 'utf8');
      expect(content).toContain('bulk-0');
      expect(content).toContain('bulk-99');
    } finally {
      transport.close();
    }
  });
});

describe('RequestLoggerMiddleware', () => {
  function buildLogger() {
    const captured = captureTransports();
    const logger = new LoggerService({
      transports: [captured.transport],
      buffer: false,
      level: 'trace',
    });
    return { logger, entries: captured.entries };
  }

  test('logs request + response and echoes correlation id header', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger);
    const res = await mw.use(
      new Request('http://localhost/users?page=2', {
        headers: { 'x-request-id': 'req-123', 'user-agent': 'test-agent', authorization: 'Bearer x', cookie: 'a=b', 'x-api-key': 'k' },
      }),
      async () => new Response('ok', { status: 200, headers: { 'content-length': '2' } })
    );
    expect(res.headers.get('x-request-id')).toBe('req-123');
    expect(await res.text()).toBe('ok');
    expect(entries).toHaveLength(2);
    expect(entries[0].context).toBe('Request');
    expect(entries[0].correlationId).toBe('req-123');
    expect(entries[0].message).toBe('GET /users');
    expect(entries[0].data?.query).toBe('?page=2');
    expect(entries[0].data?.headers.authorization).toBe('[REDACTED]');
    expect(entries[0].data?.headers.cookie).toBe('[REDACTED]');
    expect(entries[0].data?.headers['x-api-key']).toBe('[REDACTED]');
    expect(entries[0].data?.headers['user-agent']).toBe('test-agent');
    expect(entries[1].message).toBe('GET /users 200');
    expect(entries[1].data?.statusCode).toBe(200);
    expect(entries[1].data?.contentLength).toBe('2');
  });

  test('generates a correlation id when header is missing', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger);
    const res = await mw.use(new Request('http://localhost/'), async () => new Response('ok'));
    const id = res.headers.get('x-request-id')!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(entries[0].correlationId).toBe(id);
  });

  test('skips default health/metrics/favicon endpoints', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger);
    let calls = 0;
    const next = async () => { calls++; return new Response('ok'); };

    await mw.use(new Request('http://localhost/health'), next);
    await mw.use(new Request('http://localhost/health/sub'), next);
    await mw.use(new Request('http://localhost/metrics'), next);
    await mw.use(new Request('http://localhost/favicon.ico'), next);
    expect(calls).toBe(4);
    expect(entries).toHaveLength(0);
  });

  test('custom excludePaths and skip predicate bypass logging', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger, {
      excludePaths: ['/custom'],
      skip: (req) => req.headers.get('x-skip') === '1',
    });
    let calls = 0;
    const next = async () => { calls++; return new Response('ok'); };

    await mw.use(new Request('http://localhost/custom'), next);
    await mw.use(new Request('http://localhost/custom/x'), next);
    await mw.use(new Request('http://localhost/else', { headers: { 'x-skip': '1' } }), next);
    expect(calls).toBe(3);
    expect(entries).toHaveLength(0);

    // A custom excludePaths list replaces the defaults, so /health is logged.
    await mw.use(new Request('http://localhost/health'), next);
    expect(entries).toHaveLength(2);
  });

  test('escalates level for 4xx and 5xx responses', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger, { level: 'info' });
    await mw.use(new Request('http://localhost/a'), async () => new Response('no', { status: 404 }));
    await mw.use(new Request('http://localhost/b'), async () => new Response('err', { status: 500 }));
    expect(entries[1].level).toBe('warn');
    expect(entries[3].level).toBe('error');
  });

  test('logs parseable JSON request body with redaction and truncation', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger, { logRequestBody: true, redactBodyFields: ['password', 'secret'] });
    await mw.use(
      new Request('http://localhost/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: 'ada', password: 'hunter2', nested: { secret: 's', ok: true }, list: [{ token: 't' }] }),
      }),
      async () => new Response('ok')
    );
    expect(entries[0].data?.body).toEqual({
      user: 'ada',
      password: '[REDACTED]',
      nested: { secret: '[REDACTED]', ok: true },
      list: [{ token: 't' }],
    });
  });

  test('logs text, form, and unsupported bodies; handles invalid JSON gracefully', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger, { logRequestBody: true, maxBodyLength: 5 });

    await mw.use(
      new Request('http://localhost/text', {
        method: 'PUT',
        headers: { 'content-type': 'text/plain' },
        body: '0123456789',
      }),
      async () => new Response('ok')
    );
    expect(entries[0].data?.body).toBe('01234... [truncated]');

    await mw.use(
      new Request('http://localhost/form', {
        method: 'PATCH',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'user=ada&password=hunter2',
      }),
      async () => new Response('ok')
    );
    expect(entries[2].data?.body).toEqual({ user: 'ada', password: '[REDACTED]' });

    await mw.use(
      new Request('http://localhost/bin', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array([1, 2, 3]),
      }),
      async () => new Response('ok')
    );
    expect(entries[4].data?.body).toBe('[Binary or unsupported content type]');

    await mw.use(
      new Request('http://localhost/bad-json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      }),
      async () => new Response('ok')
    );
    expect(entries[6].data?.body).toBe('[Failed to parse body]');
  });

  test('does not log bodies for GET requests', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger, { logRequestBody: true });
    await mw.use(new Request('http://localhost/get'), async () => new Response('ok'));
    expect(entries[0].data?.body).toBeUndefined();
  });

  test('logs response bodies for JSON and text with redaction', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger, { logResponseBody: true });

    const jsonRes = await mw.use(
      new Request('http://localhost/json'),
      async () => new Response(JSON.stringify({ ok: true, password: 'secret' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    expect(await jsonRes.text()).toContain('ok');
    expect(jsonRes.headers.get('x-request-id')).toBeTruthy();
    expect(entries[1].data?.body).toEqual({ ok: true, password: '[REDACTED]' });

    const textRes = await mw.use(
      new Request('http://localhost/text'),
      async () => new Response('hello world', {
        status: 201,
        headers: { 'content-type': 'text/plain' },
      })
    );
    expect(await textRes.text()).toBe('hello world');
    expect(textRes.status).toBe(201);
    expect(entries[3].data?.body).toBe('hello world');

    const binRes = await mw.use(
      new Request('http://localhost/bin'),
      async () => new Response(new Uint8Array([1, 2]), {
        headers: { 'content-type': 'application/octet-stream' },
      })
    );
    expect(binRes.status).toBe(200);
    expect(entries[5].data?.body).toBe('[Binary or unsupported content type]');
  });

  test('logs parse failures on response bodies without failing the response', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger, { logResponseBody: true });
    const res = await mw.use(
      new Request('http://localhost/broken'),
      async () => new Response('{not-json', { headers: { 'content-type': 'application/json' } })
    );
    expect(res.status).toBe(200);
    expect(entries[1].data?.body).toBe('[Failed to parse body]');
  });

  test('logs errors and rethrows when next() fails', async () => {
    const { logger, entries } = buildLogger();
    const mw = new RequestLoggerMiddleware(logger);
    await expect(
      mw.use(new Request('http://localhost/crash'), async () => {
        throw new Error('downstream boom');
      })
    ).rejects.toThrow('downstream boom');
    const last = entries[entries.length - 1];
    expect(last.level).toBe('error');
    expect(last.message).toBe('GET /crash failed');
    expect(last.error?.message).toBe('downstream boom');
    expect(typeof last.data?.duration).toBe('number');
  });

  test('createRequestLoggerMiddleware factory returns a bound handler', async () => {
    const { logger, entries } = buildLogger();
    const handler = createRequestLoggerMiddleware(logger, { correlationIdHeader: 'x-correlation-id' });
    const res = await handler(
      new Request('http://localhost/factory', { headers: { 'x-correlation-id': 'cid-1' } }),
      async () => new Response('ok')
    );
    expect(res.headers.get('x-correlation-id')).toBe('cid-1');
    expect(entries[0].correlationId).toBe('cid-1');
  });
});

describe('InjectLogger decorator metadata', () => {
  test('records parameter indexes and context in declaration order', () => {
    class Service {
      constructor(
        @InjectLogger('orders') public logger: any,
        @InjectLogger() public root: any,
      ) {}
    }
    const meta = getInjectLoggerMetadata(Service);
    // Parameter decorators execute in reverse declaration order in TypeScript.
    expect(meta.sort((a, b) => a.index - b.index)).toEqual([
      { index: 0, context: 'orders' },
      { index: 1, context: undefined },
    ]);
  });

  test('returns empty array when no metadata exists', () => {
    class Plain {}
    expect(getInjectLoggerMetadata(Plain)).toEqual([]);
  });
});

describe('LogBuffer and global buffer helpers', () => {
  test('global buffer is a singleton and can be swapped', () => {
    const first = getGlobalLogBuffer();
    expect(getGlobalLogBuffer()).toBe(first);
    const replacement = new LogBuffer(10);
    setGlobalLogBuffer(replacement);
    expect(getGlobalLogBuffer()).toBe(replacement);
    replacement.push({ level: 'info', message: 'replaced', timestamp: new Date().toISOString() });
    expect(getGlobalLogBuffer().size()).toBe(1);
    // restore for other suites
    setGlobalLogBuffer(first);
  });

  test('LoggerService accepts an explicit LogBuffer and ignores malformed timestamps in time filters', () => {
    const buffer = new LogBuffer(5);
    const captured = captureTransports();
    const logger = new LoggerService({
      transports: [captured.transport],
      buffer,
      prettyPrint: false,
    });
    logger.info('buffered');
    expect(buffer.size()).toBe(1);

    buffer.push({ level: 'info', message: 'bad timestamp', timestamp: 'not-a-date' });
    expect(buffer.entries({ from: 0 }).length).toBe(2);
    expect(buffer.entries({ to: 0 }).map((e) => e.message)).toEqual(['bad timestamp']);
    expect(buffer.entries({ sinceMs: 60000 }).map((e) => e.message)).toEqual(['buffered']);
  });

  test('PrettyFormatter and JsonFormatter are exported and usable directly', () => {
    const entry: LogEntry = {
      level: 'warn',
      message: 'direct',
      timestamp: new Date().toISOString(),
      context: 'ctx',
      correlationId: 'c1',
      duration: 12,
      data: { a: 1 },
      error: { name: 'Error', message: 'err', stack: 'Error: err\n  at x' },
    };
    const pretty = new PrettyFormatter(false).format(entry);
    expect(pretty).toContain('WARN');
    expect(pretty).toContain('direct');
    expect(pretty).toContain('ctx');
    const json = new JsonFormatter().format(entry);
    expect(JSON.parse(json).message).toBe('direct');
  });
});
