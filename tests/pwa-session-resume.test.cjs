const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function harness(refresh, initial = { user: { id: 'owner' }, access_token: 'expired', refresh_token: 'valid' }) {
  const calls = [];
  let session = initial;
  const auth = {
    refreshSession: async () => { calls.push('refresh'); return refresh(session, next => { session = next; }); },
    getSession: async () => { calls.push('getSession'); return { data: { session }, error: null }; },
    getUser: async token => { calls.push(`getUser:${token}`); return { data: { user: session.user }, error: null }; },
    signOut: async () => { calls.push('signOut'); return { error: null }; },
  };
  const source = ts.transpileModule(fs.readFileSync('lib/cloud.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports,
    process: { env: { NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test' } },
    require: name => name === '@supabase/supabase-js' ? { createClient: () => ({ auth }) } : name === './data' ? { isSnapshot: () => true } : require(name),
    URL, navigator: { onLine: true }, localStorage: { getItem: () => null },
    window: { dispatchEvent: () => calls.push('session-replaced') },
    fetch: async () => { calls.push('network request'); throw Error('unexpected device claim'); },
  });
  return { api: module.exports, calls };
}

test('resume refreshes an expired access token before verifying the recovered session', async () => {
  const h = harness(async (old, set) => {
    const session = { ...old, access_token: 'fresh', refresh_token: 'rotated' };
    set(session);
    return { data: { session }, error: null };
  });
  const recovered = await h.api.resumeSession();
  assert.equal(recovered.user.id, 'owner');
  assert.equal(recovered.access_token, 'fresh');
  assert.equal((await h.api.verifySession(true)).user.id, 'owner');
  assert.deepEqual(h.calls, ['refresh', 'getSession', 'getUser:fresh']);
});

test('concurrent resume requests share one refresh', async () => {
  const h = harness(async session => ({ data: { session }, error: null }));
  await Promise.all([h.api.resumeSession(), h.api.resumeSession()]);
  assert.deepEqual(h.calls, ['refresh']);
});

test('transient refresh failure is not treated as a device replacement', async () => {
  const h = harness(async () => ({ data: { session: null }, error: { name: 'AuthRetryableFetchError', message: 'network unavailable' } }));
  await assert.rejects(h.api.resumeSession());
  assert.deepEqual(h.calls, ['refresh']);
});

test('a device without a stored session remains signed out', async () => {
  const h = harness(async () => ({ data: { session: null }, error: { name: 'AuthSessionMissingError', message: 'Auth session missing!' } }), null);
  assert.equal(await h.api.resumeSession(), null);
  assert.deepEqual(h.calls, ['refresh', 'getSession']);
});

test('startup ignores a temporary null initial event while the session recovers', async () => {
  const source = fs.readFileSync('app/workspace.tsx', 'utf8');
  const start = source.indexOf('    function recoverInitialSession() {');
  const end = source.indexOf('    const sessionReplaced =', start);
  assert.ok(start >= 0 && end > start);
  const applied = [];
  let completeRefresh;
  const refreshing = new Promise(resolve => { completeRefresh = resolve; });
  const context = {
    resumeSession: () => refreshing,
    applySession: async session => applied.push(session),
    setToast: () => {},
    window: { addEventListener: () => {} },
    watchSession: callback => { callback(null, 'INITIAL_SESSION'); return () => {}; },
    retrySession: null, hydratingUserId: null, hydratedUserId: null,
    activeUserIdRef: { current: null },
    initialSessionPending: true, initialSessionFailed: false,
  };
  vm.runInNewContext(source.slice(start, end), context);
  assert.deepEqual(applied, []);
  completeRefresh({ user: { id: 'owner' }, access_token: 'fresh' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(applied.length, 1);
  assert.equal(applied[0].user.id, 'owner');
});
