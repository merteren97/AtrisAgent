// Run directly with Node.js. The MCP API is simulated, never exposed.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../../..');
const output = path.resolve(__dirname, '../../../../../../artifacts/mcp-shared-check');
async function run() {
  fs.mkdirSync(output,{recursive:true});
  const { createServer } = await import('vite');
  const vite = await createServer({root,server:{host:'127.0.0.1',port:15243,strictPort:false,hmr:false,watch:null}});
  await vite.listen();
  const origin = 'http://127.0.0.1:'+vite.httpServer.address().port;
  const browser = await chromium.launch().catch(async error=>{await vite.close();throw error;});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900},permissions:['clipboard-read','clipboard-write','local-network-access']});
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', e=>{console.error(e);errors.push(e.message)});
    page.on('console',msg=>{if(msg.type()==='error'){console.error(msg.text());errors.push(msg.text())}});
    await page.route(origin+'/mcp-preview',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><html><head><link rel="stylesheet" href="/src/styles/globals.css"><script type="module">
      import R from '/@react-refresh'; R.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
    </script></head><body><main style="display:grid;align-content:center;gap:32px;height:100vh" id="fixture"></main></body></html>`}));

    const requests=[];
    let manual,paired;
    await page.route(origin+'/api/**',r=>{
      if(r.request().method()==='POST') {
        const req=r.request().postDataJSON();
        requests.push(req);
        if(req.webProvider==='gemini' && !req.rootId) {
          paired={...req,id:'gemini',rootId:'gemini',status:'ready',connected:true,pairingKey:'pair-1'};
          manual={...paired,agents:[],mcpMode:'remote'};
          return r.fulfill({json:paired});
        }
        if(req.webProvider==='gemini') return r.fulfill({json:{...req,id:'child-'+req.kind,status:'ready',connected:true}});
        if(req.kind==='manual') manual={...req,id:'manual',agents:[],mcpMode:'remote'};
        return r.fulfill({json:{...req,id:req.kind,rootId:req.kind,status:'ready',connected:req.kind==='worker'}});
      }
      if(r.request().url().includes('/manual/conversations/') && r.request().url().endsWith('/mcp')) return r.fulfill({json:{
        ...(r.request().url().includes('/gemini/mcp') ? paired : manual),client:'test',connected:false,messages:[],jobs:[],access:'read'
      }});
      if(r.request().url().includes('/manual/conversations?')) return r.fulfill({json:manual?[manual]:[]});
      return r.fulfill({json:paired?[paired]:[]});
    });
    await page.goto(origin+'/mcp-preview',{waitUntil:'domcontentloaded'});
    await page.evaluate(async origin=>{
      const {default:React}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ManualComposer}=await import('/src/components/manual/manual-composer.tsx');
      const {ChatComposer}=await import('/src/components/composer/chat-composer.tsx');
      const {WebAgentButton}=await import('/src/components/orchestrator/web-agent-button.tsx');
      const {useWorkspaceStore}=await import('/src/stores/workspace-store.ts');
      const {useLanguageStore}=await import('/src/stores/language-store.ts');
      const {configureApiRuntime}=await import('/src/lib/api-client.ts');
      configureApiRuntime({origin});
      useWorkspaceStore.setState({activeWorkspaceId:'fixture'});
      window.opened=[];
      window.open=(url)=>window.opened.push(url);
      window.language=useLanguageStore.getState().setLanguage;
      const {useManualStore}=await import('/src/stores/manual-store.ts');
      const {useBrowserStore}=await import('/src/stores/browser-store.ts');
      window.checkManual=()=>[useManualStore.getState().activeByWorkspace.fixture,useBrowserStore.getState().url];
      const h=React.createElement;
      const app=(client.default||client).createRoot(document.getElementById('fixture'));
      app.render(h(React.Fragment,null,h(ManualComposer,{
        agent:{id:'agent',name:'Codex',runtimeType:'codex'},agents:[],live:true,native:true,
        draft:'',files:[],onMemory:()=>{},onHandOffToOrchestrator:()=>{},
        permissionControl:h('button',null,'Auto-safe'),webAgentControl:h(WebAgentButton,{manualWorkspace:'fixture',draft:'Check this draft'})
      }),h(ChatComposer)));
    },origin);
    for(const width of [1440,1024,720]) for(const lang of ['en','tr']) for(const dark of [true,false]) {
      await page.setViewportSize({width,height:width===720?600:900});
      await page.evaluate(([lang,dark])=>{window.language(lang);document.documentElement.classList.toggle('dark',dark)},[lang,dark]);
      const buttons=page.getByRole('button',{name:lang==='en'?'External MCP':'Harici MCP',exact:true});
      await buttons.nth(1).waitFor();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      await page.waitForTimeout(250);
      if(width!==1024 && dark===(lang==='en')) await page.screenshot({path:path.join(output,'toolbar-'+width+'-'+lang+'.png')});
      await buttons.first().click();
      await page.getByRole('dialog').waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({state:'hidden'});
    }
    await page.evaluate(()=>window.language('en'));
    await page.getByRole('button',{name:'External MCP',exact:true}).nth(1).click();
    await page.getByRole('button',{name:'Create & connect'}).click();
    await page.getByRole('dialog').waitFor({state:'hidden'});
    assert.equal(requests.length,1);
    assert.equal(requests[0].mode,'local');
    assert.equal(requests[0].kind,'orchestrator');
    const web=page.getByRole('button',{name:'External MCP',exact:true});
    await web.nth(1).click();
    await page.getByRole('combobox',{name:'Worker role'}).selectOption('reviewer');
    await page.getByRole('button',{name:'Create & connect'}).click();
    await page.getByRole('button',{name:'Remove worker from this turn'}).click();
    assert.equal(requests[1].kind,'worker');
    assert.equal(requests[1].access,'read');
    await web.first().click();
    await page.getByRole('radio',{name:/Quick Tunnel/}).click();
    await page.getByRole('checkbox',{name:/Queue my current draft/}).check();
    await page.getByRole('button',{name:'Create & connect'}).click();
    await page.getByRole('dialog').waitFor({state:'hidden'});
    assert.equal(requests[2].kind,'manual');
    assert.equal(requests[2].initialMessage,'Check this draft');
    assert.equal(requests[0].initialMessage,undefined);
    assert.equal((await page.evaluate(()=>window.checkManual()))[0],'manual');
    await web.first().click();
    await page.getByRole('combobox',{name:'Browser connector'}).selectOption('gemini');
    assert.equal(await page.getByText('Temporary tunnel',{exact:true}).count(),0);
    await page.screenshot({path:path.join(output,'gemini-manual.png')});
    await page.getByRole('button',{name:'Set up Gemini'}).click();
    await page.getByRole('dialog').waitFor({state:'hidden'});
    assert.equal(requests[3].kind,'manual');
    assert.equal(requests[3].webProvider,'gemini');
    assert.equal(requests[3].temporary,false);
    assert.equal(requests[3].initialMessage,undefined);
    await web.nth(1).click();
    await page.getByRole('combobox',{name:'Browser connector'}).selectOption('gemini');
    await page.getByRole('combobox',{name:'Worker role'}).selectOption('');
    await page.getByRole('button',{name:'Use connection'}).click();
    await page.getByRole('dialog').waitFor({state:'hidden'});
    assert.equal(requests[4].rootId,'gemini');
    assert.equal(requests[4].kind,'orchestrator');
    assert.equal(requests[4].pairingKey,'pair-1');
    await web.nth(1).click();
    await page.getByRole('combobox',{name:'Worker role'}).selectOption('reviewer');
    await page.getByRole('combobox',{name:'Browser connector'}).selectOption('gemini');
    await page.screenshot({path:path.join(output,'gemini-worker.png')});
    await page.getByRole('button',{name:'Use connection'}).click();
    await page.getByRole('button',{name:'Remove worker from this turn'}).click();
    assert.equal(requests[5].kind,'worker');
    assert.equal(requests[5].access,'read');
    assert.equal(requests[5].rootId,'gemini');
    assert.deepEqual(await page.evaluate(()=>window.opened),['https://gemini.google.com/apps','https://gemini.google.com/app','https://gemini.google.com/app']);
    await page.evaluate(async () => {
      const {default:R}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ExternalMcpChat}=await import('/src/components/manual/external-mcp.tsx');
      const el=document.createElement('section');
      document.body.appendChild(el);
      (client.default||client).createRoot(el).render(R.createElement(ExternalMcpChat,{id:'gemini',title:'Gemini Web',mode:'remote'}));
    });
    const copyPrompt=page.getByRole('button',{name:'Copy start prompt'});
    const details=page.getByRole('button',{name:'Details',exact:true});
    await copyPrompt.or(details).waitFor();
    if(await details.isVisible()) await details.click();
    await copyPrompt.waitFor();
    await page.waitForFunction(()=>window.opened.length===4);
    assert.equal(await page.evaluate(()=>window.opened[3]),'https://gemini.google.com/app');

    // Manual setup exposes one MCP entry point.
    await page.evaluate(async () => {
      const {default:R}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ManualWorkspace}=await import('/src/components/manual/manual-workspace.tsx');
      const {useManualStore}=await import('/src/stores/manual-store.ts');
      useManualStore.setState({creating:true,mode:'manual'});
      const el=document.createElement('section');
      el.id='setup-fixture';
      el.style.cssText='display:flex;height:100vh';
      document.body.replaceChildren(el);
      (client.default||client).createRoot(el).render(R.createElement(ManualWorkspace));
    });
    const setup=page.getByRole('region',{name:'Manual agent setup'});
    await setup.waitFor();
    for(const width of [1440,1024,720]) for(const lang of ['tr','en']) for(const dark of [true,false]) {
      await page.setViewportSize({width,height:width===720?600:900});
      await page.evaluate(([lang,dark])=>{window.language(lang); document.documentElement.classList.toggle('dark',dark)},[lang,dark]);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      const layout=await page.evaluate(()=>{
        const fieldset=document.querySelector('#setup-fixture fieldset');
        const rows=fieldset?.querySelectorAll(':scope > div > div');
        if(!rows || rows.length!==2) return null;
        const measure=(row)=>Array.from(row.children).filter(node=>!node.classList.contains('hidden')).map(node=>{
          const r=node.getBoundingClientRect();
          const svg=node.querySelector('svg');
          return {top:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height),iconColor:svg?getComputedStyle(svg).color:null};
        });
        return {top:measure(rows[0]),bottom:measure(rows[1]),overflow:document.documentElement.scrollWidth>innerWidth};
      });
      assert.ok(layout);
      assert.equal(layout.overflow,false);
      assert.equal(layout.top.length,4);
      assert.equal(layout.bottom.length,2);
      assert.equal(layout.top[0].height,layout.bottom[0].height);
      assert.ok(layout.bottom[0].iconColor);
      assert.equal(layout.bottom[1].iconColor,layout.bottom[0].iconColor);
      if(width===720 && dark===(lang==='tr')) await page.waitForTimeout(250);
      if(width===720 && dark===(lang==='tr')) await page.screenshot({path:path.join(output,'setup-'+lang+'.png')});
      for(const row of [layout.top,layout.bottom]) {
        assert.ok(row.every(c=>Math.abs(c.top-row[0].top)<=1));
        assert.ok(row.every(c=>Math.abs(c.width-row[0].width)<=2));
        assert.ok(row.every(c=>Math.abs(c.height-row[0].height)<=1));
      }
    }
    await setup.getByRole('radio',{name:/External MCP/}).click();
    await setup.getByRole('button',{name:'Create & connect'}).waitFor();
    await setup.getByRole('combobox',{name:'Browser connector'}).selectOption('gemini');
    await setup.getByRole('button',{name:'Use connection'}).waitFor();
    await setup.getByRole('combobox',{name:'Browser connector'}).selectOption('chatgpt');
    await setup.getByRole('radio',{name:/Quick Tunnel/,checked:true}).waitFor();
    await setup.getByRole('combobox',{name:'Browser connector'}).selectOption('');
    await setup.getByRole('button',{name:'Create & connect'}).click();
    await setup.waitFor({state:'hidden'});
    await page.getByRole('region',{name:'External MCP chat'}).waitFor();
    assert.deepEqual(errors,[]);
    console.log('Composer browser checks passed');
  } finally {await browser.close();await vite.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
