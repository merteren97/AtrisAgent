import assert from 'node:assert/strict';
import test from 'node:test';
import {commandsFor, cliNames, nativeInput, matchCommands, parseSlash} from './slash-commands';

for (const cli of Object.keys(cliNames)) {
  test(cli+' keeps native commands isolated from headless senders',()=>{
    for (const surface of ['manual','planning','orchestrator'] as const) {
      const catalog=commandsFor(surface,cli);
      assert.equal(new Set(catalog.map(c=>c.id)).size,catalog.length);
      assert.ok(catalog.every(c=>c.tr && c.en));
      assert.equal(catalog.find(c=>c.id==='compact')?.action,surface==='manual'?'native':'terminal');
      assert.equal(catalog.some(c=>c.action==='native'),surface==='manual');
      assert.equal(catalog.some(c=>c.action==='changes'),surface!=='planning');
      assert.equal(matchCommands(catalog,'model')[0].id,'model');
      if (surface==='orchestrator') for (const name of ['plan','agent','delegate','review','summarize'])
        assert.equal(catalog.find(c=>c.id===name)?.action,'directive');
      if (surface==='planning') assert.equal(catalog.find(c=>c.id==='review')?.action,'template');
    }
    assert.deepEqual(nativeInput(cli,'/cli '),{data:'/',paste:false});
    assert.deepEqual(nativeInput(cli,'/MCP'),{data:'/mcp',paste:true});
    for (const invalid of ['/exit','/model','/cli extra','/mcp invalid','/compact\r','/compact \x1b[A','/compact \n/exit','/compact '+'x'.repeat(1000)])
      assert.equal(nativeInput(cli,invalid),undefined);
  });
}
test('provider-specific commands, paths and prefixes',()=>{
  assert.equal(nativeInput('codex','/theme'),undefined);
  assert.equal(nativeInput('opencode','/theme')?.data,'/theme');
  assert.equal(nativeInput('antigravity','/skills')?.data,'/skills');
  assert.equal(nativeInput('claude_code','/doctor')?.data,'/doctor');
  assert.equal(nativeInput('constructor','/cli'),undefined);
  for (const text of ['/tmp/file','//host','C:/path','ask /model','https://example.org','/file.md']) assert.equal(parseSlash(text),undefined);
  assert.equal(parseSlash(' /review  one two')?.args,'one two');
  assert.equal(parseSlash('/')?.editing,true);
  assert.equal(parseSlash('/plan ')?.editing,false);
});
