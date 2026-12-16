import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableRoots, geminiRequest, geminiRoots, webRequest } from './web-agent';
import type { McpLink } from './mcp-connections';

const root: McpLink = {id:'mcp',rootId:'mcp',workspaceId:'one',kind:'manual',title:'test',connected:true,status:'ready',mode:'remote'};

test('web sessions never share temporary or unavailable connections', () => {
  const invalid: McpLink[] = [
    {...root, temporary:true}, {...root, workspaceId:'two'}, {...root, connected:false},
    {...root, status:'reconnecting'}, {...root, mode:'local'}, {...root, id:'child'},
  ];
  assert.deepEqual(availableRoots([root, ...invalid], 'one'), [root]);
  for (const item of [...invalid, undefined]) {
    assert.equal(webRequest('one','manual','read','reuse',item), undefined);
  }
  assert.equal(webRequest('one','orchestrator','delegate','reuse',root)?.rootId,root.id);
});

test('Gemini uses regular chats and only a marked workspace root with a current pairing', () => {
  const gemini: McpLink = {...root,webProvider:'gemini',pairingKey:'active',connected:false};
  const spoof = {...root,title:'Gemini Web',client:'gemini.google.com'};
  const invalid: McpLink[] = [spoof, {...gemini,temporary:true}, {...gemini,rootId:'other'},
    {...gemini,workspaceId:'other'}, {...gemini,mode:'local'}, {...gemini,pairingKey:undefined},
    {...gemini,status:'stopped'}];
  assert.deepEqual(geminiRoots([gemini,...invalid],'one'),[gemini]);
  for(const item of invalid) assert.equal(geminiRequest('one','worker','read',item),undefined);
  for(const kind of ['manual','worker','orchestrator'] as const) {
    const body=geminiRequest('one',kind,'read',gemini);
    assert.equal(body?.pairingKey,'active');
    assert.equal(body?.rootId,root.id);
    assert.equal(body?.temporary,false);
    assert.equal(geminiRequest('one',kind,'read')?.temporary,false);
  }
});

test('fresh web requests ignore any previously selected connection', () => {
  for (const mode of ['temporary','persistent'] as const) {
    const body=webRequest('one','worker','read',mode,root);
    assert.equal(body?.mode,'remote');
    assert.equal(body?.temporary,mode==='temporary');
    assert.equal(body?.rootId,undefined);
    assert.equal(body?.access,'read');
  }
});
