// Run directly with Node.js. The worker API is simulated, never exposed.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../../..');
const output = path.resolve(__dirname, '../../../../../../artifacts/swarm');
async function run() {
  fs.mkdirSync(output,{recursive:true});
  const { createServer } = await import('vite');
  const vite = await createServer({root,server:{host:'127.0.0.1',port:15245,strictPort:false,hmr:false,watch:null}});
  await vite.listen();
  const origin = 'http://127.0.0.1:'+vite.httpServer.address().port;
  const browser = await chromium.launch().catch(async error=>{await vite.close();throw error;});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900},permissions:['clipboard-read','clipboard-write','local-network-access']});
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', e=>{console.error(e);errors.push(e.message)});
    page.on('console',msg=>{if(msg.type()==='error'){console.error(msg.text());errors.push(msg.text())}});
    await page.route(origin+'/mcp-preview',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><html><head><link rel="stylesheet" href="/src/styles/globals.css"><script type="module">
      import R from '/@react-refresh'; R.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
    </script></head><body><main style="display:grid;align-content:center;gap:32px;height:100vh" id="fixture"></main></body></html>`}));
    const messages=[
      {id:'p',role:'user',text:'Inspect the desktop layout.'},
      {id:'tools',role:'assistant',text:'', tools:Array.from({length:37},(_,i)=>({id:String(i),name:i%2?'Exec':'Wait',summary:i%2?'Exec':'Wait',status:i===4?'failed':'running'}))},
      {id:'a',role:'assistant',text:Array.from({length:55},(_,i)=>'Paragraph '+i+' — Test worker output.').join('\n\n')+'\n\nEnd of response.'},
    ];
    await page.route(origin+'/api/**',route=>route.fulfill({json:{revision:'1',messages,hasOlder:false,recentTools:[]}}));
    await page.goto(origin+'/mcp-preview',{waitUntil:'domcontentloaded'});
    await page.evaluate(async origin=>{
      const {default:R}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ManualSwarmInspector}=await import('/src/components/manual/manual-swarm-inspector.tsx');
      const {ManualSwarmPanel}=await import('/src/components/manual/manual-swarm-panel.tsx');
      const {useLanguageStore}=await import('/src/stores/language-store.ts');
      const {configureApiRuntime}=await import('/src/lib/api-client.ts');
      configureApiRuntime({origin});
      window.language=useLanguageStore.getState().setLanguage;
      const workers=['web-mcp','orchestrator','composer','gateway-temp','orchestrator-ui','manual-ui'].map((name,index)=>({
        name,conversationId:'worker-'+index,runtimeType:'antigravity',model:'Gemini 4 Hydrogen',reasoningLevel:'medium',role:'worker',
        origin:'managed',accessMode:index<3?'read-only':'workspace-write',state:'waiting',outcome:'completed',completedSignaled:true,
        task:'Review the chat layout and verify tool activity in the worker transcript.'
      }));
      const swarm={title:'Cross-CLI Subagents',members:[{name:'coordinator',conversationId:'parent',role:'coordinator',state:'waiting',runtimeType:'codex',model:'GPT-6.3-Astra'},...workers],subagents:[],totalBoardCount:0,latestBoardSeq:0};
      function Fixture(){
        const [tab,change]=R.useState('overview');
        const [stack,setStack]=R.useState([]);
        const [open,setOpen]=R.useState(true);
        return R.createElement(R.Fragment,null,
          R.createElement('div',{style:{width:'100%',maxWidth:'48rem',margin:'0 auto',padding:'0 16px',boxSizing:'border-box'}},
            R.createElement(ManualSwarmPanel,{agentId:'parent',swarm,dropdownPlacement:'bottom',
              onOpenOverview:()=>{change('overview');setStack([]);setOpen(true);},
              onOpenBoard:()=>{change('board');setStack([]);setOpen(true);},
              onInspectWorker:(conversationId,label)=>{setStack([{conversationId,label}]);change('transcript');setOpen(true);}})),
          R.createElement(ManualSwarmInspector,{agentId:'parent',cwd:'',open,onOpenChange:setOpen,swarm,tab,onTabChange:change,transcriptStack:stack,
            onSelectTranscript:target=>{setStack([target]);change('transcript')}}));
      }
      (client.default||client).createRoot(document.getElementById('fixture')).render(R.createElement(Fixture));
    },origin);
    for(const width of [1440,1024,720]) for(const lang of ['en','tr']) for(const dark of [true,false]) {
      await page.setViewportSize({width,height:width===720?600:900});
      await page.evaluate(([lang,dark])=>{window.language(lang);document.documentElement.classList.toggle('dark',dark)},[lang,dark]);
      await page.getByRole('tab').first().click();
      const worker=page.getByRole('button',{name:/manual-ui/});
      await worker.waitFor();
      await page.waitForTimeout(240);
      if(width!==1024 && dark===(lang==='en')) await page.screenshot({path:path.join(output,'roster-'+width+'-'+lang+'.png')});
      await worker.click();
      const region=page.getByRole('region');
      await region.getByText('End of response.').waitFor();
      const summary=region.locator('details > summary').first();
      await summary.waitFor();
      assert.equal(await region.locator('.animate-spin').count(),0);
      assert.ok(await region.evaluate(el=>el.innerText.indexOf('End of response.')<el.innerText.indexOf(el.querySelector('summary').innerText)));
      await region.hover();
      await page.mouse.wheel(0,12000);
      await page.waitForFunction(()=>{const r=document.querySelector('[role=region]');return r.scrollTop>0 && r.scrollHeight-r.clientHeight-r.scrollTop<2});
      const bounds=await region.boundingBox();
      const composer=await page.locator('textarea').boundingBox();
      assert.ok(bounds.y+bounds.height<=composer.y && composer.y+composer.height<= (width===720?600:900));
      assert.ok(await region.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      if(width!==1024 && dark===(lang==='en')) await page.screenshot({path:path.join(output,'worker-'+width+'-'+lang+'.png')});
      await summary.click();
      await region.focus();
      await page.keyboard.press('End');
      await page.waitForFunction(()=>{const r=document.querySelector('[role=region]');return r.scrollHeight-r.clientHeight-r.scrollTop<2});
    }
    // Verify compact ManualSwarmPanel dropdown behavior after closing inspector dialog
    await page.evaluate(()=>window.language('en'));
    await page.keyboard.press('Escape');
    const trigger=page.getByRole('button',{name:/Cross-CLI Subagents.*6 workers · 0 active/});
    await trigger.waitFor();
    assert.equal(await trigger.getAttribute('aria-expanded'),'false');
    await trigger.click();
    assert.equal(await trigger.getAttribute('aria-expanded'),'true');
    const dropdown=page.getByRole('region',{name:/Cross-CLI Subagents/});
    await dropdown.waitFor();
    const rosterBtn=dropdown.getByRole('button',{name:'Roster'});
    const boardBtn=dropdown.getByRole('button',{name:/Board \(0\)/});
    await rosterBtn.waitFor();
    await boardBtn.waitFor();
    assert.ok(await dropdown.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'),'false');
    await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-expanded')==='false');
    await trigger.click();
    await dropdown.getByRole('button',{name:/manual-ui/}).click();
    await page.getByRole('region').getByText('End of response.').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'),'false');
    await trigger.click();
    await boardBtn.click();
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await trigger.click();
    await dropdown.getByRole('button',{name:'Roster'}).click();
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'),'false');
    assert.deepEqual(errors,[]);
    console.log('Worker scroll, history, roster and compact panel checks passed');
  } finally {await browser.close();await vite.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
