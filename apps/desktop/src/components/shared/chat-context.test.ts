import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chatCheckpoint,recoveryDraft} from './chat-context';

test('a prompt resets recovery state, completed steps supersede running steps',()=>{
  const next=chatCheckpoint([
    {role:'user',text:'old prompt'},
    {role:'assistant',failed:true,text:'INVALID_ARGUMENT',tools:[{id:'old',name:'old',status:'completed'}]},
    {role:'user_message',content:'new prompt'},
    {role:'activity',tools:[{id:'1',name:'write_file',status:'running'}]},
    {role:'activity',tools:[{id:'1',name:'write_file',status:'completed',output:'raw output'},
      {id:'2',name:'agent_spawn',status:'failed'},{id:'3',name:'run',state:'denied'}]},
  ]);
  assert.equal(next.invalidArgument,false);
  assert.deepEqual(next.completed,['write_file']);
  assert.deepEqual(next.uncertain,['agent_spawn']);
  assert.doesNotMatch(recoveryDraft(next,false),/old|raw output/);
  assert.match(recoveryDraft(next,false),/Do not replay/);
  assert.equal(chatCheckpoint([]).calls,0);
});

test('provider failure is distinct from ordinary conversation and pipeline errors',()=>{
  assert.equal(chatCheckpoint([{role:'assistant',text:'What is INVALID_ARGUMENT?'}]).invalidArgument,false);
  assert.equal(chatCheckpoint([{role:'assistant',failed:true,text:'INVALID_ARGUMENT'}]).invalidArgument,true);
  assert.equal(chatCheckpoint([], 'Pipeline server returned 400 Bad Request: Command Not Found').invalidArgument,false);
  assert.equal(chatCheckpoint([{role:'event',content:'HTTP 400'}]).invalidArgument,true);
});

test('large duplicate reads, compact draft, no tool content',()=>{
  const snapshot=chatCheckpoint([{role:'user',text:'x'.repeat(50000)},
    {role:'assistant',text:'y'.repeat(6000),tools:['1','2'].map(id=>({
      id,name:'workspace_read_file',state:'completed',path:'example.md',output:'70000 bytes secret',
    }))}]);
  assert.equal(snapshot.duplicates,1);
  assert.equal(snapshot.readBytes,140000);
  assert.equal(snapshot.large,true);
  const draft=recoveryDraft(snapshot,true);
  assert.ok(draft.length < 2000);
  assert.doesNotMatch(draft,/secret/);
});

test('hidden thinking chars do not trigger large warning while visible text still does',()=>{
  const heavyThinking=chatCheckpoint([
    {role:'user',text:'Short prompt'},
    {role:'assistant',thinking:'t'.repeat(80000),text:'Short reply'},
  ]);
  assert.equal(heavyThinking.thinkingChars,80000);
  assert.equal(heavyThinking.chars,'Short prompt'.length + 'Short reply'.length);
  assert.equal(heavyThinking.large,false);

  const heavyVisible=chatCheckpoint([
    {role:'user',text:'a'.repeat(56000)},
  ]);
  assert.equal(heavyVisible.thinkingChars,0);
  assert.equal(heavyVisible.chars,56000);
  assert.equal(heavyVisible.large,true);
});
