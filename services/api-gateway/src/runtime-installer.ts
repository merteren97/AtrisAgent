import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Application } from 'express';
import { findExecutable, sanitizedChildEnv } from '@atris-agent-code/runtime-host';

const packages = {
  codex: ['OpenAI.Codex', 'codex'],
  claude_code: ['Anthropic.ClaudeCode', 'claude'],
  opencode: ['SST.opencode', 'opencode'],
  antigravity: ['Google.AntigravityCLI', 'agy'],
  node: ['OpenJS.NodeJS.LTS', 'npm'],
  github: ['GitHub.cli', 'gh'],
  uv: ['astral-sh.uv', 'uvx'],
} as const;
type Tool = keyof typeof packages;
const cliIds = ['codex','claude_code','opencode','antigravity'] as const;
const exec = promisify(execFile);

// The desktop and gateway may predate the install. Add only conventional tool
// locations to this process, without editing the user's registry or PATH.
export function refreshToolPath(env = process.env) {
  const local = env.LOCALAPPDATA;
  const programs = env.ProgramFiles || 'C:\\Program Files';
  const candidates = [
    local && path.join(local,'Microsoft','WinGet','Links'),
    path.join(programs,'WinGet','Links'),
    path.join(programs,'nodejs'),
    path.join(programs,'GitHub CLI'),
    path.join(os.homedir(),'.local','bin'),
  ];
  const dirs = (env.Path || env.PATH || '').split(';').filter(Boolean);
  for (const dir of candidates) {
    if (dir && existsSync(dir) && !dirs.some(d=>d.toLowerCase()===dir.toLowerCase())) dirs.push(dir);
  }
  if (env.Path !== undefined) env.Path = dirs.join(';');
  else env.PATH = dirs.join(';');
}

export async function probeTool(tool: Tool): Promise<string | undefined> {
  if (process.platform === 'win32') refreshToolPath();
  if (tool !== 'node') {
    const found=await findExecutable(packages[tool][1]);
    if (found) return found;
    if (process.platform === 'win32') {
      const command=packages[tool][1]+'.exe';
      // Portable WinGet packages may use per-package PATH entries instead of aliases.
      for (const base of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Microsoft'), process.env.ProgramFiles]) {
        if (!base) continue;
        const dir=path.join(base,'WinGet','Packages',packages[tool][0]+'_Microsoft.Winget.Source_8wekyb3d8bbwe');
        const file=path.join(dir,command);
        if (!existsSync(file)) continue;
        process.env.PATH=[process.env.PATH,dir].filter(Boolean).join(';');
        return file;
      }
    }
    if (tool==='uv') {
      const local=path.join(os.homedir(),'.local','bin',process.platform==='win32'?'uvx.exe':'uvx');
      if (existsSync(local)) return local;
    }
    return;
  }
  // The packaged sidecar includes node.exe without the npm distribution.
  // Prefer npm-cli.js with an explicit Node executable over .cmd shims.
  if (process.platform === 'win32') {
    for (const dir of new Set((process.env.Path || process.env.PATH || '').split(';'))) {
      if (!path.isAbsolute(dir)) continue;
      const node = path.join(dir,'node.exe');
      const npm = path.join(dir,'node_modules','npm','bin','npm-cli.js');
      if (!existsSync(node) || !existsSync(npm)) continue;
      try {
        const { stdout } = await exec(node,[npm,'--version'],{env:sanitizedChildEnv(),cwd:os.homedir(),windowsHide:true,timeout:10000,maxBuffer:16384});
        if (/^\d+\./.test(stdout.trim())) return npm;
      } catch { /* Ignore an incomplete installation and check other locations. */ }
    }
    return;
  }
  return findExecutable('npm');
}

async function wingetPath() {
  const local=process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local) return;
  const exe=path.join(local,'Microsoft','WindowsApps','winget.exe');
  // Windows App Execution Aliases can launch even when fs.existsSync returns false.
  try {
    const { stdout }=await exec(exe,['--version'],{env:sanitizedChildEnv(),cwd:os.homedir(),windowsHide:true,timeout:5000,maxBuffer:8192});
    return /^v?\d+\./.test(stdout.trim()) ? exe : undefined;
  } catch { return; }
}

async function install(id:string) {
  const winget=await wingetPath();
  if (!winget) throw Error('Automatic installation requires Windows App Installer (WinGet).');
  try {
    await exec(winget,['install','--id',id,'--source','winget','--exact','--no-upgrade',
      '--silent','--disable-interactivity','--accept-package-agreements','--accept-source-agreements'],
    {env:sanitizedChildEnv(),cwd:os.homedir(),windowsHide:true,timeout:180000,maxBuffer:2*1024*1024});
  } catch (error) {
    const code=(error as {code?:unknown}).code;
    throw Error(typeof code==='number' ? 'WinGet failed ('+code+').' : 'WinGet could not complete installation.');
  }
}

export function createToolInstaller(probe = probeTool, installPackage = install) {
  const pending=new Map<Tool,Promise<string>>();
  async function ensure(tool:Tool) {
    const existing=await probe(tool);
    if (existing) return existing;
    let failure:unknown;
    try { await installPackage(packages[tool][0]); } catch(error) { failure=error; }
    // WinGet can report an already installed package after a concurrent setup.
    const installed=await probe(tool);
    if (installed) return installed;
    const name=tool==='node' ? 'Node.js and npm' : packages[tool][1];
    throw Error(name+' unavailable. '+(failure instanceof Error ? failure.message+' ' : '')+
      'Check the installation, then restart AtrisAgent and scan again.');
  }
  return (tool:Tool) => {
    const current=pending.get(tool);
    if (current) return current;
    const task=ensure(tool).finally(()=>pending.delete(tool));
    pending.set(tool,task);
    return task;
  };
}

export const ensureInstalled=createToolInstaller();

export function installRuntimeSetupRoutes(app:Application, ensure=ensureInstalled) {
  if (process.platform==='win32') refreshToolPath();
  app.get('/api/runtimes/installer', async (_req,res)=>{
    res.json({available:!!(await wingetPath()),windows:process.platform==='win32',
      packages:Object.fromEntries(cliIds.map(id=>[id,packages[id][0]]))});
  });
  app.post('/api/runtimes/:runtime/install',async(req,res)=>{
    const id=cliIds.find(key=>key===req.params.runtime);
    if (!id) return res.status(404).json({error:'Unknown CLI.'});
    try {
      await ensure(id);
      return res.json({runtimeType:id});
    } catch(error) {
      return res.status(400).json({error:error instanceof Error ? error.message : 'Installation failed.'});
    }
  });
}
