import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import test from 'node:test';
import { isolateHome } from './helpers/isolated-home.mjs'; import { runPrompt } from './helpers/prompt-pty.mjs';
const home=fs.mkdtempSync(path.join(os.tmpdir(),'write-plan-'));isolateHome(home);
const {configManager}=await import('../dist/lib/config.js');
const {safeWriteFile}=await import('../dist/lib/core/safe-write.js');
const {previewWritePlan,commitWritePlan}=await import('../dist/lib/wizard/ui/write-plan.js');
test.after(()=>fs.rmSync(home,{recursive:true,force:true}));
const file=path.join(home,'client/settings.json');
const tool={name:'demo',displayName:'Demo',supportsPreview:true,checkModel:async model=>model==='bad'?'incompatible':undefined,loadConfig:async(key,url,models)=>safeWriteFile(file,JSON.stringify({key,url,model:models.toolModels.demo}))};
const item={tool,main:'good',models:{toolModels:{demo:'good'}},changes:[],connection:{apiKey:'sk-captured',endpoint:'custom',baseUrl:'https://captured.example'}};
test('write-plan preview and rejected validation leave every real file unchanged',async()=>{
 const preview=await previewWritePlan([item]);assert.equal(preview.value[0].status,'success');assert.equal(preview.changes.length,1);assert.deepEqual(fs.readdirSync(home),[]);
 const results=await commitWritePlan([{...item,main:'bad'}]);assert.equal(results[0].status,'failed');assert.deepEqual(fs.readdirSync(home),[]);
});
test('write plan uses captured connection and persists only successful settings',async()=>{
 configManager.saveProfile('active','sk-current','china');configManager.useProfile('active');
 const results=await commitWritePlan([item,{...item,models:{toolModels:{failed:'failed-model'}},tool:{...tool,name:'failed',loadConfig:async()=>{throw Error('credential secret');}}}]);
 assert.deepEqual(results.map(r=>r.status),['success','failed']);assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).key,'sk-captured');
 assert.equal(configManager.getApiKey(),'sk-current');assert.equal(configManager.getActiveProfile(),'active');assert.equal(configManager.getModels().toolModels.demo,'good');assert.equal(configManager.getModels().toolModels.failed,undefined);
});
test('real PTY confirmation cancel leaves helper and clients untouched', {skip:process.platform==='win32'},async()=>{
 const out=await runPrompt(`import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {configManager} from './dist/lib/config.js';import {safeWriteFile} from './dist/lib/core/safe-write.js';import {confirmAndWrite} from './dist/lib/wizard/ui/write-plan.js';const file=path.join(os.homedir(),'client.json');const tool={name:'demo',displayName:'Demo',supportsPreview:true,loadConfig:async()=>safeWriteFile(file,'{"key":"sk-secret"}')};console.log('RESULT',await confirmAndWrite('CONFIRM_READY',[{tool,changes:[],connection:{apiKey:'sk-secret',endpoint:'china',baseUrl:'https://example.com'}}]));console.log('CLIENT',fs.existsSync(file));console.log('SAVED',fs.existsSync(configManager.configFile));`,[['CONFIRM_READY','\x1b']]);assert.match(out,/RESULT.*back/);assert.match(out,/CLIENT.*false/);assert.match(out,/SAVED.*false/);assert.equal(out.includes('sk-secret'),false);
});
test('unsupported preview retains its safe diagnostic and never invokes the writer',async()=>{
 let invoked=false;const unsupported={...tool,name:'unsupported',supportsPreview:false,loadConfig:async()=>{invoked=true}};
 const preview=await previewWritePlan([item,{...item,tool:unsupported}]);assert.equal(preview.value[1].reason,'setup_preview_unsupported');assert.equal(invoked,false);
});
test('completed slot plans can clear one override while retaining another',async()=>{
 configManager.setModels({slotModels:{demo:{review:'old',memory:'keep'}}});
 await commitWritePlan([{...item,models:{toolModels:{demo:'good'},slotModels:{demo:{memory:'keep'}}}}]);
 assert.deepEqual(configManager.getModels().slotModels.demo,{memory:'keep'});
});
test('invalid confirmation stays editable and commits only after a corrected preview', {skip:process.platform==='win32'},async()=>{
 const source=`import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {safeWriteFile,isPreview} from './dist/lib/core/safe-write.js';import {configManager} from './dist/lib/config.js';import {confirmAndWrite} from './dist/lib/wizard/ui/write-plan.js';const file=path.join(os.homedir(),'client.json');let writes=0;const tool={name:'demo',displayName:'Demo',supportsPreview:true,checkModel:async model=>model==='bad'?'incompatible':undefined,loadConfig:async()=>{if(!isPreview())writes++;safeWriteFile(file,'{}')}};const item={tool,main:'bad',changes:[],connection:{apiKey:'sk-fake',endpoint:'china',baseUrl:'https://example.com'}};const results=await confirmAndWrite('EDIT_READY',[item],[],{edit:async plan=>{console.log('BEFORE_EDIT',fs.existsSync(file),fs.existsSync(configManager.configFile));return {...plan,main:'good'};}});console.log('RESULT',JSON.stringify(results.map(r=>r.status)));console.log('WRITES',writes);`;
 const out=await runPrompt(source,[['Esc 返回','\r'],['Esc 返回','\r']]);assert.match(out,/BEFORE_EDIT false false/);assert.match(out,/RESULT.*\["success"\]/);assert.match(out,/WRITES 1/);
});
test('mixed preview failure never reports a completed write', {skip:process.platform==='win32'},async()=>{
 const source=`import {safeWriteFile} from './dist/lib/core/safe-write.js';import {confirmAndWrite} from './dist/lib/wizard/ui/write-plan.js';const connection={apiKey:'sk-fake',endpoint:'china',baseUrl:'https://example.com'};const good={name:'demo',displayName:'Demo',supportsPreview:true,loadConfig:async()=>safeWriteFile(process.env.HOME+'/client.json','{}')};const bad={name:'unsupported',displayName:'Unsupported',loadConfig:async()=>{throw Error('must not run')}};console.log('RESULT',await confirmAndWrite('MIX_READY',[{tool:good,changes:[],connection},{tool:bad,changes:[],connection}]));`;
 const out=await runPrompt(source,[['Esc 返回','\x1b']]);assert.doesNotMatch(out,/已写入 Demo|Configuration written to Demo/);assert.match(out,/RESULT.*back/);
});

test('confirmation without an editor has no inactive tool menu rows',{skip:process.platform==='win32'},async()=>{
 const source=`import {i18n} from './dist/lib/i18n.js';import {isPreview,safeWriteFile} from './dist/lib/core/safe-write.js';import {confirmAndWrite} from './dist/lib/wizard/ui/write-plan.js';i18n.init('en_US');let writes=0;const tool={name:'demo',displayName:'DEMO_ENTRY',supportsPreview:true,loadConfig:async()=>{if(!isPreview())writes++;safeWriteFile(process.env.HOME+'/client.json','{}');}};const results=await confirmAndWrite('NO_EDIT_READY',[{tool,changes:[{label:'Model',after:'new'}],connection:{apiKey:'fake',baseUrl:'https://example.com',endpoint:'china'}}]);console.log('WRITES',writes);`;
 const out=await runPrompt(source,[[/Confirm[\s\S]*?Esc back/,'\r']]);assert.match(out,/WRITES 1/);assert.doesNotMatch(out,/^[ \t]*(?:❯[ \t]*)?DEMO_ENTRY[ \t]*$/m);
});
test('tool names cannot collide with confirmation actions',{skip:process.platform==='win32'},async()=>{
 const source=`import {i18n} from './dist/lib/i18n.js';import {isPreview,safeWriteFile} from './dist/lib/core/safe-write.js';import {confirmAndWrite} from './dist/lib/wizard/ui/write-plan.js';i18n.init('en_US');let writes=0,edits=0;const tool={name:'write',displayName:'write',supportsPreview:true,loadConfig:async()=>{if(!isPreview())writes++;safeWriteFile(process.env.HOME+'/client.json','{}');}};await confirmAndWrite('CONTROL_READY',[{tool,changes:[],connection:{apiKey:'fake',baseUrl:'https://example.com',endpoint:'china'}}],[],{edit:async item=>{edits++;return item;}});console.log('COUNTS',writes,edits);`;
 const out=await runPrompt(source,[[/Confirm[\s\S]*?Esc back/,'\r']]);assert.match(out,/COUNTS 1 0/);
});

test('Codex model switch rechecks before writing and preserves the old setup on either failure', { skip: process.platform === 'win32' }, async () => {
  const source = (failAt) => `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { parse } from 'smol-toml';
    import { CodexTool } from './dist/lib/tools/codex-tool.js';
    import { configManager } from './dist/lib/config.js';
    import { i18n } from './dist/lib/i18n.js';
    import { planForTool } from './dist/lib/wizard/flows/model-pick-flow.js';
    import { confirmAndWrite } from './dist/lib/wizard/ui/write-plan.js';
    const failAt = ${failAt};
    i18n.init('zh_CN');
    const tool = new CodexTool();
    const before = 'openai/gpt-6.2-astra', after = 'openai/gpt-6.3-astra';
    const connection = { endpoint: 'international', apiKey: 'fake-private-token', baseUrl: 'https://api.modelink.ai' };
    let probes = 0;
    globalThis.fetch = async (url, options) => {
      if (!url.endsWith('/responses')) return new Response('{"data":[]}');
      assert.equal(JSON.parse(options.body).model, after);
      if (++probes === failAt) return new Response('private-body fake-private-token', { status: 429 });
      return new Response('event: response.completed\\ndata: {"type":\\ndata: "response.completed","response":{"status":"completed"}}\\n\\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    configManager.setModels({ codexModel: before });
    await tool.loadConfig('old-key', connection.baseUrl, { codexModel: before });
    const item = { ...planForTool(tool, after, {}), connection };
    assert.equal(item.changes.length, 4);
    const snapshot = () => Object.fromEntries(['.codex/config.toml', '.codex/auth.json', '.codex/model-catalogs/qnaigc.json',
      '.coding-helper/config.yaml', '.coding-helper/state.json'].map(file => [file, fs.readFileSync(path.join(process.env.HOME, file), 'utf8')]));
    const original = snapshot();
    const result = await confirmAndWrite('CHECK_CODEX', [item]);
    assert.equal(probes, failAt || 2);
    if (!failAt) {
      assert.equal(result[0].status, 'success');
      const updated = parse(snapshot()['.codex/config.toml']);
      for (const model of [updated.model, updated.review_model, updated.agents.default_subagent_model,
          updated.memories.extract_model, updated.memories.consolidation_model, configManager.getModels().codexModel]) {
        assert.equal(model, after);
      }
      console.log('SWITCHED');
    } else {
      if (failAt === 1) assert.equal(result, 'back');
      else {
        assert.equal(result[0].status, 'failed');
        assert.equal(result[0].reason, 'codex_http_429');
        assert.equal(process.exitCode, 1);
        process.exitCode = 0;
      }
      assert.deepEqual(snapshot(), original);
      console.log('UNCHANGED');
    }
  `;
  for (const failAt of [0, 1, 2]) {
    const output = await runPrompt(source(failAt), [['写入这 1 个工具', failAt === 1 ? '\x1b' : '\r']], 120);
    if (failAt) assert.match(output, /HTTP 429.*配额/);
    assert.match(output, failAt ? /UNCHANGED/ : /SWITCHED/);
    assert.doesNotMatch(output, /private-body|fake-private-token|old-key/);
  }
});
