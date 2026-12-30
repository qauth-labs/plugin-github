/**
 * What the end-to-end suite drives the deployment with: a browser of sorts (a
 * cookie jar and a client of the Interaction API), the admin API (an admin
 * account, a DPoP-bound access token and a fresh DPoP proof for each call),
 * the database and the logs (through docker compose), and the mock GitHub's
 * control API. e2e/run.sh starts the deployment and sets the environment.
 */
import { execFileSync } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  randomUUID,
  sign,
  type webcrypto,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type JsonWebKey = webcrypto.JsonWebKey;

/** The server's public listener, as the suite reaches it. */
export const SERVER = 'http://localhost:3000';
/** The admin API's listener. */
export const ADMIN = 'http://localhost:3002';
/** What DPoP proofs for the admin API name: the server's ADMIN_API_BASE_URL. */
const ADMIN_BASE_URL = 'https://admin.qauth.test';
/** The mock GitHub, from the host. */
export const MOCK = 'https://localhost:8443';
/** The admin API's version prefix. */
const ADMIN_PREFIX = '/admin/v1-rc.0';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set: run the suite through e2e/run.sh`);
  }
  return value;
}

/** Run `docker compose` on the suite's deployment; its standard output. */
export function compose(...args: string[]): string {
  return execFileSync('docker', ['compose', '--file', required('E2E_COMPOSE_FILE'), ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Run one SQL statement in the server's database; its rows, one line each, columns split by `|`. */
export function sql(statement: string): string[] {
  const out = compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '--username=qauth',
    '--dbname=qauth',
    '--no-align',
    '--tuples-only',
    '--quiet',
    '--set=ON_ERROR_STOP=1',
    '--command',
    statement
  );
  return out.split('\n').filter((line) => line !== '');
}

/** A SQL string literal. */
export function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Everything the server's database holds, as `pg_dump` writes it. */
export function databaseDump(): string {
  return compose(
    'exec',
    '-T',
    'postgres',
    'pg_dump',
    '--username=qauth',
    '--dbname=qauth',
    '--data-only'
  );
}

/** A service's log, as docker keeps it. */
export function logsOf(service: string): string {
  return compose('logs', '--no-color', '--no-log-prefix', service);
}

/** The client secret the mock GitHub expects, and the client id. */
export function mockClient(): { clientId: string; clientSecret: string } {
  return {
    clientId: required('MOCK_GITHUB_CLIENT_ID'),
    clientSecret: required('MOCK_GITHUB_CLIENT_SECRET'),
  };
}

// ---------------------------------------------------------------------------
// The mock GitHub's control API.

export interface MockEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

export interface MockPerson {
  id: number;
  login: string;
  name: string | null;
  emails: MockEmail[];
}

export interface MockCall {
  method: string;
  host: string;
  path: string;
}

async function mockControl(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`${MOCK}/_control${path}`, init);
  if (!response.ok) throw new Error(`mock control ${path}: ${String(response.status)}`);
  return response.json();
}

/** Set the person who signs in at the mock's authorization page next. */
export async function setPerson(person: MockPerson): Promise<void> {
  await mockControl('/person', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(person),
  });
}

/** Every access token the mock issued. */
export async function issuedTokens(): Promise<string[]> {
  return ((await mockControl('/tokens')) as { tokens: string[] }).tokens;
}

/** Every call the mock answered. */
export async function mockCalls(): Promise<MockCall[]> {
  return ((await mockControl('/calls')) as { calls: MockCall[] }).calls;
}

// ---------------------------------------------------------------------------
// A browser of sorts.

/** The cookies the server set, by name. Every request goes to one origin. */
export class CookieJar {
  private readonly cookies = new Map<string, string>();

  storeFrom(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';', 1)[0] ?? '';
      const equals = pair.indexOf('=');
      if (equals <= 0) continue;
      const name = pair.slice(0, equals).trim();
      const value = pair.slice(equals + 1).trim();
      if (/;\s*max-age=0\b/i.test(header) || value === '') {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

/** Open a page of the server with the jar's cookies; redirects are not followed. */
export async function browse(jar: CookieJar, url: string | URL): Promise<Response> {
  const cookie = jar.header();
  const response = await fetch(new URL(url, SERVER), {
    headers: cookie === undefined ? {} : { cookie },
    redirect: 'manual',
  });
  jar.storeFrom(response);
  return response;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Decode the character references in an HTML attribute value. */
export function decodeAttribute(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, reference: string) => {
    if (reference.startsWith('#')) {
      const code = /^#x/i.test(reference)
        ? Number.parseInt(reference.slice(2), 16)
        : Number.parseInt(reference.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[reference.toLowerCase()] ?? match;
  });
}

function attributesOf(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const body = tag.replace(/^<\s*[a-z]+/i, '').replace(/\/?>$/, '');
  for (const match of body.matchAll(
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  )) {
    const name = match[1];
    if (name === undefined) continue;
    attributes.set(name.toLowerCase(), decodeAttribute(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return attributes;
}

/** The URL of the first `<a>` with the given class. */
export function linkWithClass(html: string, className: string): string | undefined {
  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const attributes = attributesOf(match[0]);
    const classes = (attributes.get('class') ?? '').split(/\s+/);
    if (classes.includes(className)) return attributes.get('href');
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The Interaction API, as the ceremony app's page calls it. The deployment runs
// no ceremony app: a redirect to `/ui/interaction/<id>` names the interaction,
// and the suite reads its step and answers it, with no page in between.

const INTERACTION_PREFIX = '/interaction/v1-rc.0';

/** The steps the suite meets, by their URNs. */
export const STEPS = {
  /** The page a provider was picked at; it shows why a provider's sign-in failed. */
  upstream: 'urn:qauth:ia:upstream:v1-rc.0',
  /** Asks whether an identity no account holds starts a new account. */
  upstreamLink: 'urn:qauth:ia:upstream_link:v1-rc.0',
  /** The profile details a realm asks a new account for. */
  profile: 'urn:qauth:ia:profile:v1-rc.0',
  consent: 'urn:qauth:ia:consent:v1-rc.0',
} as const;

/** The current step of an interaction, with what a page needs to draw it. */
export interface StepView {
  readonly step: string;
  /** The value the next answer must carry. */
  readonly csrf: string;
  /** Each step's parameters, by its URN. */
  readonly params: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Why the last try was refused. */
  readonly error?: unknown;
}

/** What an answer led to: the interaction's next step, or a URL to go to. */
export type AnswerResult =
  | { readonly result: 'step'; readonly interaction: StepView }
  | { readonly result: 'redirect'; readonly location: string };

/** The interaction the ceremony page at `url` is for; undefined for any other URL. */
export function interactionIdOf(url: URL): string | undefined {
  if (url.origin !== SERVER) return undefined;
  return /^\/ui\/interaction\/([A-Za-z0-9_-]{43})$/.exec(url.pathname)?.[1];
}

async function interactionJson(request: string, response: Response): Promise<unknown> {
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(`${request} answered ${String(response.status)}: ${text.slice(0, 500)}`);
  }
  return JSON.parse(text);
}

/** Read the current step of an interaction. */
export async function readStep(id: string): Promise<StepView> {
  const path = `${INTERACTION_PREFIX}/${id}`;
  return (await interactionJson(`GET ${path}`, await fetch(new URL(path, SERVER)))) as StepView;
}

/** Answer the step `view` as the realm's own page does: same origin, with the browser's cookies. */
export async function answerStep(
  jar: CookieJar,
  id: string,
  view: StepView,
  fields: Readonly<Record<string, unknown>>
): Promise<AnswerResult> {
  const path = `${INTERACTION_PREFIX}/${id}/answer`;
  const cookie = jar.header();
  const response = await fetch(new URL(path, SERVER), {
    method: 'POST',
    headers: {
      origin: SERVER,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      ...(cookie === undefined ? {} : { cookie }),
    },
    body: JSON.stringify({ type: view.step, csrf: view.csrf, ...fields }),
    redirect: 'manual',
  });
  jar.storeFrom(response);
  return (await interactionJson(`POST ${path} (${view.step})`, response)) as AnswerResult;
}

// ---------------------------------------------------------------------------
// JOSE, with node:crypto alone.

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function jws(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  signWith: (input: Buffer) => Buffer
): string {
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  return `${input}.${base64url(signWith(Buffer.from(input, 'ascii')))}`;
}

/** An RFC 7638 thumbprint of a P-256 public key. */
function thumbprint(jwk: JsonWebKey): string {
  const members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
  return base64url(createHash('sha256').update(JSON.stringify(members)).digest());
}

/** What an admin API call answered. */
export interface AdminAnswer {
  readonly status: number;
  /** The version of the resource, which a change of it names in `If-Match`. */
  readonly etag: string;
  readonly body: Record<string, unknown>;
}

/** The admin API, as one security admin of the master realm. */
export class Admin {
  private constructor(
    readonly realmId: string,
    readonly accountId: string,
    private readonly passkeyId: string,
    private readonly token: string,
    private readonly proofKey: KeyObject,
    private readonly proofJwk: JsonWebKey
  ) {}

  /**
   * Make a security admin for the realm (an account, a grant and a
   * passkey's id, written straight into the database, as the operator's
   * bootstrap does), and an access token for it, bound to a fresh
   * DPoP key and signed with the server's key, as the server issues one to `clientId`, a client of the
   * realm, after a sign-in just made: a security operation takes a sign-in
   * at most five minutes old.
   */
  static async create(realmId: string, clientId: string): Promise<Admin> {
    const passkeyId = randomBytes(16).toString('base64url');
    const [accountId] = sql(
      `WITH account AS (INSERT INTO users (realm_id) VALUES (${literal(realmId)}) RETURNING id),
       passkey AS (INSERT INTO user_credentials (user_id, realm_id, provider_type, external_sub)
         SELECT id, ${literal(realmId)}, 'webauthn', ${literal(passkeyId)} FROM account)
       INSERT INTO admin_grants (user_id, built_in_role, target_realm_id)
       SELECT id, 'security-admin', ${literal(realmId)} FROM account RETURNING user_id`
    );
    if (accountId === undefined) throw new Error('no admin account');

    const discovery = (await (
      await fetch(`${SERVER}/.well-known/openid-configuration`)
    ).json()) as { issuer: string; jwks_uri: string };
    const signingKey = createPrivateKey(
      readFileSync(join(required('E2E_WORK'), 'keys', 'jwt-private.pem'))
    );
    const signingJwk = signingKey.export({ format: 'jwk' });
    const jwks = (await (
      await fetch(discovery.jwks_uri.replace(/^https?:\/\/[^/]+/, SERVER))
    ).json()) as {
      keys: (JsonWebKey & { kid?: string })[];
    };
    const kid = jwks.keys.find((key) => key.x === signingJwk.x)?.kid;
    if (kid === undefined) throw new Error('the server does not publish its signing key');

    const { privateKey: proofKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const proofJwk = publicKey.export({ format: 'jwk' });
    const now = Math.floor(Date.now() / 1000);
    const token = jws(
      { alg: 'EdDSA', typ: 'at+jwt', kid },
      {
        iss: discovery.issuer,
        sub: accountId,
        aud: 'urn:qauth:aud:admin:v1-rc.0',
        client_id: clientId,
        auth_time: now,
        token_use: 'access',
        scope: 'qauth:admin:read qauth:admin:write qauth:admin:security',
        jti: randomUUID(),
        iat: now,
        exp: now + 1800,
        cnf: { jkt: thumbprint(proofJwk) },
      },
      (input) => sign(null, input, signingKey)
    );
    return new Admin(realmId, accountId, passkeyId, token, proofKey, proofJwk);
  }

  /** A DPoP proof for one call (RFC 9449 §4.2). */
  private proof(method: string, path: string): string {
    return jws(
      { typ: 'dpop+jwt', alg: 'ES256', jwk: this.proofJwk },
      {
        jti: randomBytes(16).toString('base64url'),
        htm: method,
        htu: `${ADMIN_BASE_URL}${path}`,
        iat: Math.floor(Date.now() / 1000),
        ath: base64url(createHash('sha256').update(this.token, 'ascii').digest()),
      },
      (input) => sign('sha256', input, { key: this.proofKey, dsaEncoding: 'ieee-p1363' })
    );
  }

  /** One admin API call, below the realm. */
  async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<AdminAnswer> {
    const fullPath = `${ADMIN_PREFIX}/realms/${this.realmId}${path}`;
    const response = await fetch(`${ADMIN}${fullPath}`, {
      method,
      headers: {
        authorization: `DPoP ${this.token}`,
        dpop: this.proof(method, fullPath),
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get('etag') ?? '',
      body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
    };
  }

  /**
   * File an approval for a security operation and approve it. The approval
   * is written as approved straight into the database: the suite has no
   * authenticator to approve it with, only the id of a passkey the account
   * holds, without which the approval would not count. The server's gate checks it as it checks
   * any other.
   */
  async approved(operation: string, body: unknown): Promise<string> {
    const filed = await this.call('POST', '/approvals', {
      operation,
      params: { plugin: 'github' },
      body,
    });
    if (filed.status !== 201 || typeof filed.body['id'] !== 'string') {
      throw new Error(
        `approval for ${operation}: ${String(filed.status)} ${JSON.stringify(filed.body)}`
      );
    }
    const id = filed.body['id'];
    sql(
      `UPDATE admin_approvals SET status = 'approved', approvals = jsonb_build_array(jsonb_build_object(
         'approverRealmId', requester_realm_id::text, 'approverId', requester_id::text,
         'credentialId', ${literal(this.passkeyId)}, 'factor', 'webauthn',
         'approvedAt', (extract(epoch FROM clock_timestamp()) * 1000)::bigint))
       WHERE id = ${literal(id)}`
    );
    return id;
  }
}
