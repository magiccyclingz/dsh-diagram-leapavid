// Assert that every route this plugin registers uses DSH's request fence:
// DSH 0.3 enforces WebRoute auth ('required') before calling the handler;
// legacy DSH 0.2 exposes ctx.connection.requestRejection() instead.
// Usage: node scripts/test-access.mjs
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const PREFIX = '/api/diagram-leapavid'

function makeResponse() {
  return {
    status: 0,
    headers: null,
    body: '',
    headersSent: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(chunk) {
      this.body += chunk == null ? '' : String(chunk)
    },
  }
}

function makeRequest({ method = 'GET', url = PREFIX + '/health', body = null } = {}) {
  const req = { method, url, headers: {} }
  const chunks = body == null ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  req[Symbol.asyncIterator] = async function* () {
    yield* chunks
  }
  return req
}

// Mount the real plugin against a stub Context and capture the registered
// prefix route, so the assertions exercise index.js itself.
// - legacy: DSH 0.2, handler-side ctx.connection.requestRejection(req).
// - modern: DSH 0.3, WebRoute auth is enforced before the handler runs and
//   connection.requestRejection no longer exists.
function mount(mode, rejection) {
  let route = null
  const ctx = {
    connection: mode === 'legacy' ? { requestRejection: () => rejection } : {},
    webServer: {
      register(registered) {
        route = registered
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    logger: { warn() {} },
  }
  apply(ctx)
  assert.ok(route && route.handler, 'apply() must register the /api/diagram-leapavid handler')
  assert.equal(route.auth, 'required', 'route must require DSH WebRoute admission')
  return route
}

function expectFence(res, status, label) {
  assert.equal(res.status, status, label + ': refusal status must be ' + status)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false, label + ': refusal payload')
  assert.equal(payload.error, status === 401 ? '需要登录 DSH 才能使用图表工坊接口' : '请求来源未被 DSH 接受')
  assert.equal(payload.prompt, undefined, label + ': prompt must not be composed for a refused caller')
  assert.equal(payload.palettes, undefined, label + ': palettes must not be served to a refused caller')
  assert.equal(payload.specs, undefined, label + ': health payload must not leak')
}

const probes = [
  { label: 'GET /health', request: { method: 'GET', url: PREFIX + '/health' } },
  { label: 'GET /palettes', request: { method: 'GET', url: PREFIX + '/palettes' } },
  {
    label: 'POST /prompt',
    request: {
      method: 'POST',
      url: PREFIX + '/prompt',
      body: { slug: 'flowchart', name: '测试图', content: 'A -> B' },
    },
  },
]

// 1. Legacy DSH 0.2: the handler-side fence rejects refused callers on every route.
for (const status of [401, 403]) {
  for (const probe of probes) {
    const res = makeResponse()
    await mount('legacy', status).handler(makeRequest(probe.request), res)
    expectFence(res, status, probe.label)
  }
}

// 2. Modern DSH 0.3: no requestRejection method. The route declares
// auth:'required', which is enforced by the host before the handler.
// An admitted caller's request must be served without calling the removed API.
const modern = mount('modern')
const health = makeResponse()
await modern.handler(makeRequest(probes[0].request), health)
assert.equal(health.status, 200)
const healthBody = JSON.parse(health.body)
assert.equal(healthBody.ok, true)
assert.ok(Array.isArray(healthBody.specs) && healthBody.specs.length > 0, 'health still lists the spec tiers')

const palettes = makeResponse()
await modern.handler(makeRequest(probes[1].request), palettes)
assert.equal(palettes.status, 200)
assert.ok(Array.isArray(JSON.parse(palettes.body).palettes), 'palettes still served to an admitted caller')

const prompt = makeResponse()
await modern.handler(makeRequest(probes[2].request), prompt)
assert.equal(prompt.status, 200)
const promptBody = JSON.parse(prompt.body)
assert.ok(promptBody.prompt && promptBody.prompt.includes('执行契约'), 'admitted POST still composes the prompt')
assert.equal(promptBody.slug, 'flowchart')

// 3. An admitted legacy caller also keeps working, including the route's own 404s.
const legacyHealth = makeResponse()
await mount('legacy', undefined).handler(makeRequest(probes[0].request), legacyHealth)
assert.equal(legacyHealth.status, 200)

const missing = makeResponse()
await modern.handler(makeRequest({ method: 'GET', url: PREFIX + '/nope' }), missing)
assert.equal(missing.status, 404)

console.log('ok: ' + probes.length + ' probes fenced for legacy 401/403 + modern auth=required, admitted requests still served')
