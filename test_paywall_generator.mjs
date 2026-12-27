#!/usr/bin/env node
// Smoke tests for the RAEN x402 paywall generator (index.html).
//
// Extracts the inline <script> from index.html, runs it in a VM with a tiny DOM stub,
// and asserts:
//   * the emitted challenge is x402 v2 (x402Version 2, string amount in atoms,
//     resource object, network eip155:8453, Base USDC, EIP-55 payTo)
//   * input validation (EIP-55 payTo/asset, price atoms, path, resource URL)
//   * generated Express/Hono code passes `node --check`; FastAPI passes `python3 -m py_compile`
//     and imports against a minimal FastAPI stub (which deliberately has no @app.all)
//   * generated middleware is fail-closed: header presence alone never serves a request,
//     and only facilitator verify + settle success reaches the handler
//
// Run from this directory:  node test_paywall_generator.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(HERE, 'index.html');
const SCRATCH = process.env.TMPDIR || os.tmpdir();
const TMP = fs.mkdtempSync(path.join(SCRATCH, 'paywall-generator-test-'));

// EIP-55 checksum of the RAEN treasury (verified independently with viem getAddress).
// NOTE: the repo's older string 0x9b8a27e03CEbA490953cDa8AB1291c0E13bAf72f has a bad
// checksum (lowercase 'b' at index 1); the address value is the same.
const TREASURY = '0x9B8a27e03CEbA490953cDa8AB1291c0E13bAf72f';
const TREASURY_LOWER = TREASURY.toLowerCase();
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NETWORK = 'eip155:8453';
const FACILITATOR = 'https://raen-facilitator.fly.dev';
const GOOD_RESOURCE = 'https://yourdomain.com/api/premium';
const GOOD_CONFIG = {
  payTo: TREASURY,
  asset: USDC,
  price: '0.01',
  path: '/api/premium',
  resource: GOOD_RESOURCE
};

const html = fs.readFileSync(HTML_PATH, 'utf8');
const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if (scriptMatches.length !== 1) {
  throw new Error(`index.html must contain exactly one inline <script>, found ${scriptMatches.length}`);
}
const pageScript = scriptMatches[0][1];

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  const n = passed + failed + 1;
  try {
    await fn();
    passed++;
    console.log(`ok ${n} - ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`not ok ${n} - ${name}`);
    console.log(String((err && err.stack) || err).split('\n').map((l) => '  ' + l).join('\n'));
  }
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function extractDefaults(source) {
  const defaults = {};
  for (const m of source.matchAll(/<input id="([^"]+)"[^>]*\bvalue="([^"]*)"/g)) {
    defaults[m[1]] = m[2];
  }
  const select = source.match(/<select id="fw">([\s\S]*?)<\/select>/);
  if (select) {
    const options = [...select[1].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    defaults.fw = options[0] || 'express';
  }
  return defaults;
}

function createElement(value) {
  return {
    value: value == null ? '' : value,
    textContent: '',
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    dispatch(type) {
      for (const fn of this.listeners[type] || []) fn({ target: this });
    }
  };
}

function loadPage() {
  const defaults = extractDefaults(html);
  const elements = {};
  for (const id of ['fw', 'payTo', 'asset', 'price', 'path', 'resource', 'out', 'copy', 'error', 'status']) {
    elements[id] = createElement(defaults[id]);
  }
  const sandbox = {
    document: { getElementById: (id) => elements[id] || null },
    console,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    URL,
    setTimeout: () => 0,
    clearTimeout: () => {}
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(pageScript, sandbox, { filename: 'index.html#<script>' });
  return { elements, sandbox, api: sandbox.PaywallGenerator, defaults };
}

function extractChallenge(code) {
  const marker = code.match(/(?:const\s+CHALLENGE\s*=|^CHALLENGE\s*=)\s*/m);
  if (!marker) throw new Error('CHALLENGE assignment not found in generated code');
  const start = code.indexOf('{', marker.index + marker[0].length - 1);
  if (start === -1) throw new Error('CHALLENGE object not found');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(code.slice(start, i + 1));
    }
  }
  throw new Error('unterminated CHALLENGE object in generated code');
}

function assertChallengeShape(ch, expected = {}) {
  assert.equal(ch.x402Version, 2, 'x402Version must be 2');
  assert.equal(ch.error, 'Payment required');
  assert.ok(ch.resource && typeof ch.resource === 'object' && !Array.isArray(ch.resource),
    'resource must be a top-level object (x402 v2)');
  assert.equal(ch.resource.url, expected.resource || GOOD_RESOURCE);
  assert.equal(ch.resource.mimeType, 'application/json');
  assert.equal(typeof ch.resource.description, 'string');
  assert.ok(Array.isArray(ch.accepts) && ch.accepts.length === 1, 'accepts must have one entry');
  const a = ch.accepts[0];
  assert.equal(a.scheme, 'exact');
  assert.equal(a.network, NETWORK);
  assert.equal(a.amount, expected.amount || '10000');
  assert.equal(typeof a.amount, 'string', 'amount must be a string of atomic units');
  assert.equal(a.asset, USDC);
  assert.equal(a.payTo, TREASURY, 'payTo must be the EIP-55 checksummed treasury address');
  assert.equal(a.maxTimeoutSeconds, 300);
  assert.deepEqual(plain(a.extra), { name: 'USD Coin', version: '2' });
  assert.equal(a.maxAmountRequired, undefined, 'v1 maxAmountRequired must not be emitted');
  assert.equal(a.resource, undefined, 'resource belongs at the top level in x402 v2');
  assert.ok(!JSON.stringify(ch).includes('maxAmountRequired'), 'challenge must not contain v1 maxAmountRequired');
}

function setForm(elements, values) {
  for (const [key, value] of Object.entries(values)) {
    if (elements[key]) elements[key].value = value;
  }
}

function writeTmp(rel, content) {
  const p = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

function runNodeCheck(file) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`node --check failed for ${file}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
  return res;
}

function runPyCompile(file) {
  const res = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`python3 -m py_compile failed for ${file}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
  return res;
}

function makeFacilitatorFetch({ verify, settle, failOn } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const entry = {
      url: String(url),
      method: init && init.method,
      body: init && init.body ? JSON.parse(init.body) : null
    };
    calls.push(entry);
    if (failOn && failOn(entry)) throw new Error('facilitator unreachable (simulated)');
    if (entry.url.endsWith('/facilitator/verify')) {
      const v = typeof verify === 'function' ? verify(entry) : verify;
      return { ok: true, status: 200, json: async () => v ?? { isValid: false } };
    }
    if (entry.url.endsWith('/facilitator/settle')) {
      const s = typeof settle === 'function' ? settle(entry) : settle;
      return { ok: true, status: 200, json: async () => s ?? { success: false } };
    }
    throw new Error('unexpected fetch URL ' + entry.url);
  };
  return { fetchImpl, calls };
}

function makeReq(headers) {
  return {
    header(name) {
      const key = String(name).toLowerCase();
      for (const [k, v] of Object.entries(headers || {})) {
        if (k.toLowerCase() === key) return v;
      }
      return undefined;
    }
  };
}

function makeRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
    json(body) { this.body = body; return this; }
  };
}

function loadExpressApp(code, fetchImpl) {
  const routes = [];
  const app = {
    use() {},
    all(p, ...handlers) { routes.push({ path: p, handlers }); },
    listen() {}
  };
  function express() { return app; }
  express.json = () => (req, res, next) => next();
  const sandbox = {
    require(name) {
      if (name === 'express') return express;
      throw new Error('unexpected require: ' + name);
    },
    process: { env: {} },
    Buffer,
    console,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    URL
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'generated-express.cjs' });
  assert.equal(routes.length, 1, 'expected exactly one registered route');
  return routes[0];
}

async function invokeExpress(code, headers, fetchImpl) {
  const route = loadExpressApp(code, fetchImpl);
  const req = makeReq(headers);
  const res = makeRes();
  let nextCalls = 0;
  const middleware = route.handlers[0];
  await middleware(req, res, () => {
    nextCalls++;
    for (const handler of route.handlers.slice(1)) handler(req, res);
  });
  return {
    status: res.statusCode,
    body: res.body === undefined ? undefined : plain(res.body),
    headers: res.headers,
    nextCalls,
    route
  };
}

function loadHonoApp(code, fetchImpl) {
  const transformed = code
    .replace(/^import\s+\{\s*Hono\s*\}\s+from\s+'hono';?\s*$/m, '')
    .replace(/^export\s+default\s+app;?\s*$/m, 'globalThis.__honoApp = app;');
  assert.ok(!/^\s*import\s/m.test(transformed), 'Hono import was not stripped for the stub harness');
  const sandbox = {
    Hono: class Hono {
      constructor() { this.routes = []; }
      all(p, handler) { this.routes.push({ path: p, handler }); }
    },
    console,
    fetch: fetchImpl,
    atob,
    btoa,
    TextDecoder,
    TextEncoder,
    process: { env: {} },
    setTimeout,
    clearTimeout,
    URL
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(transformed, sandbox, { filename: 'generated-hono.mjs' });
  assert.equal(sandbox.__honoApp.routes.length, 1, 'expected exactly one registered Hono route');
  return sandbox.__honoApp;
}

async function invokeHono(code, headers, fetchImpl) {
  const app = loadHonoApp(code, fetchImpl);
  const route = app.routes[0];
  const res = { status: 200, body: undefined, headers: {} };
  const c = {
    req: {
      header(name) {
        const key = String(name).toLowerCase();
        for (const [k, v] of Object.entries(headers || {})) {
          if (k.toLowerCase() === key) return v;
        }
        return undefined;
      }
    },
    json(body, status = 200, hdrs = {}) {
      res.status = status;
      res.body = body;
      Object.assign(res.headers, hdrs);
      return res;
    },
    header(k, v) {
      res.headers[String(k).toLowerCase()] = v;
    }
  };
  await route.handler(c);
  return { status: res.status, body: res.body === undefined ? undefined : plain(res.body), headers: res.headers, route };
}

const PAYLOAD_GOOD = {
  x402Version: 2,
  payload: {
    signature: '0x' + '11'.repeat(65),
    authorization: {
      from: '0x' + '22'.repeat(20),
      to: TREASURY,
      value: '10000',
      validAfter: '0',
      validBefore: '9999999999',
      nonce: '0x' + '33'.repeat(32)
    }
  }
};
const PAYLOAD_GOOD_B64 = Buffer.from(JSON.stringify(PAYLOAD_GOOD)).toString('base64');
const PAYLOAD_BAD_PAYTO_B64 = Buffer.from(JSON.stringify({
  ...PAYLOAD_GOOD,
  accepted: { payTo: '0x' + '00'.repeat(20), amount: '10000' }
})).toString('base64');
const PAYLOAD_BAD_AMOUNT_B64 = Buffer.from(JSON.stringify({
  ...PAYLOAD_GOOD,
  accepted: { payTo: TREASURY, amount: '1' }
})).toString('base64');
const PAYLOAD_BAD_AUTH_B64 = Buffer.from(JSON.stringify({
  x402Version: 2,
  payload: { ...PAYLOAD_GOOD.payload, authorization: { ...PAYLOAD_GOOD.payload.authorization, value: '1' } }
})).toString('base64');

async function exerciseFailClosed(label, invoke, expectedChallenge) {
  const assertChallengeBody = (r, context) => {
    assert.equal(r.status, 402, `${label}: ${context} must return 402`);
    assert.deepEqual(r.body, expectedChallenge, `${label}: ${context} must return the v2 challenge body`);
    assert.ok(r.headers['payment-required'], `${label}: ${context} must set payment-required header`);
    const decoded = JSON.parse(Buffer.from(r.headers['payment-required'], 'base64').toString('utf8'));
    assert.deepEqual(decoded, expectedChallenge, `${label}: payment-required must be base64(CHALLENGE)`);
  };

  // 1. no payment header at all
  {
    const f = makeFacilitatorFetch({ verify: { isValid: true }, settle: { success: true } });
    const r = await invoke({}, f.fetchImpl);
    assertChallengeBody(r, 'missing payment header');
    assert.equal(f.calls.length, 0, `${label}: must not call facilitator without a payment`);
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 2. payment header present but garbage: presence alone must never be accepted
  {
    const f = makeFacilitatorFetch({ verify: { isValid: true }, settle: { success: true } });
    const r = await invoke({ 'X-PAYMENT': 'not-base64-json' }, f.fetchImpl);
    assertChallengeBody(r, 'garbage X-PAYMENT header');
    assert.equal(f.calls.length, 0, `${label}: malformed payload must fail before facilitator call`);
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 3. verify says invalid -> 402, settle never called
  {
    const f = makeFacilitatorFetch({ verify: { isValid: false, invalidReason: 'invalid_signature' }, settle: { success: true } });
    const r = await invoke({ 'PAYMENT-SIGNATURE': PAYLOAD_GOOD_B64 }, f.fetchImpl);
    assertChallengeBody(r, 'verify invalid');
    assert.deepEqual(f.calls.map((c) => c.url), [FACILITATOR + '/facilitator/verify']);
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 4. verify ok, settle fails -> 402, still not served
  {
    const f = makeFacilitatorFetch({ verify: { isValid: true }, settle: { success: false, errorReason: 'insufficient_funds' } });
    const r = await invoke({ 'PAYMENT-SIGNATURE': PAYLOAD_GOOD_B64 }, f.fetchImpl);
    assertChallengeBody(r, 'settle failed');
    assert.deepEqual(f.calls.map((c) => c.url), [FACILITATOR + '/facilitator/verify', FACILITATOR + '/facilitator/settle']);
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 5. facilitator unreachable -> fail closed
  {
    const f = makeFacilitatorFetch({ failOn: () => true });
    const r = await invoke({ 'PAYMENT-SIGNATURE': PAYLOAD_GOOD_B64 }, f.fetchImpl);
    assertChallengeBody(r, 'facilitator unreachable');
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 6. signed accepted payTo mismatch -> 402 before calling facilitator
  {
    const f = makeFacilitatorFetch({ verify: { isValid: true }, settle: { success: true } });
    const r = await invoke({ 'PAYMENT-SIGNATURE': PAYLOAD_BAD_PAYTO_B64 }, f.fetchImpl);
    assertChallengeBody(r, 'accepted payTo mismatch');
    assert.equal(f.calls.length, 0, `${label}: payTo mismatch must not reach facilitator`);
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 7. signed accepted amount mismatch -> 402 before calling facilitator
  {
    const f = makeFacilitatorFetch({ verify: { isValid: true }, settle: { success: true } });
    const r = await invoke({ 'PAYMENT-SIGNATURE': PAYLOAD_BAD_AMOUNT_B64 }, f.fetchImpl);
    assertChallengeBody(r, 'accepted amount mismatch');
    assert.equal(f.calls.length, 0, `${label}: amount mismatch must not reach facilitator`);
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 8. signed authorization value mismatch -> 402 before calling facilitator
  {
    const f = makeFacilitatorFetch({ verify: { isValid: true }, settle: { success: true } });
    const r = await invoke({ 'PAYMENT-SIGNATURE': PAYLOAD_BAD_AUTH_B64 }, f.fetchImpl);
    assertChallengeBody(r, 'authorization value mismatch');
    assert.equal(f.calls.length, 0, `${label}: authorization mismatch must not reach facilitator`);
    if ('nextCalls' in r) assert.equal(r.nextCalls, 0, `${label}: middleware must not call next()`);
  }

  // 9. valid verify + settle -> served, correct v2 verify/settle request, receipt header
  {
    const f = makeFacilitatorFetch({
      verify: { isValid: true },
      settle: { success: true, transaction: '0xfeed', payer: '0xpayer', network: NETWORK }
    });
    const r = await invoke({ 'PAYMENT-SIGNATURE': PAYLOAD_GOOD_B64 }, f.fetchImpl);
    assert.equal(r.status, 200, `${label}: valid payment must be served`);
    assert.deepEqual(r.body, { ok: true });
    if ('nextCalls' in r) assert.equal(r.nextCalls, 1, `${label}: middleware must call next() exactly once`);
    assert.deepEqual(f.calls.map((c) => c.url), [
      FACILITATOR + '/facilitator/verify',
      FACILITATOR + '/facilitator/settle'
    ]);
    for (const call of f.calls) {
      assert.equal(call.method, 'POST');
      assert.equal(call.body.x402Version, 2);
      assert.deepEqual(call.body.paymentPayload, PAYLOAD_GOOD);
      const reqs = call.body.paymentRequirements;
      assert.equal(reqs.scheme, 'exact');
      assert.equal(reqs.network, NETWORK);
      assert.equal(reqs.amount, '10000');
      assert.equal(typeof reqs.amount, 'string');
      assert.equal(reqs.asset, USDC);
      assert.equal(reqs.payTo, TREASURY);
      assert.equal(reqs.resource, GOOD_RESOURCE);
      assert.equal(reqs.description, expectedChallenge.resource.description);
      assert.equal(reqs.mimeType, 'application/json');
    }
    assert.equal(f.calls[0].body.paymentRequirements.amount, f.calls[1].body.paymentRequirements.amount);
    assert.ok(r.headers['payment-response'], `${label}: payment-response header must be set on success`);
    const receipt = JSON.parse(Buffer.from(r.headers['payment-response'], 'base64').toString('utf8'));
    assert.deepEqual(receipt, {
      success: true,
      transaction: '0xfeed',
      network: NETWORK,
      payer: '0xpayer'
    });
  }

  // 10. legacy X-PAYMENT header also goes through verify+settle
  {
    const f = makeFacilitatorFetch({
      verify: { isValid: true },
      settle: { success: true, transaction: '0xfeed', payer: '0xpayer', network: NETWORK }
    });
    const r = await invoke({ 'X-PAYMENT': PAYLOAD_GOOD_B64 }, f.fetchImpl);
    assert.equal(r.status, 200, `${label}: legacy X-PAYMENT must be accepted after verify+settle`);
    assert.equal(f.calls.length, 2);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let page;

await test('index.html is a static self-contained page with one inline script', () => {
  assert.ok(!/<script[^>]+\bsrc\s*=/.test(html), 'no external <script src>');
  assert.ok(!/<link[^>]+\bhref\s*=/.test(html), 'no external stylesheet <link>');
  assert.ok(!/@import\s/.test(html), 'no CSS @import');
  assert.ok(html.includes('<textarea id="out"'), 'output textarea present');
});

await test('page script loads against a DOM stub and defaults to a valid v2 challenge', () => {
  page = loadPage();
  assert.ok(page.api, 'globalThis.PaywallGenerator must be exposed');
  assert.equal(page.defaults.payTo, TREASURY, 'default payTo must be EIP-55 checksummed');
  assert.equal(page.defaults.asset, USDC);
  assert.equal(page.defaults.price, '0.01');
  assert.equal(page.defaults.path, '/api/premium');
  assert.equal(page.elements.error.textContent, '', 'default config must not show an error');
  assert.ok(page.elements.out.value.includes('"x402Version": 2'), 'default output must be v2');
  assert.ok(page.elements.out.value.includes('/facilitator/verify'), 'default output must call verify');
  assert.ok(page.elements.out.value.includes('/facilitator/settle'), 'default output must call settle');
  assert.ok(page.elements.status.textContent.includes('x402 v2'));
  assert.ok(page.elements.status.textContent.includes('fail-closed verify+settle'));
});

await test('Keccak-256 and EIP-55 match known vectors', () => {
  const { api } = page;
  assert.equal(api.keccak256Hex(''), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(api.keccak256Hex('abc'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  const vectors = [
    ['0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'],
    ['0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359'],
    ['0xdbf03b407c01e7cd3cbea99509d93f8dddc8c6fb', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB'],
    ['0xd1220a0cf47c7b9be7a2e6ba89f429762e7b9adb', '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb']
  ];
  for (const [lower, checksum] of vectors) {
    assert.equal(api.toChecksumAddress(lower), checksum, `EIP-55 vector ${lower}`);
  }
  assert.equal(api.toChecksumAddress(TREASURY_LOWER), TREASURY);
  assert.equal(api.toChecksumAddress(USDC.toLowerCase()), USDC);
});

await test('address validation enforces EIP-55 and normalizes uniform-case input', () => {
  const { api } = page;
  assert.deepEqual(plain(api.normalizeAddress(TREASURY)), { ok: true, address: TREASURY });
  assert.deepEqual(plain(api.normalizeAddress(TREASURY_LOWER)), { ok: true, address: TREASURY });
  assert.deepEqual(plain(api.normalizeAddress('0x' + TREASURY.slice(2).toUpperCase())), { ok: true, address: TREASURY });
  const badChecksum = api.normalizeAddress('0x9b8a27e03CEbA490953cDa8AB1291c0E13bAf72f');
  assert.equal(badChecksum.ok, false);
  assert.match(badChecksum.error, /EIP-55 checksum mismatch/);
  assert.equal(api.normalizeAddress('0x1234').ok, false);
  assert.equal(api.normalizeAddress('not-an-address').ok, false);
  assert.equal(api.normalizeAddress('').ok, false);
  assert.deepEqual(plain(api.normalizeAddress(USDC)), { ok: true, address: USDC });
});

await test('price parsing yields positive integer atom strings', () => {
  const { api } = page;
  const good = [
    ['0.01', '10000'],
    ['0.001', '1000'],
    ['0.000001', '1'],
    ['1', '1000000'],
    ['.5', '500000'],
    ['1.123456', '1123456'],
    ['1000 atoms', '1000'],
    ['1000 ATOMS', '1000']
  ];
  for (const [input, atoms] of good) {
    const r = api.parsePriceToAtoms(input);
    assert.equal(r.ok, true, `expected ${input} to parse`);
    assert.equal(r.atoms, atoms, `price ${input}`);
    assert.match(r.atoms, /^[1-9]\d*$/, 'atoms must be a positive integer string');
  }
  for (const bad of ['', '0', '0.0', '0 atoms', '-0.01', 'abc', '1e3', '0.0000001', '1.1234567', '1 2']) {
    const r = api.parsePriceToAtoms(bad);
    assert.equal(r.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.ok(r.error, 'rejection must carry an error message');
  }
  assert.equal(api.atomsToUsdcString('10000'), '0.01');
  assert.equal(api.atomsToUsdcString('1000'), '0.001');
  assert.equal(api.atomsToUsdcString('1000000'), '1');
});

await test('path and resource URL validation reject unsafe inputs', () => {
  const { api } = page;
  assert.equal(api.validatePath('/api/premium').ok, true);
  assert.equal(api.validatePath('/').ok, true);
  assert.equal(api.validatePath('/v1/a_b-c.d').ok, true);
  assert.equal(api.validatePath(' /api/premium').ok, true, 'surrounding whitespace is trimmed');
  assert.equal(api.validatePath(' /api/premium').path, '/api/premium');
  for (const bad of ['', 'api/premium', '/api/premium?x=1', '/api/premium#x', '/a b', "/a'b", '/a"b']) {
    const r = api.validatePath(bad);
    assert.equal(r.ok, false, `path ${JSON.stringify(bad)} must be rejected`);
  }
  assert.equal(api.validateResource(GOOD_RESOURCE).ok, true);
  assert.equal(api.validateResource('http://localhost:3000/x').ok, true);
  for (const bad of ['', 'not a url', 'ftp://example.com/x', 'https://example.com/a b']) {
    assert.equal(api.validateResource(bad).ok, false, `resource ${JSON.stringify(bad)} must be rejected`);
  }
});

await test('validateConfig reports every invalid field and rejects bad payTo checksum', () => {
  const { api } = page;
  const res = api.validateConfig({
    framework: 'express',
    payTo: '0x9b8a27e03CEbA490953cDa8AB1291c0E13bAf72f',
    asset: '0x1234',
    price: '0',
    path: 'api/premium',
    resource: 'ftp://example.com/x'
  });
  assert.equal(res.ok, false);
  const joined = res.errors.join('\n');
  assert.match(joined, /payTo: EIP-55 checksum mismatch/);
  assert.match(joined, /asset: must be 0x/);
  assert.match(joined, /price: price must be greater than 0/);
  assert.match(joined, /path: path must start with/);
  assert.match(joined, /resource: resource URL must use http/);
  const good = api.validateConfig({ ...GOOD_CONFIG, framework: 'express' });
  assert.equal(good.ok, true);
  assert.equal(good.value.atoms, '10000');
  assert.equal(good.value.payTo, TREASURY);
});

let generated = {};

for (const fw of ['express', 'hono', 'fastapi']) {
  await test(`${fw}: emits x402 v2 challenge with EIP-55 payTo, Base USDC and string atoms`, () => {
    const { api } = page;
    const code = api.generateCode(fw, GOOD_CONFIG);
    generated[fw] = code;
    assert.ok(code.length > 500, 'generated code should not be empty');
    assert.ok(!code.includes('maxAmountRequired'), `${fw}: must not emit v1 maxAmountRequired`);
    assert.ok(!/"x402Version":\s*1\b/.test(code), `${fw}: must not emit x402Version 1`);
    assert.ok(code.includes('/facilitator/verify'), `${fw}: must call facilitator verify`);
    assert.ok(code.includes('/facilitator/settle'), `${fw}: must call facilitator settle`);
    assert.ok(!/if\s*\(\s*(?:req|c\.req|request)\.(?:header|headers)/.test(code),
      `${fw}: must not branch on a header alone`);
    const ch = extractChallenge(code);
    assertChallengeShape(ch);
    if (fw === 'fastapi') {
      assert.ok(code.includes('@app.api_route("' + GOOD_CONFIG.path + '", methods='), 'FastAPI must use @app.api_route');
      assert.ok(!code.includes('@app.all'), 'FastAPI must not use @app.all');
    }
    if (fw === 'express') assert.ok(code.includes('app.all("' + GOOD_CONFIG.path + '"'));
    if (fw === 'hono') assert.ok(code.includes('app.all("' + GOOD_CONFIG.path + '"'));
  });
}

await test('generated Express code passes node --check', () => {
  const file = writeTmp('generated_express.cjs', generated.express);
  runNodeCheck(file);
  console.log(`# node --check ${path.basename(file)} -> exit 0`);
});

await test('generated Hono code passes node --check (ESM)', () => {
  const file = writeTmp('generated_hono.mjs', generated.hono);
  runNodeCheck(file);
  console.log(`# node --check ${path.basename(file)} -> exit 0`);
});

await test('generated FastAPI code passes python3 -m py_compile', () => {
  const file = writeTmp('generated_fastapi.py', generated.fastapi);
  runPyCompile(file);
  console.log(`# python3 -m py_compile ${path.basename(file)} -> exit 0`);
});

await test('price inputs propagate as atoms (0.001 and "1000 atoms" -> "1000")', () => {
  const { api } = page;
  for (const fw of ['express', 'hono', 'fastapi']) {
    for (const price of ['0.001', '1000 atoms']) {
      const code = api.generateCode(fw, { ...GOOD_CONFIG, price });
      const ch = extractChallenge(code);
      assertChallengeShape(ch, { amount: '1000' });
    }
  }
});

await test('lowercase payTo/asset inputs are normalized to EIP-55 in generated code', () => {
  const { api } = page;
  const code = api.generateCode('express', {
    ...GOOD_CONFIG,
    payTo: TREASURY_LOWER,
    asset: USDC.toLowerCase()
  });
  const ch = extractChallenge(code);
  assertChallengeShape(ch);
  assert.equal(ch.accepts[0].payTo, TREASURY);
  assert.equal(ch.accepts[0].asset, USDC);
});

await test('custom path and resource propagate to the challenge and route', () => {
  const { api } = page;
  const cfg = { ...GOOD_CONFIG, path: '/v1/paid', resource: 'https://api.example.com/v1/paid' };
  for (const fw of ['express', 'hono', 'fastapi']) {
    const code = api.generateCode(fw, cfg);
    const ch = extractChallenge(code);
    assertChallengeShape(ch, { resource: cfg.resource });
    assert.ok(code.includes(cfg.path), `${fw}: route path missing`);
  }
});

await test('generateCode throws on invalid config', () => {
  const { api } = page;
  assert.throws(() => api.generateCode('express', { ...GOOD_CONFIG, price: '0' }), /price/);
  assert.throws(() => api.generateCode('express', { ...GOOD_CONFIG, payTo: '0x1234' }), /payTo/);
  assert.throws(() => api.generateCode('express', { ...GOOD_CONFIG, path: 'nope' }), /path/);
});

await test('page blocks generation on invalid inputs and clears stale output', () => {
  const { elements } = page;
  const dispatch = (id, type) => elements[id].dispatch(type);

  setForm(elements, { ...GOOD_CONFIG, fw: 'express' });
  dispatch('fw', 'change');
  assert.ok(elements.out.value.includes('"x402Version": 2'));
  assert.equal(elements.error.textContent, '');

  setForm(elements, { payTo: '0x9b8a27e03CEbA490953cDa8AB1291c0E13bAf72f' });
  dispatch('payTo', 'input');
  assert.equal(elements.out.value, '', 'stale code must be cleared when payTo is invalid');
  assert.match(elements.error.textContent, /payTo: EIP-55 checksum mismatch/);

  setForm(elements, { ...GOOD_CONFIG });
  dispatch('payTo', 'input');
  assert.ok(elements.out.value.includes('"x402Version": 2'));

  setForm(elements, { price: '0' });
  dispatch('price', 'input');
  assert.equal(elements.out.value, '');
  assert.match(elements.error.textContent, /price/);

  setForm(elements, { ...GOOD_CONFIG, path: 'api/premium' });
  dispatch('path', 'input');
  assert.equal(elements.out.value, '');
  assert.match(elements.error.textContent, /path/);

  setForm(elements, { ...GOOD_CONFIG, asset: '0x1234' });
  dispatch('asset', 'input');
  assert.equal(elements.out.value, '');
  assert.match(elements.error.textContent, /asset/);

  setForm(elements, { ...GOOD_CONFIG });
  dispatch('fw', 'change');
  assert.ok(elements.out.value.includes('"x402Version": 2'));
  assert.equal(elements.error.textContent, '');
});

await test('Express generated middleware is fail-closed (dynamic, stubbed express + fetch)', async () => {
  const expected = plain(page.api.buildChallenge(page.api.validateConfig({ ...GOOD_CONFIG, framework: 'express' }).value));
  await exerciseFailClosed('express', (headers, fetchImpl) => invokeExpress(generated.express, headers, fetchImpl), expected);
});

await test('Hono generated middleware is fail-closed (dynamic, stubbed Hono + fetch)', async () => {
  const expected = plain(page.api.buildChallenge(page.api.validateConfig({ ...GOOD_CONFIG, framework: 'express' }).value));
  await exerciseFailClosed('hono', (headers, fetchImpl) => invokeHono(generated.hono, headers, fetchImpl), expected);
});

await test('FastAPI generated middleware compiles, imports (stub FastAPI without .all) and is fail-closed', () => {
  const pyDir = path.join(TMP, 'py_smoke');
  writeTmp('py_smoke/fastapi/__init__.py', `class Request:\n    pass\n\n\nclass FastAPI:\n    def __init__(self):\n        self.routes = []\n\n    def api_route(self, path, methods=None, **kwargs):\n        def decorator(fn):\n            self.routes.append({"path": path, "methods": list(methods or []), "endpoint": fn})\n            return fn\n        return decorator\n\n    # Intentionally NO .all(): real FastAPI does not provide @app.all.\n`);
  writeTmp('py_smoke/fastapi/responses.py', `class JSONResponse:\n    def __init__(self, content=None, status_code=200, headers=None, media_type=None):\n        self.body = content\n        self.status_code = status_code\n        self.headers = dict(headers or {})\n        self.media_type = media_type\n`);
  writeTmp('py_smoke/generated_fastapi.py', generated.fastapi);
  const smokePath = writeTmp('py_smoke/smoke.py', String.raw`import asyncio
import base64
import json

import generated_fastapi as mod

TREASURY = "0x9B8a27e03CEbA490953cDa8AB1291c0E13bAf72f"
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"


class FakeRequest:
    def __init__(self, headers=None):
        self.headers = {str(k).lower(): v for k, v in (headers or {}).items()}


def b64(obj):
    return base64.b64encode(json.dumps(obj).encode("utf-8")).decode("ascii")


def decode_header(value):
    return json.loads(base64.b64decode(value + "=" * (-len(value) % 4)).decode("utf-8"))


# 1. route registered via api_route; @app.all would have raised AttributeError on import
routes = mod.app.routes
assert len(routes) == 1, routes
route = routes[0]
assert route["path"] == "/api/premium", route
assert "GET" in route["methods"] and "POST" in route["methods"], route
assert route["endpoint"] is mod.premium
assert not hasattr(mod.app, "all")
print("ok - fastapi route registered with @app.api_route (stub has no .all)")

# 2. challenge shape
ch = mod.CHALLENGE
assert ch["x402Version"] == 2
assert ch["accepts"][0]["amount"] == "10000" and isinstance(ch["accepts"][0]["amount"], str)
assert ch["accepts"][0]["network"] == "eip155:8453"
assert ch["accepts"][0]["asset"] == USDC
assert ch["accepts"][0]["payTo"] == TREASURY
assert isinstance(ch["resource"], dict) and ch["resource"]["url"] == "https://yourdomain.com/api/premium"
assert "maxAmountRequired" not in json.dumps(ch)
print("ok - fastapi CHALLENGE is x402 v2 with string amount and resource object")

calls = []


def install_facilitator(verify_result=None, settle_result=None, raise_on=None):
    calls.clear()

    def fake_post(path, body):
        calls.append({"path": path, "body": body})
        if raise_on and raise_on in path:
            raise RuntimeError("facilitator unreachable (simulated)")
        if path.endswith("/facilitator/verify"):
            return verify_result if verify_result is not None else {"isValid": False}
        if path.endswith("/facilitator/settle"):
            return settle_result if settle_result is not None else {"success": False}
        raise AssertionError("unexpected facilitator path " + path)

    mod._facilitator_post = fake_post


good_payload = {
    "x402Version": 2,
    "payload": {
        "signature": "0x" + "11" * 65,
        "authorization": {
            "from": "0x" + "22" * 20,
            "to": TREASURY,
            "value": "10000",
            "validAfter": "0",
            "validBefore": "9999999999",
            "nonce": "0x" + "33" * 32,
        },
    },
}
good_b64 = b64(good_payload)

# 3. no payment header -> 402, no facilitator call
install_facilitator()
r = asyncio.run(mod.premium(FakeRequest()))
assert r.status_code == 402 and r.body == ch
assert decode_header(r.headers["payment-required"]) == ch
assert calls == []
print("ok - fastapi no payment header -> 402 challenge, no facilitator call")

# 4. header present but malformed -> 402, no facilitator call
install_facilitator()
r = asyncio.run(mod.premium(FakeRequest({"X-PAYMENT": "not-base64-json"})))
assert r.status_code == 402 and calls == []
print("ok - fastapi garbage X-PAYMENT header -> 402, no facilitator call")

# 5. verify invalid -> 402, settle never called
install_facilitator(verify_result={"isValid": False})
r = asyncio.run(mod.premium(FakeRequest({"PAYMENT-SIGNATURE": good_b64})))
assert r.status_code == 402
assert [c["path"] for c in calls] == ["/facilitator/verify"]
print("ok - fastapi verify invalid -> 402, settle not called")

# 6. verify valid, settle fails -> 402
install_facilitator(verify_result={"isValid": True}, settle_result={"success": False, "errorReason": "insufficient_funds"})
r = asyncio.run(mod.premium(FakeRequest({"PAYMENT-SIGNATURE": good_b64})))
assert r.status_code == 402
assert [c["path"] for c in calls] == ["/facilitator/verify", "/facilitator/settle"]
print("ok - fastapi settle failed -> 402 (not served)")

# 7. facilitator unreachable -> 402 (fail closed)
install_facilitator(raise_on="/facilitator/verify")
r = asyncio.run(mod.premium(FakeRequest({"PAYMENT-SIGNATURE": good_b64})))
assert r.status_code == 402
print("ok - fastapi facilitator unreachable -> 402 (fail closed)")

# 8. payTo mismatch in signed authorization -> 402, no facilitator call
bad_payto = json.loads(json.dumps(good_payload))
bad_payto["payload"]["authorization"]["to"] = "0x" + "00" * 20
install_facilitator(verify_result={"isValid": True}, settle_result={"success": True, "transaction": "0xfeed"})
r = asyncio.run(mod.premium(FakeRequest({"PAYMENT-SIGNATURE": b64(bad_payto)})))
assert r.status_code == 402 and calls == []
print("ok - fastapi signed authorization payTo mismatch -> 402, no facilitator call")

# 9. amount mismatch in accepted -> 402, no facilitator call
bad_amount = json.loads(json.dumps(good_payload))
bad_amount["accepted"] = {"payTo": TREASURY, "amount": "1"}
install_facilitator(verify_result={"isValid": True}, settle_result={"success": True, "transaction": "0xfeed"})
r = asyncio.run(mod.premium(FakeRequest({"PAYMENT-SIGNATURE": b64(bad_amount)})))
assert r.status_code == 402 and calls == []
print("ok - fastapi accepted amount mismatch -> 402, no facilitator call")

# 10. valid verify + settle -> 200, v2 requirements sent, receipt header set
install_facilitator(
    verify_result={"isValid": True},
    settle_result={"success": True, "transaction": "0xfeed", "payer": "0xpayer", "network": "eip155:8453"},
)
r = asyncio.run(mod.premium(FakeRequest({"PAYMENT-SIGNATURE": good_b64})))
assert r.status_code == 200 and r.body == {"ok": True}
assert [c["path"] for c in calls] == ["/facilitator/verify", "/facilitator/settle"]
for c in calls:
    body = c["body"]
    assert body["x402Version"] == 2
    assert body["paymentPayload"] == good_payload
    reqs = body["paymentRequirements"]
    assert reqs["scheme"] == "exact"
    assert reqs["network"] == "eip155:8453"
    assert reqs["amount"] == "10000" and isinstance(reqs["amount"], str)
    assert reqs["asset"] == USDC
    assert reqs["payTo"] == TREASURY
    assert reqs["resource"] == "https://yourdomain.com/api/premium"
receipt = decode_header(r.headers["payment-response"])
assert receipt == {"success": True, "transaction": "0xfeed", "network": "eip155:8453", "payer": "0xpayer"}, receipt
print("ok - fastapi valid verify+settle -> 200, v2 requirements sent, receipt header set")

# 11. legacy X-PAYMENT header also works after verification+settlement
install_facilitator(
    verify_result={"isValid": True},
    settle_result={"success": True, "transaction": "0xfeed", "payer": "0xpayer"},
)
r = asyncio.run(mod.premium(FakeRequest({"X-PAYMENT": good_b64})))
assert r.status_code == 200
print("ok - fastapi legacy X-PAYMENT header accepted after verification+settlement")

# 12. header presence alone never serves
install_facilitator(verify_result={"isValid": False})
r = asyncio.run(mod.premium(FakeRequest({"X-PAYMENT": good_b64})))
assert r.status_code == 402 and len(calls) == 1
print("ok - fastapi header presence alone never serves (verify consulted and denied)")

print("python smoke: all scenarios passed")
`);
  const res = spawnSync('python3', [smokePath], { encoding: 'utf8', cwd: pyDir });
  const out = (res.stdout || '').trim();
  if (out) console.log(out.split(/\r?\n/).map((l) => '# [py] ' + l).join('\n'));
  if (res.status !== 0) {
    throw new Error(`python smoke failed (exit ${res.status})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  assert.ok(out.includes('python smoke: all scenarios passed'));
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n1..${passed + failed}`);
console.log(`# pass ${passed}, fail ${failed}`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
if (failed > 0) {
  console.log('# failures:');
  for (const f of failures) console.log('#   - ' + f.name);
  process.exit(1);
}
process.exit(0);
