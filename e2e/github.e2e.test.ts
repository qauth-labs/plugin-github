/**
 * The plugin end to end, where an operator runs it: QAuth's released server
 * image with the plugin installed on top (e2e/Dockerfile), against a mock
 * GitHub Enterprise Server on the deployment's private network. The suite
 * configures the plugin through the admin API, as an operator does, and signs
 * in as a browser and the ceremony app's page do: through the server's
 * redirects and its Interaction API.
 *
 * Run it through e2e/run.sh.
 */
import { createHash, randomBytes } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  Admin,
  answerStep,
  browse,
  CookieJar,
  databaseDump,
  interactionIdOf,
  issuedTokens,
  linkWithClass,
  literal,
  logsOf,
  MOCK,
  mockCalls,
  mockClient,
  type MockPerson,
  readStep,
  SERVER,
  setPerson,
  sql,
  STEPS,
  type StepView,
} from './harness.js';

/** Where the test application wants the code; nothing listens there. */
const REDIRECT_URI = 'http://127.0.0.1:9/plugin-github-e2e/callback';
/** The callback this provider alone uses. */
const CALLBACK = 'http://localhost:3000/upstream/github/callback';
/** The mock GitHub under the name the operator's allowlist names. */
const LISTED_BASE_URL = 'https://mock-github:8443';
/** The same mock under a name the allowlist does not name. */
const UNLISTED_BASE_URL = 'https://mock-github-unlisted:8443';

const SIGN_IN_FAILED = 'urn:qauth:event:user.sign_in_failed:v1-rc.0';
const REGISTERED = 'urn:qauth:event:user.registered:v1-rc.0';

let admin: Admin;
let clientId: string;
let realmId: string;

function isRedirect(response: Response): boolean {
  return response.status === 302 || response.status === 303;
}

/** Configure the plugin for the realm and enable it, through the admin API. */
async function configure(baseUrl: string): Promise<void> {
  const { clientId: githubClientId, clientSecret } = mockClient();
  const current = await admin.call('GET', '/plugins/github');
  expect(current.status).toBe(200);
  const sealed = await admin.call('POST', '/secrets/seal', {
    operation: 'plugins.update',
    member: '/secrets/clientSecret',
    params: { plugin: 'github' },
    value: clientSecret,
  });
  expect(sealed.status, JSON.stringify(sealed.body)).toBe(200);
  const body = {
    version: current.body['version'],
    config: { clientId: githubClientId, baseUrl },
    secrets: { clientSecret: { sealed: sealed.body['sealed'] } },
  };
  const configured = await admin.call('POST', '/plugins/github/config', body, {
    'if-match': current.etag,
    'qauth-approval': await admin.approved('plugins.update', body),
  });
  expect(configured.status, JSON.stringify(configured.body)).toBe(200);
  if (configured.body['enabled'] !== true) {
    const enableBody = { version: configured.body['version'] };
    const enabled = await admin.call('POST', '/plugins/github/enable', enableBody, {
      'if-match': configured.etag,
      'qauth-approval': await admin.approved('plugins.enable', enableBody),
    });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    expect(enabled.body['enabled']).toBe(true);
  }
}

/** A sign-in started at the server and sent on to GitHub. */
interface StartedSignIn {
  readonly jar: CookieJar;
  /** GitHub's authorization page, as the server sent the browser there. */
  readonly providerUrl: URL;
}

/** An application asks the server to sign someone in through GitHub. */
async function startSignIn(extra: Readonly<Record<string, string>> = {}): Promise<StartedSignIn> {
  const jar = new CookieJar();
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL('/oauth/authorize', SERVER);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: 'openid',
    state: randomBytes(16).toString('base64url'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    qauth_upstream: 'github',
    ...extra,
  }).toString();
  const toStart = await browse(jar, authorize);
  expect(isRedirect(toStart)).toBe(true);
  const startUrl = toStart.headers.get('location') ?? '';
  expect(startUrl).toMatch(/^\/interaction\/v1-rc\.0\/upstream\/github\/start\?/);
  const start = await browse(jar, startUrl);
  expect(start.status).toBe(200);
  const href = linkWithClass(await start.text(), 'alt-action');
  expect(href).toBeDefined();
  return { jar, providerUrl: new URL(href ?? '') };
}

/**
 * The person signs in at the mock's authorization page; the URL GitHub sends
 * the browser back to. The suite reaches the mock from the host as localhost.
 */
async function atGitHub(providerUrl: URL): Promise<URL> {
  const page = new URL(providerUrl.pathname + providerUrl.search, MOCK);
  const answer = await fetch(page, { redirect: 'manual' });
  expect(isRedirect(answer)).toBe(true);
  const back = new URL(answer.headers.get('location') ?? '');
  expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
  return back;
}

/** The interaction whose page the browser was sent to. */
function pageOf(response: Response): string {
  expect(isRedirect(response)).toBe(true);
  const id = interactionIdOf(new URL(response.headers.get('location') ?? '', SERVER));
  expect(id, String(response.headers.get('location'))).toBeDefined();
  return id ?? '';
}

/** What the person answers a step with, on the way to the application. */
function answerTo(view: StepView): Record<string, unknown> {
  switch (view.step) {
    case STEPS.upstreamLink:
      // No account holds this GitHub account: start a new one.
      expect(view.params[STEPS.upstreamLink]).toMatchObject({
        provider: { provider: 'github', name: 'GitHub' },
        create: true,
      });
      return { decision: 'create' };
    case STEPS.profile:
      return {};
    case STEPS.consent:
      return { decision: 'allow', remember: true };
    default:
      throw new Error(`unexpected step ${view.step}, error ${JSON.stringify(view.error)}`);
  }
}

/** A sign-in that reached the application. */
interface SignedIn {
  readonly code: string;
  /** The steps the person was asked on the way, in order. */
  readonly steps: readonly string[];
}

/** Follow the server from the callback to the application, answering each step it asks. */
async function toApplication(jar: CookieJar, afterCallback: Response): Promise<SignedIn> {
  expect(isRedirect(afterCallback), await afterCallback.clone().text()).toBe(true);
  const steps: string[] = [];
  let next = new URL(afterCallback.headers.get('location') ?? '', SERVER);
  for (let hop = 0; hop < 10; hop += 1) {
    if (next.href.startsWith(REDIRECT_URI)) {
      expect(next.searchParams.get('error')).toBeNull();
      const code = next.searchParams.get('code');
      expect(code).not.toBeNull();
      return { code: code ?? '', steps };
    }
    const id = interactionIdOf(next);
    if (id === undefined) {
      const response = await browse(jar, next);
      expect(isRedirect(response), await response.clone().text()).toBe(true);
      next = new URL(response.headers.get('location') ?? '', SERVER);
      continue;
    }
    let view = await readStep(id);
    for (;;) {
      // A step asked twice is an answer the server refused.
      expect(steps, JSON.stringify(view)).not.toContain(view.step);
      steps.push(view.step);
      const answered = await answerStep(jar, id, view, answerTo(view));
      if (answered.result === 'redirect') {
        next = new URL(answered.location, SERVER);
        break;
      }
      view = answered.interaction;
    }
  }
  throw new Error('the server did not send the browser back to the application');
}

/** A whole sign-in of `person`, in a new browser. */
async function signIn(person: MockPerson): Promise<SignedIn> {
  await setPerson(person);
  const { jar, providerUrl } = await startSignIn();
  return toApplication(jar, await browse(jar, await atGitHub(providerUrl)));
}

/** The accounts the GitHub credential of `id` belongs to. */
function accountsOf(id: number): string[] {
  return sql(
    `SELECT user_id FROM user_credentials
     WHERE provider_type = 'github' AND external_sub = ${literal(String(id))}`
  );
}

function userCount(): number {
  return Number(sql('SELECT count(*) FROM users')[0]);
}

/** The attributes the plugin wrote for an account: key, value and whether verified. */
function attributesOf(accountId: string): { key: string; value: string; verified: boolean }[] {
  return sql(
    `SELECT attr_key, attr_value, verified FROM user_attributes
     WHERE user_id = ${literal(accountId)} AND source = 'github' ORDER BY attr_key`
  ).map((row) => {
    const [key = '', value = '', verified = ''] = row.split('|');
    return { key, value, verified: verified === 't' };
  });
}

function failedSignIns(reason: string): number {
  return Number(
    sql(
      `SELECT count(*) FROM events WHERE type = ${literal(SIGN_IN_FAILED)}
       AND data->>'method' = 'upstream' AND data->>'reason' = ${literal(reason)}`
    )[0]
  );
}

const octo: MockPerson = {
  id: 58_000_001,
  login: 'octo-first',
  name: 'Octo First',
  emails: [
    { email: 'octo@example.com', primary: true, verified: true },
    { email: '58000001+octo-first@users.noreply.example.com', primary: false, verified: true },
  ],
};

beforeAll(async () => {
  const [master] = sql(`SELECT id FROM realms WHERE name = 'master'`);
  if (master === undefined) throw new Error('no master realm');
  realmId = master;
  const registered = await fetch(`${SERVER}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'plugin-github e2e application',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'openid',
    }),
  });
  expect(registered.status).toBe(201);
  clientId = ((await registered.json()) as { client_id: string }).client_id;
  admin = await Admin.create(realmId, clientId);
});

describe('the boot', () => {
  it('loads the plugin as an operator-installed package while PLUGIN_API_ENABLED is on', () => {
    expect(logsOf('auth-server')).toContain(
      'AuthMethod plugin @qauth-labs/plugin-github loaded: github (github)'
    );
  });

  it('skips the plugin with PLUGIN_API_ENABLED off, and says why', () => {
    const log = logsOf('auth-server-plugin-api-off');
    expect(log).toContain(
      'The AuthMethod plugin @qauth-labs/plugin-github is not loaded: it is not a first-party plugin, and the experimental plugin API is off.'
    );
    expect(log).not.toContain('AuthMethod plugin @qauth-labs/plugin-github loaded');
  });

  it('lists the plugin in the admin API, not configured yet', async () => {
    const plugin = await admin.call('GET', '/plugins/github');
    expect(plugin.status).toBe(200);
    expect(plugin.body).toMatchObject({
      type: 'github',
      package: '@qauth-labs/plugin-github',
      firstParty: false,
      contract: 'qauth-auth-method/1-rc.1',
      enabled: false,
    });
  });
});

describe('a private base URL', () => {
  it('is refused while the operator allowlist does not name it', async () => {
    await configure(UNLISTED_BASE_URL);
    await setPerson(octo);
    const refusedBefore = failedSignIns('upstream_unavailable');
    const callsBefore = (await mockCalls()).length;

    const { jar, providerUrl } = await startSignIn();
    expect(providerUrl.origin).toBe(UNLISTED_BASE_URL);
    const back = await atGitHub(providerUrl);
    const callback = await browse(jar, back);

    expect(await readStep(pageOf(callback))).toMatchObject({
      step: STEPS.upstream,
      error: 'provider_unavailable',
    });
    expect(failedSignIns('upstream_unavailable')).toBe(refusedBefore + 1);
    // The egress client refused the address before anything was sent: the
    // mock saw the browser at its authorization page, and nothing else.
    const calls = (await mockCalls()).slice(callsBefore);
    expect(calls.map((call) => call.path)).toEqual(['/login/oauth/authorize']);
    expect(logsOf('auth-server')).toContain('egress call blocked');
    expect(accountsOf(octo.id)).toEqual([]);
  });

  it('works once it is the name the allowlist names', async () => {
    await configure(LISTED_BASE_URL);
    const { providerUrl } = await startSignIn();
    expect(providerUrl.origin).toBe(LISTED_BASE_URL);
  });
});

describe('the stored client secret', () => {
  it.each([
    ['another server', { baseUrl: UNLISTED_BASE_URL }],
    ['github.com, by leaving the base URL out', {}],
  ])('is not kept for %s', async (_case, moved) => {
    const current = await admin.call('GET', '/plugins/github');
    const body = {
      version: current.body['version'],
      config: { clientId: mockClient().clientId, ...moved },
    };
    const refused = await admin.call('POST', '/plugins/github/config', body, {
      'if-match': current.etag,
      'qauth-approval': await admin.approved('plugins.update', body),
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('clientSecret');
    const after = await admin.call('GET', '/plugins/github');
    expect(after.body['config']).toMatchObject({ baseUrl: LISTED_BASE_URL });
  });
});

describe('sign-in', () => {
  let account: string;

  it('the first sign-in creates an account keyed by the numeric id', async () => {
    const before = userCount();
    const first = await signIn(octo);
    // The person was asked whether to start a new account.
    expect(first.steps[0]).toBe(STEPS.upstreamLink);

    const accounts = accountsOf(octo.id);
    expect(accounts).toHaveLength(1);
    account = accounts[0] ?? '';
    expect(userCount()).toBe(before + 1);
    // The subject is the id, under the GitHub that issued it; never the login.
    const [credential] = sql(
      `SELECT external_sub, credential_data->>'iss' FROM user_credentials
       WHERE user_id = ${literal(account)} AND provider_type = 'github'`
    );
    expect(credential).toBe(`${String(octo.id)}|${LISTED_BASE_URL}`);
    expect(
      sql(`SELECT 1 FROM user_credentials WHERE external_sub = ${literal(octo.login)}`)
    ).toEqual([]);
    expect(
      sql(
        `SELECT data->>'method' FROM events
         WHERE type = ${literal(REGISTERED)} AND subject_id = ${literal(account)}`
      )
    ).toEqual(['upstream']);
  });

  it('stores the primary verified email as verified, the login and the name as unverified', () => {
    expect(attributesOf(account)).toEqual([
      { key: 'email', value: 'octo@example.com', verified: true },
      { key: 'name', value: 'Octo First', verified: false },
      { key: 'preferred_username', value: 'octo-first', verified: false },
    ]);
  });

  it('a renamed login signs in the same account', async () => {
    const before = userCount();
    const returning = await signIn({ ...octo, login: 'octo-renamed', name: 'Octo Renamed' });
    expect(returning.steps).not.toContain(STEPS.upstreamLink);
    expect(accountsOf(octo.id)).toEqual([account]);
    expect(userCount()).toBe(before);
  });

  it('a changed email address signs in the same account, and no new account is created', async () => {
    const before = userCount();
    await signIn({
      ...octo,
      emails: [{ email: 'octo-changed@example.com', primary: true, verified: true }],
    });
    expect(accountsOf(octo.id)).toEqual([account]);
    expect(userCount()).toBe(before);
  });

  it('only a primary and verified email becomes a verified attribute', async () => {
    const unverified: MockPerson = {
      id: 58_000_002,
      login: 'octo-unverified',
      name: null,
      emails: [
        { email: 'primary-unverified@example.com', primary: true, verified: false },
        { email: 'other-verified@example.com', primary: false, verified: true },
      ],
    };
    await signIn(unverified);
    const [second] = accountsOf(unverified.id);
    expect(second).toBeDefined();
    expect(second).not.toBe(account);
    // The primary address, unverified; the verified address that is not
    // primary is not taken at all.
    expect(attributesOf(second ?? '')).toEqual([
      { key: 'email', value: 'primary-unverified@example.com', verified: false },
      { key: 'preferred_username', value: 'octo-unverified', verified: false },
    ]);
    expect(
      sql(`SELECT 1 FROM user_attributes WHERE attr_value = 'other-verified@example.com'`)
    ).toEqual([]);
    // No address of the first account is verified but the one it began with.
    expect(
      sql(
        `SELECT attr_value FROM user_attributes
         WHERE source = 'github' AND attr_key = 'email' AND verified`
      )
    ).toEqual(['octo@example.com']);
  });

  it('a callback with a wrong state is refused', async () => {
    await setPerson(octo);
    const mismatchesBefore = failedSignIns('transaction_mismatch');
    const tokensBefore = (await issuedTokens()).length;
    const { jar, providerUrl } = await startSignIn();
    const back = await atGitHub(providerUrl);
    expect(back.searchParams.get('state')).toBe(providerUrl.searchParams.get('state'));

    const forged = new URL(back);
    forged.searchParams.set('state', randomBytes(32).toString('base64url'));
    const refused = await browse(jar, forged);

    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('We could not sign you in');
    expect(failedSignIns('transaction_mismatch')).toBe(mismatchesBefore + 1);
    // The code was never redeemed.
    expect(await issuedTokens()).toHaveLength(tokensBefore);
  });
});

describe('a sign-in the application asks to be a new one', () => {
  it.each([{ prompt: 'login' }, { max_age: '0' }])(
    'is not taken from GitHub, which never says when the person signed in, for %o',
    async (asked) => {
      await setPerson(octo);
      const { jar, providerUrl } = await startSignIn(asked);
      // GitHub has no parameter for it, so none is made up.
      expect(providerUrl.searchParams.has('prompt')).toBe(false);
      expect(providerUrl.searchParams.has('max_age')).toBe(false);
      const view = await readStep(pageOf(await browse(jar, await atGitHub(providerUrl))));
      expect(view).toMatchObject({ step: STEPS.upstream, error: 'provider_error' });
    }
  );
});

describe('the access token', () => {
  it('is not in the database, the logs or the events', async () => {
    const tokens = await issuedTokens();
    // One per completed sign-in above.
    expect(tokens.length).toBeGreaterThanOrEqual(4);

    const dump = databaseDump();
    const events = sql('SELECT row_to_json(events)::text FROM events').join('\n');
    const logs = [logsOf('auth-server'), logsOf('auth-server-plugin-api-off')].join('\n');
    expect(events).toContain(REGISTERED);
    for (const token of tokens) {
      expect(dump.includes(token), 'a token in the database').toBe(false);
      expect(events.includes(token), 'a token in the events').toBe(false);
      expect(logs.includes(token), 'a token in the logs').toBe(false);
    }
    // Nor is the client secret, which the server keeps sealed.
    const { clientSecret } = mockClient();
    expect(dump.includes(clientSecret), 'the client secret in the database').toBe(false);
    expect(logs.includes(clientSecret), 'the client secret in the logs').toBe(false);
  });
});
