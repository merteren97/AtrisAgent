export type SlashSurface = 'manual' | 'planning' | 'orchestrator';
export type SlashAction = 'help' | 'status' | 'model' | 'permissions' | 'memory' | 'changes' | 'context'
  | 'agents' | 'settings' | 'attach' | 'code' | 'native' | 'directive' | 'template' | 'terminal';
export interface SlashCommand {
  id: string;
  action: SlashAction;
  en: string;
  tr: string;
  args?: boolean;
}

export const cliNames: Record<string, string> = {
  codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', claude_code: 'Claude Code',
};
const common: SlashCommand[] = [
  {id:'help', action:'help', en:'Browse available commands', tr:'Kullanılabilir komutları gör'},
  {id:'status', action:'status', en:'Show this chat and its model', tr:'Sohbet ve model durumunu göster'},
  {id:'model', action:'model', en:'Choose a model and reasoning level', tr:'Model ve düşünme düzeyini seç'},
  {id:'permissions', action:'permissions', en:'Review the current permission mode', tr:'Geçerli izin modunu incele'},
  {id:'context', action:'context', en:'Inspect context and recovery options', tr:'Bağlam ve kurtarma seçeneklerini incele'},
  {id:'attach', action:'attach', en:'Choose files to attach', tr:'Eklenecek dosyaları seç'},
  {id:'agents', action:'agents', en:'Show workers and activity', tr:'Çalışanları ve etkinliği göster'},
];
const directives: SlashCommand[] = [
  {id:'plan', action:'directive', args:true, en:'Plan without launching workers', tr:'Worker başlatmadan planla'},
  {id:'agent', action:'directive', args:true, en:'Delegate a focused task', tr:'Belirli bir görevi devret'},
  {id:'delegate', action:'directive', args:true, en:'Delegate a task to a worker', tr:'Görevi bir çalışana devret'},
  {id:'review', action:'directive', args:true, en:'Request a focused review', tr:'İnceleme iste'},
  {id:'summarize', action:'directive', args:true, en:'Summarize the current work', tr:'Mevcut çalışmayı özetle'},
];

// Only documented interactive commands. Never pass these through the mission
// or Planning prompt builders. The live CLI palette also covers installed plugins.
const native: Record<string, [string, string]> = {
  compact:['Compact conversation history','Sohbet geçmişini sıkıştır'],
  init:['Set up project instructions','Proje yönergelerini hazırla'],
  mcp:['Inspect MCP connections','MCP bağlantılarını incele'],
  review:['Start a code review','Kod incelemesi başlat'],
  plan:['Enter planning mode','Planlama moduna geç'],
  quota:['View model quota usage','Model kotasını görüntüle'],
  keybindings:['Show keyboard shortcuts','Klavye kısayollarını görüntüle'],
  skills:['Browse skills','Becerileri görüntüle'],
  usage:['View account usage','Hesap kullanımını gör'],
  config:['Open CLI settings','CLI ayarlarını aç'],
  theme:['Choose a terminal theme','Terminal teması seç'],
  tasks:['Show running tasks','Çalışan görevleri gör'],
  hooks:['Inspect CLI hooks','CLI kancalarını incele'],
  plugins:['Browse plugins','Eklentileri görüntüle'],
  feedback:['Open the feedback form','Geri bildirim formunu aç'],
  doctor:['Check installation health','Kurulumu denetle'],
  highlights:['Show release highlights','Sürüm yeniliklerini gör'],
  btw:['Ask a side question','Ek bir soru sor'],
  effort:['Choose reasoning effort','Düşünme düzeyini seç'],
  goal:['Set a goal','Hedef belirle'],
  rename:['Rename the conversation','Sohbeti yeniden adlandır'],
  cost:['Show session costs','Oturum maliyetini göster'],
  statusline:['Configure the status line','Durum satırını yapılandır'],
};
const providerCommands: Record<string, string[]> = {
  codex: ['compact','mcp','review','plan','skills','init','goal','feedback'],
  opencode: ['compact','mcp','init','theme','highlights','btw'],
  antigravity: ['compact','mcp','skills','plan','usage','config','effort','tasks','hooks','plugins','theme','btw','goal','rename','statusline','quota','keybindings'],
  claude_code: ['compact','mcp','skills','plan','review','init','usage','config','effort','tasks','hooks','theme','btw','doctor','cost','rename'],
};

export function commandsFor(surface: SlashSurface, runtime: string): SlashCommand[] {
  const commands = [...(surface === 'orchestrator' ? directives : []), ...common];
  if (surface === 'manual') {
    commands.push({id:'memory', action:'memory', en:'Open memory and references', tr:'Belleği ve referansları aç'});
    if (Object.prototype.hasOwnProperty.call(providerCommands, runtime)) commands.push(
      {id:'cli', action:'native', en:'Open the live CLI slash menu in Code', tr:'Kod sekmesinde CLI komut listesini aç'},
      {id:'code', action:'code', en:'Switch to the terminal', tr:'Terminale geç'},
    );
  }
  if (surface !== 'planning') commands.push({id:'diff', action:'changes', en:'Review changed files', tr:'Değişen dosyaları incele'});
  if (surface === 'orchestrator') commands.push({id:'settings',action:'settings',en:'Open team settings',tr:'Ekip ayarlarını aç'});
  if (surface === 'planning') commands.push(
    {id:'review',action:'template',args:true,en:'Draft a plan review request',tr:'Plan inceleme isteği hazırla'},
    {id:'summarize',action:'template',args:true,en:'Draft a plan summary request',tr:'Plan özeti isteği hazırla'},
  );
  if (surface !== 'manual' && ['codex','antigravity','claude_code'].includes(runtime)) {
    commands.push({id:'effort',action:'model',en:'Choose reasoning in the model picker',tr:'Model menüsünde düşünme düzeyini seç'});
  }
  if (runtime === 'opencode') commands.push({...common.find(item=>item.id==='model')!,id:'models'});
  if (Object.prototype.hasOwnProperty.call(providerCommands, runtime)) {
    for (const id of providerCommands[runtime]) {
      if (commands.some(item=>item.id===id)) continue;
      const [en,tr] = native[id];
      commands.push({id, en, tr, action: surface==='manual' ? 'native' : 'terminal',
        args:['btw','goal','rename','compact','review','plan'].includes(id)});
    }
  }
  // Keep the live palette and the most useful CLI entries above the fold.
  if (surface==='manual') {
    const pinned = ['cli','model','permissions','compact','mcp','skills','theme'];
    const rank = (item:SlashCommand) => pinned.includes(item.id) ? pinned.indexOf(item.id) : pinned.length;
    commands.sort((a,b)=>rank(a)-rank(b));
  }
  return commands;
}

export function parseSlash(text: string) {
  // Match the senders' whitespace normalization. Paths and URLs are regular text.
  text = text.trimStart();
  const match = /^\/([a-zA-Z][\w:-]*)?(?=\s|$)/.exec(text);
  if (!match || (!match[1] && text !== '/')) return;
  return {id:(match[1] || '').toLowerCase(), args:text.slice(match[0].length).trim(), editing:match[0].length===text.length};
}

export function matchCommands(commands: SlashCommand[], query: string) {
  return commands.filter(item => item.id.startsWith(query))
    .sort((a,b)=>Number(b.id===query)-Number(a.id===query) || Number(a.action==='terminal')-Number(b.action==='terminal'));
}

export function nativeInput(runtime:string, text:string) {
  const parsed = parseSlash(text);
  const command = commandsFor('manual',runtime).find(item=>item.id===parsed?.id);
  if (!parsed || command?.action !== 'native' || (!command.args && parsed.args) ||
      /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text) || text.length > 1000) return;
  if (command.id==='cli') return {data:'/',paste:false};
  return {data:'/'+command.id+(parsed.args?' '+parsed.args:''),paste:true};
}
