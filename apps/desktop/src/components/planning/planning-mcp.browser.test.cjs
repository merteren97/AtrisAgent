// Run with Node from the checkout. Both the conversation and MCP APIs are fixtures.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../../..');
const output = path.resolve(__dirname, '../../../../../../artifacts/mcp-shared-check');

async function run() {
  fs.mkdirSync(output, { recursive: true });
  const { createServer } = await import('vite');
  const vite = await createServer({ root, server: { host: '127.0.0.1', port: 15272, strictPort: false, hmr: false, watch: null } });
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  const browser = await chromium.launch().catch(async error => { await vite.close(); throw error; });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 760 }, permissions: ['local-network-access'] });
    page.setDefaultTimeout(25000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); });
    const link = (id, title, planId, workspaceId = 'fixture') => ({
      id, title, rootId: 'root', kind: 'planning', workspaceId, planId,
      mode: 'remote', client: 'Gemini Web', status: 'ready', connected: true, access: 'edit',
    });
    const links = [
      { ...link('root', 'Mobile redesign'), kind: 'manual' },
      link('research', 'Research', 'alpha'),
      link('review', 'Review', 'alpha'),
      link('next', 'Next plan', 'beta'),
      link('wrong', 'Other project', 'alpha', 'another-project'),
    ];
    let createInput;
    const data = {
      status: 'ready', connected: true, client: 'Gemini Web', access: 'edit',
      url: 'https://example.trycloudflare.com/mcp', jobs: [],
      messages: [
        { seq: 1, author: 'user', body: 'Check the release plan for missing milestones.', sent: Date.now() - 60000, delivered: 1 },
        { seq: 2, author: 'agent', body: 'The rollout still needs a rollback checkpoint. Shall I add it to the board?', sent: Date.now(), delivered: 0 },
      ],
    };
    await page.route(origin + '/planning-preview', route => route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><html><head><link rel="stylesheet" href="/src/styles/globals.css"></head><body><main class="h-screen bg-muted p-2" id="fixture"></main></body></html>' }));
    let deleted=false;
    let deleteAttempts=0;
    let liveTurn=false;
    const thread = {id:'default',title:'Release plan',runtimeType:'codex',catalogId:'test-model',accountProfileId:'tester',
      codexPermissionMode:'ask-for-approval',model:'GPT-5.2 Codex',reasoning:'medium',closedAt:null};
    const workers=['api-review','desktop','qa'].map((name,i)=>({
      name,conversationId:name,role:'worker',state:i===2?'waiting':'working',model:'Gemini Helium',reasoningLevel:'medium',
      runtimeType:'antigravity',origin:'managed',authority:'controlled',outcome:i===2?'completed':'running',completedSignaled:i===2,
      statusMessage:['Reviewing API compatibility','Checking the installer','All 12 checks passed'][i],
    }));
    let question=false, archived=false;
    await page.route(origin + '/api/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if(url.pathname.includes('/plans/native/chat/conversations')){
        const tail=url.pathname.split('/conversations')[1];
        if (!tail) return route.fulfill({ json:deleted?[thread]:[thread,{...thread,id:'old',title:'Old draft',closedAt:new Date().toISOString()}] });
        if (tail==='/old' && request.method()==='DELETE') {
          if (++deleteAttempts===1) return route.fulfill({status:409,json:{error:'Conversation reopened'}});
          deleted=true;
          return route.fulfill({json:{deleted:true}});
        }
        if (tail==='/default' && request.method()==='PATCH') {
          assert.deepEqual(request.postDataJSON(),{permissionMode:'auto_safe'});
          Object.assign(thread,{policyRevision:2,codexPermissionMode:'approve-for-me'});
          return route.fulfill({json:thread});
        }
        if(tail.endsWith('/qa/stop')){
          assert.equal(request.postDataJSON().archive,true);
          archived=true;
          return route.fulfill({json:{archived}});
        }
        if (tail.endsWith('/swarm')) return route.fulfill({json:{
          swarm:{title:'Release readiness',members:archived?workers.slice(0,2):workers,subagents:archived?[{conversationId:'qa',role:'qa',state:'stopped',authority:'observed',origin:'managed',outcome:'completed'}]:[],latestBoardSeq:1,totalBoardCount:1},
          questions:question?[{questionId:'target',agentName:'Coordinator',questions:[{question:'Which platform should ship first?',options:[{label:'Windows'},{label:'Linux'}],custom:false}]}]:[],
        }});
        if (tail.endsWith('/board')) return route.fulfill({json:{messages:[{seq:1,agent:'qa',text:'All 12 checks passed'}],totalCount:1,hasMore:false}});
        if (tail.endsWith('/messages')) return route.fulfill({json:{revision:'abc',supported:true,messages:[
          {id:'request',role:'user',text:'Check backward compatibility.'},{id:'reply',role:'assistant',text:'The existing clients can use the new API without a migration.'}]}});
        if (tail.endsWith('/target')) {question=false;return route.fulfill({json:{status:'answered'}});}
        return route.fulfill({json:{revision:liveTurn?2:1,status:liveTurn?'running':'complete',activePermissionMode:liveTurn?'auto_safe':undefined,messages:[
          ...(liveTurn ? Array.from({length:68},(_,i)=>({id:'msg-'+i,turnId:'turn-'+Math.floor(i/2),
            role:i%2?'assistant':'user',content:i%2?'I reviewed the installer and checked the desktop release notes.':'Check the release milestone '+i+'.'})) : []),
          {id:'one',turnId:'turn',role:'user',content:'Review the desktop release plan and check for risks.'},
          {id:'two',turnId:'turn',role:'assistant',...(liveTurn?{thinking:'Checking the release checklist against the workspace.',tools:[
            {id:'read-1',name:'read_file',summary:'Read release checklist',status:'completed'},
            {id:'test-1',name:'run_command',summary:'Run desktop tests',status:'running'},
            {id:'worker-1',name:'agent_spawn',summary:'Review API',status:'completed',subagent:{conversationId:'review',role:'API review',typeName:'Antigravity',model:'Gemini Helium (Medium)',outcome:'completed'}}
          ]}:{}),content:'### Release checklist\n\nThree workers are checking the release.\n\n- **API** · Check backward compatibility.\n- **Desktop** · Verify installer signatures.\n- **QA** · All 12 checks passed.\n\nI will update the board when the remaining reviews finish.'}
        ],proposals:[],modifiedPaths:liveTurn?['plan.md','board.json']:[],queue:liveTurn?[{id:'q',text:'Summarize the release checks.',status:'queued'}]:[],questions:[],approvals:[]}});
      }
      if (url.pathname === '/api/mcp/connections') {
        if (request.method() === 'POST') {
          const body = request.postDataJSON();
          createInput = body;
          const created = link('added', body.title, body.planId, body.workspaceId);
          links.push(created);
          return route.fulfill({ json: created });
        }
        return route.fulfill({ json: links });
      }
      if (url.pathname.endsWith('/mcp')) return route.fulfill({ json: data });
      return route.fulfill({ json: [] });
    });
    await page.goto(origin + '/planning-preview', { waitUntil: 'domcontentloaded' });
    await page.evaluate(async origin => {
      const { default: React } = await import('/node_modules/.vite/deps/react.js');
      const client = await import('/node_modules/.vite/deps/react-dom_client.js');
      const { PlanningChat } = await import('/src/components/planning/planning-chat.tsx');
      const { configureApiRuntime } = await import('/src/lib/api-client.ts');
      configureApiRuntime({ origin });
      const root = (client.default || client).createRoot(document.getElementById('fixture'));
      window.mount = planId => root.render(React.createElement(PlanningChat, {
        workspaceId: 'fixture', planId, onDocumentChange() {}, onClose() {}, onExpand() {},
      }));
      window.mount('alpha');
    }, origin);
    const button = name => page.getByRole('button', { name, exact: true });
    const selected = name => page.getByRole('tab', { name, selected: true }).waitFor();
    const fits = async () => {
      const overflow = await page.evaluate(() => [document.documentElement,
        ...document.querySelectorAll('aside,section,form,fieldset,header,article,[role="dialog"]')]
        .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.tagName));
      assert.deepEqual(overflow, []);
    };
    await selected(/Research/);
    assert.equal(await page.getByRole('tab').count(), 2);
    await page.getByRole('tab', { name: /Research/ }).press('ArrowRight');
    await selected(/Review/);
    await page.getByText(/rollback checkpoint/).waitFor();
    await fits();
    await button('Close Review').click();
    await selected(/Research/);
    await page.evaluate(() => window.mount('beta'));
    await selected(/Next plan/);
    assert.equal(await page.getByRole('tab').count(), 1);
    await page.evaluate(() => window.mount('alpha'));
    await button('Reopen closed chat').click();
    await page.getByRole('menuitem', { name: 'Review', exact:true }).click();
    await selected(/Review/);
    await button('Close Review').click();
    await button('Reopen closed chat').click();
    await page.getByRole('menuitem',{name:/Remove from list.*Review/}).click();
    await button('Remove').click();
    await button('Reopen closed chat').waitFor({state:'detached'});
    await selected(/Research/);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.setViewportSize({ width: 780, height: 1024 });
    await button('New planning chat').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('External MCP', { exact: true }).click();
    await dialog.getByRole('radio', { name: 'External MCP', checked: true }).waitFor();
    assert.equal(await dialog.getByText('Open Accounts').count(), 0);
    await dialog.getByLabel('Session name').fill('Release planning');
    const existing = dialog.getByLabel('Open existing chat');
    assert.equal(await existing.locator('option[value="next"]').count(),0);
    await existing.selectOption('root');
    await page.getByText('Original permissions apply.',{exact:false}).waitFor();
    await page.keyboard.press('Escape');
    await dialog.getByRole('combobox',{name:/^Connection/}).selectOption('root');
    await dialog.getByRole('button', { name: 'Use connection' }).waitFor();
    await dialog.getByRole('heading', { name: 'New planning chat' }).click();
    await page.evaluate(() => document.fonts.ready);
    await fits();
    await dialog.getByRole('button', { name: 'Use connection' }).scrollIntoViewIfNeeded();
    assert(await dialog.getByRole('button', { name: 'Use connection' }).evaluate(node => node.getBoundingClientRect().bottom <= node.closest('[role=dialog]').getBoundingClientRect().bottom));
    await page.screenshot({ path: path.join(output, 'planning.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: 'Use connection' }).click();
    await selected(/Release planning/);
    assert.equal(createInput.workspaceId, 'fixture');
    assert.equal(createInput.kind, 'planning');
    assert.equal(createInput.planId, 'alpha');
    assert.equal(createInput.access, 'read');
    assert.equal(createInput.rootId, 'root');
    await dialog.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 350, height: 630 });
    await fits();
    const shot=async name=>{await page.evaluate(()=>document.fonts.ready);await page.screenshot({path:path.join(output,'plan-'+name+'.png'),animations:'disabled'});};
    await shot('external');
    await page.evaluate(async model=>{
      const {useAccountStore}=await import('/src/stores/account-store.ts');
      useAccountStore.setState({discoveredModels:[{...model,name:model.model,accountName:'Personal',routeLabel:'Codex CLI',available:true,availability:'available',source:'live',supportedReasoning:['low','medium','high'],defaultReasoning:'medium'}]});
      window.mount('native');
    },thread);
    await page.getByRole('button',{name:/Swarm.*3 workers/}).waitFor({timeout:7000}).catch(async e=>{console.log(errors,await page.locator('body').innerText());throw e;});
    const slashInput=page.locator('form textarea').first();
    await slashInput.fill('/');
    await page.getByRole('listbox',{name:'Commands'}).waitFor();
    await page.waitForTimeout(150);
    await page.screenshot({path:path.join(output,'slash-planning.png')});
    await slashInput.press('Escape');
    await slashInput.fill('/compact');
    await slashInput.press('Enter');
    await page.getByText(/needs an interactive CLI/).waitFor();
    assert.equal(await slashInput.inputValue(),'/compact');
    await slashInput.fill('/review risks');
    await slashInput.press('Enter');
    assert.equal(await slashInput.inputValue(),'Review this plan. risks');
    await slashInput.fill('');
    await button('Reopen closed chat').click();
    const trash=page.getByRole('menuitem',{name:/Delete chat.*Old draft/});
    await trash.waitFor();
    await page.waitForTimeout(200);
    await page.screenshot({path:path.join(output,'planning-closed.png')});
    await trash.click();
    await button('Cancel').waitFor();
    await page.waitForTimeout(220);
    await page.screenshot({path:path.join(output,'planning-delete-confirm.png')});
    await button('Cancel').click();
    assert.equal(deleted,false);
    await button('Reopen closed chat').click();
    await trash.click();
    await button('Delete').click();
    await page.getByRole('dialog').getByRole('alert').waitFor();
    // Chromium reports our deliberate stale-delete conflict as a resource error.
    assert.deepEqual(errors.splice(0),['Failed to load resource: the server responded with a status of 409 (Conflict)']);
    assert.equal(deleted,false);
    await button('Delete').click();
    await button('Reopen closed chat').waitFor({state:'detached'});
    assert.equal(deleted,true);
    for(const width of [320,360,420,520,640,1024]) {
      await page.setViewportSize({width,height:width===320?600:760});
      await page.evaluate(async width=>{
        document.getElementById('fixture').classList.remove('p-2');
        document.documentElement.classList.toggle('dark',width<=420);
        const {useLanguageStore}=await import('/src/stores/language-store.ts');
        useLanguageStore.getState().setLanguage(width<=360?'tr':'en');
      },width);
      await page.waitForTimeout(150);
      if(width===320){
        await slashInput.fill('/');
        const palette=page.getByRole('listbox',{name:'Komutlar'});
        await palette.waitFor();
        assert(await palette.evaluate(node=>node.getBoundingClientRect().right<=innerWidth && node.getBoundingClientRect().top>=0));
        await page.screenshot({path:path.join(output,'slash-tr-planning.png')});
        await slashInput.press('Escape');
        await slashInput.fill('');
      }
      await shot(width);
      await fits();
      assert.equal(await page.locator('form button[aria-label^="Reasoning level:"]').count(),0);
      assert(await page.locator('form button[type=submit]').evaluate(e=>e.getBoundingClientRect().right<=innerWidth));
    }
    await page.setViewportSize({width:360,height:740});
    await slashInput.fill('/effort');
    await slashInput.press('Enter');
    await page.getByText('Reasoning level',{exact:true}).waitFor();
    await shot('model');
    await page.keyboard.press('Escape');
    await slashInput.fill('/permissions');
    await slashInput.press('Enter');
    await page.getByRole('radiogroup',{name:'Permission mode'}).waitFor();
    assert.equal(await page.getByRole('radio').count(),4);
    await shot('permissions');
    await page.getByRole('radio',{name:/Auto-safe/}).click();
    await page.getByRole('button',{name:'Save preference'}).click();
    await page.getByRole('button',{name:/Permission mode: Auto-safe/}).waitFor({timeout:5000});
    await page.setViewportSize({width:820,height:720});
    await page.getByRole('button',{name:/Swarm.*3 workers/}).click();
    await page.getByRole('button',{name:'Roster',exact:true}).waitFor();
    await shot('swarm-dropdown');
    await page.getByRole('button',{name:'Roster',exact:true}).click();
    await dialog.getByText('api-review',{exact:true}).first().waitFor();
    await shot('swarm');
    await page.setViewportSize({width:360,height:720});
    await shot('swarm-narrow');
    await fits();
    await page.setViewportSize({width:820,height:720});
    await dialog.getByText('api-review',{exact:true}).first().click();
    await dialog.getByText(/existing clients/).waitFor({timeout:5000});
    await shot('worker');
    await page.setViewportSize({width:360,height:720});
    await button('Stop').waitFor();
    await shot('worker-narrow');
    await fits();
    question=true;
    await page.keyboard.press('Escape');
    await page.setViewportSize({width:420,height:760});
    await page.getByText('Which platform should ship first?').waitFor();
    await page.getByLabel('Windows',{exact:true}).check();
    await shot('question');
    await button('Reply').click();
    await page.getByText('Which platform should ship first?').waitFor({state:'hidden'});
    await page.setViewportSize({width:680,height:710});
    await page.getByRole('button',{name:/Swarm.*3 workers/}).click();
    await page.getByRole('button',{name:'Roster',exact:true}).waitFor();
    await shot('swarm-dropdown');
    await page.getByRole('button',{name:'Roster',exact:true}).click();
    await dialog.getByText('qa',{exact:true}).first().click();
    await dialog.getByRole('button',{name:'Archive',exact:true}).waitFor();
    await dialog.getByText(/existing clients/).waitFor();
    await shot('archive');
    await button('Archive').click();
    await dialog.getByText('Archived',{exact:true}).waitFor({timeout:6000});
    assert(archived);
    await button('Inspect').click();
    await dialog.getByText(/existing clients/).waitFor();
    assert.equal(await button('Archive').count(),0);
    await page.keyboard.press('Escape');
    liveTurn=true;
    await page.setViewportSize({width:420,height:880});
    await page.evaluate(()=>document.documentElement.classList.add('dark'));
    await page.getByRole('button',{name:/Live runtime mode: Auto-safe/}).click({timeout:8000});
    await page.getByRole('radio',{name:/Supervised/}).click();
    assert(await page.getByRole('button',{name:'Apply now'}).isDisabled());
    assert(await page.getByRole('button',{name:'Save for next open'}).isEnabled());
    assert.equal(await page.getByText(/This role is read-only/).count(),0);
    await shot('permissions-live');
    await page.keyboard.press('Escape');
    await page.getByRole('radiogroup',{name:'Permission mode'}).waitFor({state:'hidden'});
    const pin=page.locator('[data-turn-activity=pinned]');
    await pin.locator('summary').first().click({timeout:4000});
    await pin.getByText(/Actions · 2/).click({timeout:4000});
    await pin.getByText(/Subagents · 1/).click({timeout:4000});
    assert.equal(await page.locator('[data-turn-activity=inline]').count(),0);
    const assertAligned = async host => {
      const edges=await host.evaluate(node=>['[data-turn-activity=pinned] > details','form > div'].map(selector=>{
        const rect=node.querySelector(selector).getBoundingClientRect();
        return [rect.left,rect.right];
      }));
      assert.deepEqual(edges[0],edges[1],JSON.stringify(edges));
    };
    await assertAligned(page.locator('#fixture'));
    await shot('pinned');
    await page.getByRole('button',{name:'Chat context and recovery'}).click();
    await page.getByText('Latest turn calls').waitFor();
    await shot('planning-context');
    await page.keyboard.press('Escape');
    const view=page.locator('[data-chat-viewport=planning]');
    const atEnd=()=>view.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<2);
    assert.equal(await view.locator('[data-chat-message]').count(),30);
    assert.ok(await atEnd());
    await pin.locator('summary').first().click();
    await view.evaluate(el=>el.scrollTop=0);
    await page.getByText('40 earlier messages').waitFor({timeout:3000});
    await page.getByRole('button',{name:'Latest messages'}).waitFor();
    await shot('history');
    const setLocale=lang=>page.evaluate(async value=>{
      (await import('/src/stores/language-store.ts')).useLanguageStore.getState().setLanguage(value);
    },lang);
    await setLocale('tr');
    await page.getByRole('button',{name:'Son mesajlara dön'}).waitFor();
    await shot('history-tr');
    await setLocale('en');
    await button('Show older messages').click();
    assert.equal(await view.locator('[data-chat-message]').count(),60);
    await page.getByRole('button',{name:'Latest messages'}).click();
    await page.waitForFunction(()=>document.querySelectorAll('[data-chat-viewport=planning] [data-chat-message]').length===30);
    assert.ok(await atEnd());
    await shot('footer');
    await page.setViewportSize({width:320,height:630});
    await fits();
    assert.ok(await view.evaluate(el=>el.clientHeight>=100));
    assert.equal(await page.getByText(/^Changed files\b/).count(),0);
    await shot('footer-short');
    const rails=await page.evaluate(()=>['[data-turn-activity=pinned] > details','[data-swarm-trigger]',
      '[aria-label="Queued messages"] > div','form > div'].map(selector=>{
        const box=document.querySelector(selector)?.getBoundingClientRect();
        return box && [box.left,box.right];
      }));
    assert.ok(rails.every(e=>e && e[0]===rails[0][0] && e[1]===rails[0][1]),JSON.stringify(rails));
    await pin.locator('summary').first().click();
    await page.setViewportSize({width:320,height:790});
    await fits();
    const transcript=page.locator('[data-chat-message]').first();
    await transcript.evaluate(el=>{
      let scroller=el.parentElement;
      while(scroller && !['auto','scroll'].includes(getComputedStyle(scroller).overflowY)) scroller=scroller.parentElement;
      if(!scroller || scroller.clientHeight<100) throw Error('Not enough space for messages');
      scroller.scrollTop=0;
    });
    await page.getByRole('button',{name:'Latest messages'}).waitFor({timeout:4000});
    await pin.getByText(/Actions · 2/).click();
    await pin.getByText(/Subagents · 1/).click();
    await assertAligned(page.locator('#fixture'));
    await shot('pinned-narrow');
    await page.getByRole('button',{name:'Latest messages'}).click();
    await page.getByRole('button',{name:'Latest messages'}).waitFor({state:'hidden',timeout:4000});
    await page.evaluate(async () => {
      const { default: React } = await import('/node_modules/.vite/deps/react.js');
      const client = await import('/node_modules/.vite/deps/react-dom_client.js');
      const { TurnProcessView } = await import('/src/components/shared/TurnProcessView.tsx');
      document.getElementById('fixture').style.display='none';
      const node=document.createElement('div');
      document.body.prepend(node);
      node.className='p-3';
      const root=(client.default || client).createRoot(node);
      window.activity = status => root.render(React.createElement(TurnProcessView,{settled:status==='completed',tools:[
        {id:'tool',name:'run_command',summary:'Check workspace',status},
        {id:'worker',name:'agent_spawn',summary:'Review plan',status:'completed',subagent:{conversationId:'review',role:'Review',typeName:'Antigravity',model:'Gemini Helium (Medium)',outcome:'completed'}}
      ]}));
      window.activity('running');
    });
    const rail=page.locator('details[class~="group/rail"]:visible').first();
    await rail.locator(':scope > summary').click({timeout:5000});
    await rail.getByText(/Actions · 1/).click({timeout:5000});
    await rail.getByText(/Subagents · 1/).click({timeout:5000});
    await page.evaluate(()=>window.activity('completed'));
    await rail.getByText(/Worked/).first().waitFor({timeout:4000});
    assert.equal(await rail.locator('details[open]').count(),2);
    await shot('activity');
    await page.setViewportSize({width:320,height:600});
    await page.evaluate(async()=>{
      document.documentElement.classList.remove('dark');
      const {useLanguageStore}=await import('/src/stores/language-store.ts');
      useLanguageStore.getState().setLanguage('tr');
    });
    await rail.getByText(/Aksiyonlar · 1/).waitFor({timeout:3000});
    assert(await rail.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    const card=rail.locator('details[class~="group/subagent"] summary');
    assert(await card.evaluate(el=>{
      const [identity,status]=Array.from(el.children).map(child=>child.getBoundingClientRect());
      return identity.width>0 && (identity.bottom<=status.top || identity.right<=status.left);
    }));
    await shot('activity-tr');
    await page.evaluate(async()=>{(await import('/src/stores/language-store.ts')).useLanguageStore.getState().setLanguage('en');});
    await rail.locator(':scope > summary').click();
    await page.evaluate(()=>window.activity('running'));
    await rail.getByText(/Working/).first().waitFor({timeout:4000});
    assert.equal(await rail.evaluate(el=>el.open),false);
    await page.evaluate(async()=>{
      const {default:React}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ManualComposer}=await import('/src/components/manual/manual-composer.tsx');
      const {TurnProcessView}=await import('/src/components/shared/TurnProcessView.tsx');
      document.documentElement.classList.add('dark');
      const host=document.createElement('div');
      host.className='bg-background';
      document.body.prepend(host);
      host.id='manual-alignment';
      const agent={id:'codex',runtimeType:'codex',name:'Codex',model:'GPT-5.3 Codex',codexPermissionMode:'approve-for-me'};
      (client.default||client).createRoot(host).render(React.createElement(React.Fragment,null,
        React.createElement(TurnProcessView,{pinned:'manual',settled:true,tools:[{id:'read',name:'read_file',summary:'Read workspace',status:'completed'}]}),
        React.createElement(ManualComposer,{agent,agents:[agent],native:true,live:false,pending:false,draft:'',files:[]})
      ));
    });
    const manual=page.locator('#manual-alignment');
    await manual.locator('form').waitFor({timeout:5000});
    for (const width of [1242,768,360]) {
      await page.setViewportSize({width,height:760});
      await assertAligned(manual);
      if(width===1242) await manual.screenshot({path:path.join(output,'manual-alignment.png'),animations:'disabled'});
    }
    assert.deepEqual(errors, []);
    console.log('PASS Planning MCP provider, arrow navigation, close/reopen, plan isolation and layout');
  } finally {
    await browser.close();
    await vite.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
