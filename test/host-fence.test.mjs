/**
 * Host-plane test: the /{prefix}/api route must sit behind the connection
 * trust fence (Host/Origin + browser auth) — cross-site calls get refused
 * with the rejection status before reaching any endpoint logic.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-continue-fence-'))
mkdirSync(join(home, 'dsh-continue'), { recursive: true })
process.env.DSH_HOME = home
process.on('exit', () => { try { rmSync(home, { recursive: true, force: true }) } catch {} })

const require = createRequire(import.meta.url)
const plugin = require('../src/index.js')

function makeHarness(options = {}) {
  const { rejection, config = {}, mode = 'legacy', peer } = options
  const routes = []
  const disposables = []
  const authCalls = { requestRejection: 0, admit: 0 }
  const defaultConnection = mode === 'new'
    ? {
        requestRejection: () => { authCalls.requestRejection += 1; return 403 },
        admit: () => { authCalls.admit += 1; return { rejection: 403 } },
      }
    : {
        requestRejection: () => { authCalls.requestRejection += 1; return rejection },
      }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    settings: { register: (ns, schema, opts) => ({ get: () => ({ ...((opts && opts.base) || {}) }), update: async () => {}, watch: () => {} }) },
    effect: (factory) => { const d = factory(); if (typeof d === 'function') disposables.push(d); return d },
    on: () => () => {},
    get: () => undefined,
    sessions: {},
    webServer: { register: (route) => routes.push(route) },
  }
  // Distinguish "not provided" from explicit `connection: undefined` so the
  // missing-connection branch is actually exercised.
  if (Object.prototype.hasOwnProperty.call(options, 'connection')) ctx.connection = options.connection
  else ctx.connection = defaultConnection
  plugin.apply(ctx, config)
  return { routes, ctx, authCalls }
}

function fakeReq(url) { return { method: 'GET', url, headers: {} } }
function fakeRes() {
  const res = { statusCode: null, headers: {}, body: '' }
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = {}
    for (const [k, v] of Object.entries(headers || {})) res.headers[k.toLowerCase()] = v
  }
  res.end = (payload) => { res.body = payload === undefined || payload === null ? '' : String(payload) }
  return res
}

async function callRoute(route, { mode = 'legacy', peer } = {}) {
  const res = fakeRes()
  if (mode === 'new') await route.handler(fakeReq('/dsh-continue/api/status'), res, peer)
  else await route.handler(fakeReq('/dsh-continue/api/status'), res)
  let payload
  if (res.body) {
    try { payload = JSON.parse(res.body) } catch { /* 非 JSON 响应由原始体断言负责 */ }
  }
  return { status: res.statusCode, headers: res.headers, body: res.body, payload }
}

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function assertJsonError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.body, '', '拒绝响应必须是非空 JSON')
  assert.ok(res.payload && typeof res.payload === 'object', '拒绝响应必须是 JSON 对象')
  assert.equal(typeof res.payload.error, 'string')
  assert.ok(res.payload.error.length > 0)
  if (pattern) assert.match(res.payload.error, pattern)
}

test('plugin injects the connection service for the trust fence', () => {
  assert.ok(plugin.inject.includes('connection'))
})

test('every route sits behind the connection trust fence', async () => {
  const { routes } = makeHarness({ rejection: 401 })
  assert.ok(routes.length >= 1)
  for (const route of routes) {
    const res = await callRoute(route)
    assert.equal(res.status, 401, 'unauthenticated request must be refused')
  }
})

test('fenced route serves requests once the fence allows', async () => {
  const { routes } = makeHarness({ rejection: undefined })
  const res = await callRoute(routes[0])
  assert.notEqual(res.status, 401, 'allowed request must not be refused by the fence')
  assert.equal(res.status, 200)
})

// ── DSH 0.3 宿主鉴权契约（issue #11）─────────────────────────────────────

test('新宿主：路由声明 auth required，owner peer 放行且不调用旧 connection API', async () => {
  const env = makeHarness({ mode: 'new' })
  assert.equal(env.routes.length, 1)
  assert.equal(env.routes[0].auth, 'required')
  assert.equal(env.routes[0].path, '/dsh-continue/api')
  const res = await callRoute(env.routes[0], { mode: 'new', peer: ownerPeer() })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.equal(res.payload.armed, true)
  assert.deepEqual(env.authCalls, { requestRejection: 0, admit: 0 })
})

test('新宿主：无 peer / 非 owner / 已中止 peer 返回非空 JSON 403/401', async () => {
  const env = makeHarness({ mode: 'new' })
  const cases = [
    { peer: undefined, status: 403, pattern: /peer/i },
    { peer: null, status: 403, pattern: /peer/i },
    { peer: {}, status: 403, pattern: /owner/i },
    { peer: { principal: { kind: 'user' } }, status: 403, pattern: /owner/i },
    { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
  ]
  for (const item of cases) {
    const res = await callRoute(env.routes[0], { mode: 'new', peer: item.peer })
    assertJsonError(res, item.status, item.pattern)
  }
  assert.deepEqual(env.authCalls, { requestRejection: 0, admit: 0 })
})

test('新宿主：connection getter 抛错也不影响 owner peer 放行', async () => {
  const env = makeHarness({ mode: 'new' })
  Object.defineProperty(env.ctx, 'connection', {
    configurable: true,
    get() { throw new Error('connection getter exploded') },
  })
  const res = await callRoute(env.routes[0], { mode: 'new', peer: ownerPeer() })
  assert.equal(res.status, 200)
  assert.equal(res.payload.armed, true)
})

test('新宿主：peer 属性 getter 抛错时 fail-closed 403 JSON', async () => {
  const env = makeHarness({ mode: 'new' })
  const cases = [
    { get principal() { throw new Error('principal getter exploded') } },
    { principal: { kind: 'owner' }, get signal() { throw new Error('signal getter exploded') } },
    { get principal() { return { get kind() { throw new Error('kind getter exploded') } } } },
  ]
  for (const peer of cases) {
    const res = await callRoute(env.routes[0], { mode: 'new', peer })
    assertJsonError(res, 403, /peer|owner/i)
  }
})

test('旧宿主：requestRejection 状态码保留且拒绝返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = makeHarness({ rejection: status })
    const res = await callRoute(env.routes[0])
    assertJsonError(res, status, status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i)
    assert.deepEqual(env.authCalls, { requestRejection: 1, admit: 0 })
  }
  const allowed = makeHarness({ rejection: undefined })
  const ok = await callRoute(allowed.routes[0])
  assert.equal(ok.status, 200)
  assert.deepEqual(allowed.authCalls, { requestRejection: 1, admit: 0 })
})

test('旧宿主：null/非法的 requestRejection 返回值回落 403 而非放行', async () => {
  for (const rejection of [null, true, 302, 600, 'denied', 0, NaN]) {
    const env = makeHarness({ rejection })
    const res = await callRoute(env.routes[0])
    assertJsonError(res, 403, /forbidden/i)
  }
})

test('旧宿主：仅有 admit() 无 requestRejection 时 fail-closed 403', async () => {
  const env = makeHarness({ connection: { admit: () => ({}) } })
  const res = await callRoute(env.routes[0])
  assertJsonError(res, 403, /peer/i)
})

test('旧宿主：connection 缺失或无鉴权 API 时放行', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function' }]) {
    const env = makeHarness({ connection })
    const res = await callRoute(env.routes[0])
    assert.equal(res.status, 200)
    assert.equal(res.payload.armed, true)
  }
})

test('旧宿主：connection 访问抛错或 requestRejection 抛错时 fail-closed 403 JSON', async () => {
  const throwingCall = makeHarness({
    connection: { requestRejection: () => { throw new Error('trust service exploded') } },
  })
  assertJsonError(await callRoute(throwingCall.routes[0]), 403, /trust check failed/i)

  const throwingGetter = makeHarness({})
  Object.defineProperty(throwingGetter.ctx, 'connection', {
    configurable: true,
    get() { throw new Error('connection getter exploded') },
  })
  assertJsonError(await callRoute(throwingGetter.routes[0]), 403, /trust check failed/i)
})

test('旧宿主：requestRejection / admit getter 抛错时 fail-closed 403 JSON', async () => {
  const throwingRequestRejection = makeHarness({
    connection: {
      get requestRejection() { throw new Error('requestRejection getter exploded') },
    },
  })
  assertJsonError(await callRoute(throwingRequestRejection.routes[0]), 403, /trust check failed/i)

  const throwingAdmit = makeHarness({
    connection: {
      requestRejection: undefined,
      get admit() { throw new Error('admit getter exploded') },
    },
  })
  assertJsonError(await callRoute(throwingAdmit.routes[0]), 403, /trust check failed/i)
})

test('旧宿主：requestRejection 可用时不读取 admit getter', async () => {
  const env = makeHarness({
    connection: {
      requestRejection: () => undefined,
      get admit() { throw new Error('admit getter exploded') },
    },
  })
  const res = await callRoute(env.routes[0])
  assert.equal(res.status, 200)
  assert.equal(res.payload.armed, true)
})
