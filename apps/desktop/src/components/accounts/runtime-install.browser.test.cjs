// Run with Node from the desktop workspace. All package actions are simulated.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname,'../../..');
const output = process.env.ATRIS_INSTALL_SCREENSHOTS;
async function run() {
  const { createServer } = await import('vite');
  const vite = await createServer({root, server:{host:'127.0.0.1',port:15249,strictPort:false,hmr:false,watch:null}});
  await vite.listen();
  const origin = 'http://127.0.0.1:'+vite.httpServer.address().port;
  const browser = await chromium.launch().catch(async e=>{await vite.close();throw e;});
  try {
    const page=await browser.newPage({viewport:{width:1440,height:940}});
    page.setDefaultTimeout(10000);
    const errors=[];
    page.on('pageerror', e=>errors.push(e.message));
    const packages={codex:'OpenAI.Codex',claude_code:'Anthropic.ClaudeCode',antigravity:'Google.AntigravityCLI',opencode:'SST.opencode'};
    const names=['Codex','Claude Code','Antigravity','OpenCode'];
    let installs=0, installed=false, scans=0, available=true;
    await page.route(origin+'/preview',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><html class="dark"><head><link rel="stylesheet" href="/src/styles/globals.css"><script type="module">
      import R from '/@react-refresh'; R.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
    </script></head><body><main style="display:flex;height:100vh" id="fixture"></main></body></html>`}));
    await page.route(origin+'/health',r=>r.fulfill({json:{status:'ok'}}));
    await page.route(origin+'/api/**',r=>{
      const url=new URL(r.request().url()).pathname;
      if (url==='/api/runtimes/installer') return r.fulfill({json:{packages,windows:true,available}});
      if (url==='/api/runtimes/codex/install') {
        assert.equal(r.request().method(),'POST');
        if (++installs===1) return r.fulfill({status:400,json:{error:'WinGet failed'}});
        installed=true;
        return r.fulfill({json:{runtimeType:'codex'}});
      }
      if (url==='/api/runtimes' || url==='/api/runtimes/discover') {
        if (url.endsWith('/discover')) scans++;
        return r.fulfill({json:Object.keys(packages).map((runtimeType,i)=>({
          runtimeType,name:names[i],installation:{installed:installed && i===0},authMethods:[],capabilities:{},
        }))});
      }
      if(url.startsWith('/api/integrations/')) return r.fulfill({json:{connections:{},connection:null}});
      return r.fulfill({json:[]});
    });
    await page.goto(origin+'/preview');
    await page.evaluate(async origin=>{
      const {default:R}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {AccountsView}=await import('/src/components/accounts/AccountsView.tsx');
      const {useLanguageStore}=await import('/src/stores/language-store.ts');
      const {configureApiRuntime}=await import('/src/lib/api-client.ts');
      configureApiRuntime({origin});
      window.lang=useLanguageStore.getState().setLanguage;
      window.lang('tr');
      const app=(client.default||client).createRoot(document.getElementById('fixture'));
      app.render(R.createElement(AccountsView));
      window.plugins=async()=>{const {IntegrationsView}=await import('/src/components/integrations/IntegrationsView.tsx');app.render(R.createElement(IntegrationsView));};
    },origin);
    const button=name=>page.getByRole('button',{name,exact:true});
    const dialog=page.getByRole('dialog');
    async function check(name,el=page){
      await page.waitForTimeout(250);
      assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('[role="dialog"],main')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.tagName)),[]);
      if(output && name) {
        fs.mkdirSync(output,{recursive:true});
        await el.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
      }
    }
    await button('CLI yükle').first().waitFor();
    await check('accounts');
    await button('CLI yükle').first().click();
    await dialog.getByText(packages.codex).waitFor();
    await check('confirm',dialog);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.equal(installs,0);
    await page.evaluate(()=>{window.lang('en');document.documentElement.classList.remove('dark');});
    await page.setViewportSize({width:720,height:600});
    await button('Install CLI').first().click();
    await button('Start setup').click();
    await dialog.getByRole('alert').waitFor();
    await check();
    await button('Retry').click();
    await button('Add account').waitFor();
    assert.equal(installs,2);
    assert.equal(scans,1);
    available=false;
    await button('Install CLI').first().click();
    await dialog.getByText(/Install or update App Installer/).waitFor();
    assert.equal(await button('Start setup').count(),0);
    await page.keyboard.press('Escape');
    await page.evaluate(()=>window.plugins());
    await button('Set up').first().waitFor();
    await page.getByText('Playwright MCP',{exact:true}).first().locator('xpath=ancestor::*[.//button[text()="Set up"]][1]').getByRole('button',{name:'Set up',exact:true}).first().click();
    await dialog.getByText(/Node.js LTS/).waitFor();
    await page.evaluate(()=>{window.lang('tr');document.documentElement.classList.add('dark');});
    await check('plugins',dialog);
    assert.deepEqual(errors,[]);
    console.log('PASS CLI setup, cancellation, retry, discovery, missing WinGet, plugin notice and layout');
  }finally{await browser.close();await vite.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
