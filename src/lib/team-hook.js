'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LEGACY_TEAM_HOOK_FILES = [
  path.join('.cursor', 'tokenprof-hook.js'),
  path.join('.cursor', 'tokenprof-hook.cjs'),
];

// node -e stays CommonJS even when the host package.json sets "type": "module".
// The command is byte-stable: no absolute paths, versions, user names, or timestamps.
const TEAM_HOOK_EVAL = [
  'const fs=require("fs");const path=require("path");const {spawnSync}=require("child_process");const {createRequire}=require("module");',
  'function readStdin(){try{return fs.readFileSync(0,"utf8");}catch(e){return "";}}',
  'function parsePayload(raw){try{return raw.trim()?JSON.parse(raw):{};}catch(e){return {};}}',
  'function existingDir(p){try{return p&&fs.existsSync(p)&&fs.statSync(p).isDirectory()?path.resolve(p):null;}catch(e){return null;}}',
  'function walk(start){let dir=path.resolve(start||process.cwd());for(;;){if(fs.existsSync(path.join(dir,".cursor","hooks.json"))||fs.existsSync(path.join(dir,"package.json"))||fs.existsSync(path.join(dir,".git")))return dir;const parent=path.dirname(dir);if(parent===dir)return path.resolve(start||process.cwd());dir=parent;}}',
  'function matchRoot(filePath,roots){if(!filePath||typeof filePath!=="string")return null;const trimmed=filePath.trim();if(!trimmed)return null;if(!path.isAbsolute(trimmed)){const normalized=trimmed.replace(/\\\\/g,"/").replace(/^\\.\\//,"");let named=null;for(const root of roots){const base=path.basename(root);if(normalized===base||normalized.startsWith(base+"/")){if(!named||root.length>named.length)named=root;}}if(named)return named;}let resolved;try{resolved=path.resolve(trimmed);}catch(e){return null;}let best=null;for(const root of roots){if((resolved===root||resolved.startsWith(root+path.sep))&&(!best||root.length>best.length))best=root;}return best;}',
  'function payloadPaths(payload){const found=[];const push=(value)=>{if(typeof value==="string"&&value.trim())found.push(value.trim());};const keys=["file_path","filePath","target_file","targetFile","path","target","file","working_directory","workingDirectory","cwd","directory","dir","transcript_path","transcriptPath","agent_transcript_path","agentTranscriptPath"];if(!payload||typeof payload!=="object")return found;for(const key of keys)push(payload[key]);for(const container of [payload.tool_input,payload.toolInput,payload.input,payload.arguments,payload.args]){if(!container||typeof container!=="object")continue;for(const key of keys)push(container[key]);}return found;}',
  'function projectRoot(payload){const forced=existingDir(process.env.TOKENPROF_ROOT);if(forced)return forced;const roots=[];const raw=payload&&(payload.workspace_roots||payload.workspaceRoots);if(Array.isArray(raw)){for(const r of raw){const d=existingDir(r);if(d)roots.push(d);}}if(roots.length===1)return roots[0];if(roots.length>1){let best=null;for(const candidate of payloadPaths(payload)){const match=matchRoot(candidate,roots);if(match&&(!best||match.length>best.length))best=match;}if(best)return best;const cwd=path.resolve(process.cwd());for(const r of roots){if(cwd===r||cwd.startsWith(r+path.sep))return r;}return roots[0];}return walk(process.cwd());}',
  'function resolveBin(root){const tries=[];try{tries.push(createRequire(path.join(root,"package.json")).resolve("tokenprof/bin/tokenprof.js"));}catch(e){}tries.push(path.join(root,"node_modules","tokenprof","bin","tokenprof.js"));for(const c of tries){try{const real=fs.realpathSync(c);if(real.endsWith(".js")&&fs.existsSync(real))return real;}catch(e){}}return null;}',
  'function logError(root,message){try{const dir=path.join(root,".tokenprof");fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,"hook-errors.log");let prev="";try{prev=fs.readFileSync(file,"utf8");}catch(e){}if(prev.length>65536){try{fs.renameSync(file,file+".1");}catch(e){}}const home=process.env.HOME||"";let line=String(message||"hook failed");if(home)line=line.split(home).join("~");line=line.replace(/\\b(token|secret|password|authorization)\\s*[:=]\\s*\\S+/gi,"$1=[redacted]");fs.appendFileSync(file,new Date().toISOString()+" "+line.replace(/\\s+/g," ").slice(0,500)+"\\n");}catch(e){}}',
  'function writeStatus(root,eventName,ok){try{const dir=path.join(root,".tokenprof");fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,"hook-status.json"),JSON.stringify({event:eventName||null,ok:Boolean(ok),ts:new Date().toISOString()})+"\\n");}catch(e){}}',
  'const raw=readStdin();const payload=parsePayload(raw);const eventName=String(payload.hook_event_name||"").trim();',
  'const root=projectRoot(payload);const bin=resolveBin(root);',
  'function allow(){if(eventName==="subagentStart")process.stdout.write("{\\"permission\\":\\"allow\\"}\\n");}',
  'if(!bin){writeStatus(root,eventName,false);allow();process.exit(0);}',
  'const args=[bin,"hook"];if(eventName)args.push(eventName);args.push("--root",root);',
  'const result=spawnSync(process.execPath,args,{cwd:root,input:raw,encoding:"utf8"});',
  'if(result.stdout)process.stdout.write(result.stdout);if(result.stderr)process.stderr.write(result.stderr);',
  'const ok=result.status===0;writeStatus(root,eventName,ok);if(!ok)logError(root,result.stderr|| (result.error&&result.error.message) || ("hook exit "+result.status));',
  'if(!ok)allow();process.exit(0);',
].join('');

function teamHookCommand() {
  return `node --input-type=commonjs -e '${TEAM_HOOK_EVAL}'`;
}

function isTeamHookCommand(command) {
  const cmd = String(command || '');
  return cmd.includes('tokenprof/bin/tokenprof.js') || cmd.includes('tokenprof-hook.js') || cmd.includes('tokenprof-hook.cjs');
}

function legacyTeamHookPaths(workspaceRoot) {
  return LEGACY_TEAM_HOOK_FILES.map((rel) => path.join(workspaceRoot, rel));
}

function removeLegacyTeamHooks(workspaceRoot) {
  const removed = [];
  for (const file of legacyTeamHookPaths(workspaceRoot)) {
    if (!fs.existsSync(file)) continue;
    fs.unlinkSync(file);
    removed.push(file);
  }
  return removed;
}

function teamHookPath(workspaceRoot) {
  return path.join(workspaceRoot, '.cursor', 'tokenprof-hook.js');
}

function writeTeamHook() {
  // 2.1.2 does not commit a wrapper file. Kept so older callers do not write one.
  return null;
}

function removeTeamHook(workspaceRoot) {
  const removed = removeLegacyTeamHooks(workspaceRoot);
  return { file: teamHookPath(workspaceRoot), removed: removed.length > 0, files: removed };
}

module.exports = {
  TEAM_HOOK_EVAL,
  LEGACY_TEAM_HOOK_FILES,
  teamHookCommand,
  isTeamHookCommand,
  legacyTeamHookPaths,
  removeLegacyTeamHooks,
  teamHookPath,
  writeTeamHook,
  removeTeamHook,
};
