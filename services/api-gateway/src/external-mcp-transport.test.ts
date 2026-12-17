import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { stableEndpoint } from './stable-mcp';
import { openExternalMcp, type GrantStore } from './external-mcp-transport';

const tools = () => [{name:'echo', inputSchema:{type:'object' as const}}];
const call = async (_name:string, args:Record<string,unknown>) => args;

test('local SDK tools require a bearer scoped to one listener', async t => {
  const a = await openExternalMcp({remote:false,tools,call});
  const b = await openExternalMcp({remote:false,tools,call});
  t.after(() => {a.close(); b.close();});
  const headers = {authorization:'Bearer ' + a.snapshot().bearer};
  assert.equal((await fetch(b.origin+'/mcp', {headers})).status,401);
  assert.equal((await fetch(a.origin+'/mcp', {headers})).status,405);
  assert.equal((await fetch(a.origin+'/mcp', {headers:{...headers, origin:'https://evil.example'}})).status,403);
  const client = new Client({name:'local-test',version:'1.0'});
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(a.origin+'/mcp'),{requestInit:{headers}}));
  assert.deepEqual((await client.listTools()).tools,tools());
  assert.deepEqual((await client.callTool({name:'echo',arguments:{message:'ok'}})).content,[{type:'text',text:'{"message":"ok"}'}]);
  assert.equal((await client.callTool({name:'missing'})).isError,true);
  assert.equal(a.snapshot().connected,true);
  assert.equal(b.snapshot().connected,false);
});

test('remote issuer checks desktop pairing, PKCE, rotation and hostname changes', async t => {
  const mcp = await openExternalMcp({remote:true,tools,call});
  t.after(() => mcp.close());
  let host = 'session-test.trycloudflare.com';
  const http = (path:string, body?:string, headers:Record<string,string>={}) => new Promise<{
    status?:number; text:string; cookie?:string; location?:string;
  }>((resolve,reject) => {
    const req = request(mcp.origin+path, {method:body ? 'POST' : 'GET',headers:{
      host, 'x-forwarded-proto':'https', 'content-type':'application/x-www-form-urlencoded', ...headers,
    }},res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data',chunk => text += chunk);
      res.on('end',() => resolve({status:res.statusCode,text,location:res.headers.location,cookie:res.headers['set-cookie']?.[0].split(';')[0]}));
    });
    req.on('error',reject);
    req.end(body);
  });
  assert.equal((await http('/mcp')).status,403);
  assert.equal((await http('/health')).status,200);
  assert.equal(mcp.snapshot().bearer,undefined);
  assert.throws(() => mcp.setPublicOrigin('https://test.invalid'));
  const base = 'https://'+host;
  mcp.setPublicOrigin(base);
  assert.equal((await http('/mcp')).status,401);
  assert.equal((await http('/mcp',undefined,{'x-forwarded-proto':'http'})).status,403);
  assert.equal(JSON.parse((await http('/.well-known/oauth-protected-resource/mcp')).text).resource,base+'/mcp');
  const json = {'content-type':'application/json'};
  const redirect_uri = 'https://agent.example/callback';
  const reg = await http('/register',JSON.stringify({redirect_uris:[redirect_uri],token_endpoint_auth_method:'none'}),json);
  assert.equal(reg.status,201,reg.text);
  const {client_id} = JSON.parse(reg.text);
  const verifier = randomBytes(32).toString('base64url');
  const args = new URLSearchParams({response_type:'code',client_id, redirect_uri,state:'ok',
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',resource:base+'/mcp'});
  const auth = await http('/authorize?'+args);
  assert.equal(auth.status,303,auth.text);
  const pending = mcp.snapshot().pending!;
  assert.equal(pending.client,'agent.example');
  assert.equal(mcp.decide('wrong',true),false);
  assert.equal((await http('/pair')).status,403);
  const cookie = {cookie:auth.cookie!};
  assert.ok((await http('/pair',undefined,cookie)).text.includes(pending.code));
  assert.ok(mcp.decide(pending.id,true));
  assert.equal(mcp.decide(pending.id,true),false);
  const redirect = new URL((await http('/pair',undefined,cookie)).location!);
  assert.equal(redirect.searchParams.get('state'),'ok');
  const token = (code_verifier:string) => http('/token',new URLSearchParams({grant_type:'authorization_code',client_id,
    redirect_uri,code_verifier,code:redirect.searchParams.get('code')!}).toString());
  assert.equal((await token('x'.repeat(43))).status,400);
  const issued = await token(verifier);
  assert.equal(issued.status,200,issued.text);
  assert.equal((await token(verifier)).status,400);
  const {access_token,refresh_token} = JSON.parse(issued.text);
  const get = (value:string) => http('/mcp',undefined,{authorization:'Bearer '+value});
  assert.equal((await get(access_token)).status,405);
  const listed = await http('/mcp', JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'}), {
    ...json, accept:'application/json, text/event-stream', authorization:'Bearer '+access_token,
  });
  assert.equal(listed.status,200);
  assert.deepEqual(JSON.parse(listed.text).result.tools,tools());
  assert.ok(mcp.snapshot().connected);
  const refresh = () => http('/token',new URLSearchParams({client_id,grant_type:'refresh_token',refresh_token}).toString());
  const renewed = JSON.parse((await refresh()).text).access_token;
  assert.equal((await refresh()).status,400);
  assert.equal((await get(access_token)).status,401);
  assert.equal((await get(renewed)).status,405);
  mcp.setPublicOrigin('https://other.trycloudflare.com');
  assert.equal((await get(renewed)).status,403);
  assert.equal(mcp.snapshot().connected,false);
  host = 'other.trycloudflare.com';
  assert.equal((await get(renewed)).status,401);
});

test('stable root requires a dedicated HTTPS hostname and loopback port', () => {
  const env={ATRIS_MCP_ROOT:'one',ATRIS_MCP_ORIGIN:'https://mcp.example.org',ATRIS_MCP_PORT:'18001'};
  assert.equal(stableEndpoint('two',env),undefined);
  assert.deepEqual(stableEndpoint('one',env),{origin:env.ATRIS_MCP_ORIGIN,port:18001});
  for(const origin of ['http://mcp.example.org','https://x.trycloudflare.com','https://localhost','https://user@example.org','https://example.org/path']) {
    assert.throws(()=>stableEndpoint('one',{...env,ATRIS_MCP_ORIGIN:origin}));
  }
  assert.throws(()=>stableEndpoint('one',{...env,ATRIS_MCP_PORT:'0'}));
});

test('stable origin restores only its public client and hashed grant',async t=>{
  const origin='https://mcp.example.org';
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  let saved={id:'pair',client:'agent.example',clientId:'registered',redirect:'https://agent.example/callback',
    access:hash('access'),refresh:hash('refresh'),expires:Date.now()+60000,renewUntil:Date.now()+120000};
  const grants:GrantStore={load:()=>saved,save:value=>{saved=value;}};
  const open=()=>openExternalMcp({remote:true,tools,call,stable:{origin,port:0,grants}});
  const first=await open();
  t.after(()=>first.close());
  assert.throws(()=>first.setPublicOrigin('https://other.trycloudflare.com'));
  first.setPublicOrigin(origin);
  assert.equal(first.authorizationId(),'pair');
  const response=await new Promise<string>((resolve,reject)=>{
    const req=request(first.origin+'/token',{method:'POST',headers:{
      host:'mcp.example.org','x-forwarded-proto':'https','content-type':'application/x-www-form-urlencoded',
    }},res=>{let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve(body));});
    req.on('error',reject);
    req.end('grant_type=refresh_token&client_id=registered&refresh_token=refresh');
  });
  const result=JSON.parse(response);
  assert.equal(saved.refresh,hash(result.refresh_token));
  assert.equal(saved.access,hash(result.access_token));
  assert.ok(!JSON.stringify(saved).includes(result.access_token));
  const second=await open();
  t.after(()=>second.close());
  second.setPublicOrigin(origin);
  assert.equal(second.authorizationId(),'pair');
});
