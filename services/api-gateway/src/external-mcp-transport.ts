import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import rateLimit from 'express-rate-limit';
import express, { type ErrorRequestHandler } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

type TransportArgs = Parameters<StreamableHTTPServerTransport['handleRequest']>;

// Express and the SDK can resolve different Node declarations for the same HTTP objects.
function isNodeExchange(pair: [unknown, unknown]): pair is [TransportArgs[0], TransportArgs[1]] {
  return pair[0] instanceof IncomingMessage && pair[1] instanceof ServerResponse;
}

export interface GrantStore {
  load(): SavedGrant | undefined;
  save(value: SavedGrant): void;
}

interface SavedGrant {
  id:string; client:string; clientId:string; access:string; refresh:string;
  expires:number; renewUntil:number; redirect:string;
}

interface ExternalOptions {
  stable?: { origin:string; port:number; grants?:GrantStore };
  remote: boolean;
  advertise?: (name:string) => boolean;
  tools: () => ReadonlyArray<{ name: string; inputSchema: object }>;
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

const secret = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest();
const valid = (value: string, hash: Buffer) => timingSafeEqual(digest(value), hash);
const scope = 'session';

interface Pairing {
  id: string;
  client: string;
  code: string;
  clientId: string;
  params: AuthorizationParams;
  expires: number;
  allowed?: boolean;
}

// A replacement hostname gets a new issuer, consent and tokens.
function createIssuer(origin: string, store?: GrantStore) {
  const resource = origin + '/mcp';
  const clients = new Map<string, OAuthClientInformationFull>();
  let pending: Pairing | undefined;
  let exchange: {request: Pairing; hash: Buffer; expires: number} | undefined;
  let grant: {id:string; client: string; clientId: string; access: Buffer; refresh: Buffer; expires: number; renewUntil:number} | undefined;
  const saved = store?.load();
  if (saved && saved.renewUntil > Date.now() && /^[0-9a-f]{64}$/.test(saved.access)
      && /^[0-9a-f]{64}$/.test(saved.refresh) && saved.redirect.startsWith('https://')) {
    const {access,refresh,...rest} = saved;
    grant = {...rest,access:Buffer.from(access,'hex'),refresh:Buffer.from(refresh,'hex')};
    clients.set(saved.clientId,{client_id:saved.clientId,redirect_uris:[saved.redirect],token_endpoint_auth_method:'none'});
  }
  const current = () => pending && pending.expires > Date.now() ? pending : undefined;
  const issue = (request: {id:string; client: string; clientId: string}) => {
    const access = secret();
    const refresh = secret();
    const nextGrant = { id:request.id, client: request.client, clientId: request.clientId, access: digest(access), refresh: digest(refresh),
      expires: Date.now() + 3600000, renewUntil: Date.now() + 30 * 86400000 };
    const client = clients.get(request.clientId);
    if (store && client) {
      // Persist only public client metadata and token digests. Never write a client secret.
      store.save({...nextGrant,redirect:client.redirect_uris[0],
        access:nextGrant.access.toString('hex'),refresh:nextGrant.refresh.toString('hex')});
    }
    grant = nextGrant;
    return {access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope};
  };
  const authorization = (clientId: string, code: string) => {
    if (!exchange || exchange.request.clientId !== clientId || exchange.expires <= Date.now() || !valid(code, exchange.hash)) {
      throw new InvalidGrantError('Expired or invalid code');
    }
    return exchange.request;
  };
  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient: id => clients.get(id),
      registerClient(info) {
        if ((store && info.token_endpoint_auth_method !== 'none') || !info.redirect_uris.length || info.redirect_uris.length > 8 || clients.size >= 64 ||
          !info.redirect_uris.every(value => {
            if (!URL.canParse(value) || value.length > 2048) return false;
            const target = new URL(value);
            return !target.username && !target.password && !target.hash && target.protocol === 'https:';
          })) throw new InvalidClientMetadataError('Register a secure callback URL');
        const client = {...info, client_id: secret(), client_id_issued_at: Math.floor(Date.now() / 1000)};
        clients.set(client.client_id, client);
        return client;
      },
    },
    async authorize(client, params, res) {
      if ((params.resource && params.resource.href !== resource) || !/^[a-zA-Z0-9_-]{43}$/.test(params.codeChallenge) ||
        params.scopes?.some(s => s !== scope)) throw new InvalidRequestError('Invalid authorization parameters');
      if (current() || (exchange && exchange.expires > Date.now())) return void res.status(409).send('Another connection is awaiting approval.');
      const id = secret();
      // Retain only ASCII DNS names in the consent dialog.
      if (!/^[a-z0-9.-]+(:[0-9]+)?$/i.test(new URL(params.redirectUri).host)) throw new InvalidRequestError('Invalid callback');
      // Show the actual callback host, never a self-asserted application name.
      pending = {id, client: new URL(params.redirectUri).host, clientId: client.client_id, params,
        code: String(randomInt(100000, 1000000)), expires: Date.now() + 120000};
      res.cookie('__Host-atris-pair', id, {httpOnly:true, secure:true, path:'/', sameSite:'lax', maxAge:120000});
      res.redirect(303, '/pair');
    },
    async challengeForAuthorizationCode(client, code) {
      return authorization(client.client_id, code).params.codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, target) {
      const request = authorization(client.client_id, code);
      if (request.params.redirectUri !== redirect || (target && target.href !== resource)) throw new InvalidGrantError('Invalid target');
      exchange = undefined;
      return issue(request);
    },
    async exchangeRefreshToken(client, token, scopes, target) {
      if (!grant || grant.renewUntil <= Date.now() || grant.clientId !== client.client_id || !valid(token, grant.refresh) ||
        scopes?.some(s => s !== scope) || (target && target.href !== resource)) throw new InvalidGrantError('Invalid refresh grant');
      return issue(grant);
    },
    async verifyAccessToken(token) {
      if (!grant || grant.expires <= Date.now() || !valid(token, grant.access)) throw new InvalidTokenError('Access denied');
      return {token, clientId: grant.clientId, scopes: [scope], expiresAt: Math.floor(grant.expires / 1000)};
    },
    async revokeToken(client, request) {
      if (grant?.clientId === client.client_id && (valid(request.token, grant.access) || valid(request.token, grant.refresh))) grant = undefined;
    },
  };
  const router = express.Router();
  router.get('/pair', (req, res) => {
    const request = current();
    if (!request || !req.headers.cookie?.split(/;\s*/).includes('__Host-atris-pair=' + request.id)) {
      return void res.status(403).send('Connection expired. Start again from your MCP client.');
    }
    if (request.allowed === undefined) {
      return void res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="2">
        <title>AtrisAgent connection</title><style>
        :root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}body{margin:0;padding:24px;display:grid;min-height:85vh;place-items:center}
        main{max-width:25rem}h1{font-size:1.6rem;letter-spacing:-.035em}h2{font:600 2.5rem monospace;letter-spacing:.14em;margin:.5em 0}
        small{display:block;font-size:.9rem;opacity:.8}strong{overflow-wrap:anywhere}</style>
        <main><h1>Connect to AtrisAgent</h1><p>Return to the desktop app. Approve only if you started this connection for
        <strong>${request.client}</strong> and both codes match.</p>
        <h2>${request.code}</h2><small>Waiting for desktop approval…</small></main></html>`);
    }
    pending = undefined;
    const redirect = new URL(request.params.redirectUri);
    if (request.params.state) redirect.searchParams.set('state', request.params.state);
    if (request.allowed) {
      const code = secret();
      exchange = {request, hash:digest(code), expires: Date.now() + 60000};
      redirect.searchParams.set('code', code);
    } else redirect.searchParams.set('error','access_denied');
    res.redirect(303, redirect.href);
  });
  router.use(mcpAuthRouter({
    provider, issuerUrl:new URL(origin), resourceServerUrl:new URL(resource), scopesSupported:[scope],
    // A fixed request budget below also covers discovery, pairing and OAuth endpoints.
    authorizationOptions:{rateLimit:false}, tokenOptions:{rateLimit:false},
    clientRegistrationOptions:{rateLimit:false}, revocationOptions:{rateLimit:false},
  }));
  return {
    router,
    authorizationId: () => grant && grant.expires > Date.now() ? grant.id : undefined,
    verify: (token:string) => !!grant && grant.expires > Date.now() && valid(token, grant.access),
    snapshot() {
      const request = current();
      const pairing = request && request.allowed === undefined ? {id:request.id, client:request.client, code:request.code} : undefined;
      return {pending:pairing, client:grant && grant.expires > Date.now() ? grant.client : undefined};
    },
    decide(id:string, allow:boolean) {
      const request = current();
      if (!request || request.id !== id || request.allowed !== undefined) return false;
      request.allowed = allow === true;
      return true;
    },
  };
}

export async function openExternalMcp(options: ExternalOptions) {
  const tools = options.tools().map(value => ToolSchema.parse(value));
  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');
  const health = secret();
  const localSession = secret();
  const bearer = options.remote ? undefined : secret();
  const hash = bearer && digest(bearer);
  let origin = '';
  let publicOrigin = '';
  let issuer: ReturnType<typeof createIssuer> | undefined;
  let lastSeen: number | undefined;
  const limitRequests = rateLimit({
    // Each invocation creates an independent HTTP server with its own limiter.
    validate: { creationStack: false },
    windowMs: 60_000, limit: 300, keyGenerator: () => 'session',
    standardHeaders: 'draft-7', legacyHeaders: false,
  });
  let closed = false;
  app.use((req, res, next) => {
    res.set({'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer',
      'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'", 'X-Content-Type-Options':'nosniff'});
    if (closed) return void res.sendStatus(503);
    if (req.path === '/health' && req.method === 'GET') return void res.type('text/plain').send(health);
    const expected = options.remote ? publicOrigin : origin;
    if (!expected || req.headers.host !== new URL(expected).host || (req.headers.origin && req.headers.origin !== expected) ||
      (options.remote && req.headers['x-forwarded-proto'] !== 'https')) return void res.sendStatus(403);
    next();
  });
  app.use(limitRequests);
  app.use((req, res, next) => {
    if (issuer) return issuer.router(req,res,next);
    next();
  });
  app.all('/mcp', (req,res,next) => {
    const auth = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1] ?? '';
    const active = issuer;
    const authenticated = () => !closed && active === issuer &&
      (active ? active.verify(auth) : hash && valid(auth,hash));
    if (!authenticated()) {
      const discovery = issuer ? ` resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/mcp"` : '';
      return void res.set('WWW-Authenticate', 'Bearer' + discovery).sendStatus(401);
    }
    if (req.method !== 'POST') return void res.set('Allow','POST').sendStatus(405);
    express.json({limit:'256kb', inflate:false})(req,res,err => {
      if (err) return next(err);
      if (!authenticated()) return void res.sendStatus(403);
      if (!req.is('application/json') || Array.isArray(req.body)) return void res.sendStatus(400);
      const exchange: [unknown, unknown] = [req, res];
      if (!isNodeExchange(exchange)) {
        return next(new TypeError('Expected a native Node HTTP request and response'));
      }
      lastSeen = Date.now();
      const server = new Server({name:'atrisagent',version:'1.0.0'}, {capabilities:{tools:{}}});
      const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined, enableJsonResponse:true});
      server.setRequestHandler(ListToolsRequestSchema, async () => ({tools:options.advertise ? tools.filter(t=>options.advertise!(t.name)) : tools}));
      server.setRequestHandler(CallToolRequestSchema, async ({params}) => {
        try {
          if (!authenticated() || !tools.some(tool => tool.name === params.name)) throw new Error();
          const result = await options.call(params.name, params.arguments ?? {});
          return {content:[{type:'text', text:JSON.stringify(result ?? null)}]};
        } catch {
          return {isError:true,content:[{type:'text',text:'Tool unavailable or request denied.'}]};
        }
      });
      res.once('close', () => {void server.close().catch(() => {});});
      void server.connect(transport).then(() => transport.handleRequest(...exchange, req.body)).catch(next);
    });
  });
  app.use((_req,res) => res.sendStatus(404));
  const handleError: ErrorRequestHandler = (err,_req,res,_next) => {
    if (!res.headersSent) res.sendStatus(err?.status === 413 ? 413 : 400);
    else res.end();
  };
  app.use(handleError);
  const listener = createServer({requestTimeout:15000, headersTimeout:10000},app);
  listener.maxConnections = 48;
  await new Promise<void>((resolve,reject) => {
    listener.once('error', reject);
    listener.listen(options.stable?.port ?? 0,'127.0.0.1',resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('MCP listener unavailable');
  origin = 'http://127.0.0.1:' + address.port;
  return {
    origin,
    authorizationId: () => options.remote ? issuer?.authorizationId() : localSession,
    setPublicOrigin(url:string) {
      if (!options.remote || closed || url === publicOrigin) return;
      if (url && (options.stable ? url !== options.stable.origin : !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url))) throw new Error('Unexpected tunnel URL');
      issuer = url ? createIssuer(url,options.stable?.grants) : undefined;
      publicOrigin = url;
      lastSeen = undefined;
    },
    snapshot() {
      const {client,pending} = issuer?.snapshot() ?? {};
      return {bearer:closed ? undefined : bearer, pending, client, lastSeen,
        connected: !closed && !!lastSeen && Date.now() - lastSeen < 300000 && (!options.remote || !!client)};
    },
    decide(id:string,allow:boolean) {return issuer?.decide(id,allow) ?? false;},
    close() {
      closed = true;
      issuer = undefined;
      listener.close();
      listener.closeAllConnections();
    },
  };
}