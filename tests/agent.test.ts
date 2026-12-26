import type { SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrainApi, BrainEvent, BrainId, BrainRunner, BrainTurn, ChadEvent, Module, ModuleContext } from '../core/contract';
import { createAgentModule } from '../electron/agent';

// Install scripts via the real downloader and execute with Node even on Windows.
vi.mock('../electron/agent/releases', () => ({
  release: (id: string) => ({ version: '1', files: [`${id}.cjs`, ...(id === 'chatgpt' ? ['helper.cjs'] : [])].map(file => ({
    file, url: `https://test.invalid/${file}`, sha256: createHash('sha256').update(fake).digest('hex') })) }),
}));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (file: string, args: string[], options: SpawnOptions) =>
    file.endsWith('.cjs') ? actual.spawn(process.execPath, [file, ...args], options) : actual.spawn(file, args, options) };
});

const fake = String.raw`
const fs = require('node:fs'), assert = require('node:assert/strict');
const args = process.argv.slice(2), env = process.env, codex = args[0] === 'app-server';
const send = obj => process.stdout.write(JSON.stringify(obj) + '\r\n');
const flag = key => args[args.indexOf(key) + 1];
const account = () => fs.existsSync('signed-in');
const change = yes => yes ? fs.writeFileSync('signed-in','1') : fs.rmSync('signed-in',{force:true});
assert(!env.OPENAI_API_KEY && !env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN);
assert(!args.join(' ').includes('private-token') && !args.join(' ').includes('private brief'));
assert.equal(fs.realpathSync(process.cwd()), fs.realpathSync(require('node:path').join(codex ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR, 'work')));
if(args[0] === 'auth') {
  if(args[1] === 'status') send({loggedIn:account(),email:account()?'friend@example.org':undefined});
  if(args[1] === 'logout') change(false);
  if(args[1] === 'login') { assert(args.includes('--claudeai')); change(true); }
  process.exitCode = args[1] === 'status' && !account() ? 1 : 0;
  return;
}
let threadId = 'new', turnId = 'turn';
const notify = (method, params) => send({method,params:{threadId,turnId,...params}});
const finish = error => notify('turn/completed',{turn:{id:turnId,status:error?'failed':'completed',error}});
require('node:readline').createInterface({input:process.stdin}).on('line',async raw=>{
 const {method,id,params:p,message,request}=JSON.parse(raw);
 const reply = result=>send({id,result});
 let prompt;
 if(codex){
  switch(method){
   case 'initialize': assert(p.capabilities.experimentalApi); return reply({});
   case 'initialized': return;
   case 'account/read': return reply({account:account()?{type:'chatgpt',email:'friend@example.org'}:null});
   case 'account/login/start':
    assert.equal(p.type,'chatgpt');reply({loginId:'login',authUrl:'https://auth.openai.com/oauth/authorize'});
    if(!fs.existsSync('wait')) {change(true);notify('account/login/completed',{success:true,loginId:'login'});} return;
   case 'account/login/cancel':fs.writeFileSync('cancel',p.loginId);return process.exit(0);
   case 'account/logout':change(false);return reply({});
   case 'model/list':return reply({data:[{displayName:'Writer',model:'writer',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:['low','medium','ultra'].map(reasoningEffort=>({reasoningEffort}))}, {model:'hidden',hidden:true}]});
   case 'thread/resume':
   case 'thread/start':
    assert.equal(p.sandbox,'read-only');assert.equal(p.approvalPolicy,'never');assert.equal(p.config.features.shell_tool,false);
    assert.equal(p.baseInstructions,'private brief');assert.equal(p.model,'writer');
    assert.deepEqual(Object.keys(p.config.mcp_servers),['story']);const m=p.config.mcp_servers.story;
    assert.equal(m.default_tools_approval_mode,'approve');assert.equal(env[m.bearer_token_env_var],'private-token');
    assert.equal(m.tool_timeout_sec,720);
    if(method==='thread/resume') threadId=p.threadId;else assert.deepEqual(p.environments,[]);
    if(threadId==='lost')return send({id,error:{message:'no rollout found for thread id lost'}});
    return reply({thread:{id:threadId}});
   case 'turn/interrupt': assert.equal(p.turnId,turnId);fs.writeFileSync('interrupt',p.threadId);return process.exit(0);
   case 'turn/start':
    assert.deepEqual(p.environments,[]);assert.equal(p.threadId,threadId);prompt=p.input[0].text;
    assert.equal(p.effort,prompt==='think'?'low':undefined);
    if(prompt==='image')assert.equal(p.input[1].type,'localImage');
    reply({turn:{id:turnId}});notify('error',{willRetry:true,error:{message:'network'}}); break;
   default:throw Error('unexpected request');
  }
 } else {
  if(request?.subtype==='initialize')return send({type:'control_response',response:{request_id:'models',response:{models:[{value:'default',displayName:'Writer',supportedEffortLevels:['low','max']}]}}});
  assert(args.includes('--restricted') && args.includes('--strict-mcp-config') && args.includes('--include-partial-messages'));
  assert.equal(flag('--tools'),'WebSearch');assert.equal(flag('--permission-prompts'),'none');assert.equal(flag('--permission-mode'),'dontAsk');
  assert.equal(flag('--allowedTools'),'WebSearch,mcp__story__*');assert.equal(flag('--model'),'writer');
  assert.equal(fs.readFileSync(flag('--system-prompt-file'),'utf8'),'private brief');
  const story=JSON.parse(flag('--mcp-config')).mcpServers.story;
  assert.equal(story.headers.Authorization,'Bearer $'+'{CHAD_MCP_TOKEN}');assert.equal(story.timeout,720000);
  assert.equal(env.CHAD_MCP_TOKEN,'private-token');
  threadId=args.includes('--resume') ? flag('--resume') : 'new';
  if(threadId==='lost')return send({type:'result',subtype:'error_during_execution',errors:['No conversation found with session ID: lost']});
  prompt=message.content.at(-1).text;
  assert.equal(args.includes('--effort') && flag('--effort'),prompt==='think'&&'low');
  if(prompt==='image')assert.equal(message.content[0].source.media_type,'image/png');
  send({type:'system',subtype:'init',session_id:threadId,tools:['WebSearch','mcp__story__file_fact'],mcp_servers:[{name:'story',status:'connected'}]});
 }
 if(prompt==='expired')return codex?finish({codexErrorInfo:'unauthorized'}):send({type:'assistant',error:'authentication_failed',message:{content:[]}});
 if(prompt==='limit')return codex?finish({codexErrorInfo:'usageLimitExceeded'}):send({type:'rate_limit_event',rate_limit_info:{status:'rejected'}});
 const stream=event=>send({type:'stream_event',event});
 const item={type:'mcpToolCall',id:'tool',tool:'file_fact'};
 if(codex){notify('item/started',{item});notify('item/completed',{item:{...item,status:'completed'}});}
 else {
  send({type:'assistant',message:{content:[{type:'tool_use',id:'tool',name:'mcp__story__file_fact'}]}});
  send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool'}]}});
  stream({type:'message_start',message:{usage:{input_tokens:10}}});
 }
 const bytes=Buffer.from(JSON.stringify(codex?{method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'msg',delta:'café'}}:
  {type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'café'}}})+'\r\n');
 const split=bytes.indexOf('é')+1;
 const written=Promise.withResolvers();
 process.stdout.write(bytes.subarray(0,split),written.resolve);await written.promise;process.stdout.write(bytes.subarray(split));
 if(prompt==='stop'){new (require('node:worker_threads').MessageChannel)().port1.on('message',()=>{});return;}
 if(prompt==='crash'){process.stderr.write('private-token');process.exitCode=7;process.stdin.destroy();return;}
 if(codex){
  notify('item/completed',{item:{id:'msg',type:'agentMessage',text:'café'}});
  notify('item/completed',{item:{type:'contextCompaction'}});notify('thread/compacted',{});
  notify('thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:20},total:{totalTokens:1000},modelContextWindow:100}});finish();
 }else{
  send({type:'assistant',message:{model:'writer',usage:{input_tokens:10,cache_read_input_tokens:4,cache_creation_input_tokens:3},content:[{type:'text',text:'café'}]}});
  stream({type:'message_delta',usage:{output_tokens:3}});send({type:'system',subtype:'compact_boundary'});
  send({type:'result',subtype:'success',result:'café',usage:{input_tokens:1000},modelUsage:{writer:{contextWindow:100}}});
 }
});`;

let dataDir: string, agent: Module<BrainApi> & { runner: BrainRunner };
const events: ChadEvent[] = [];
const openExternal = vi.fn(async (_url: string) => {});
const compressed = zstdCompressSync(Buffer.from(fake));
const download = vi.fn(async () => new Response(compressed, { headers: { 'Content-Length': String(compressed.length) } }));

beforeEach(async () => {
  vi.stubGlobal('fetch', download);
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) vi.stubEnv(key, 'not-for-children');
  dataDir = await mkdtemp(path.join(tmpdir(), 'chad agent '));
  events.length = 0;
  agent = createAgentModule({ dataDir, emit: (e: ChadEvent) => events.push(e), openExternal } as unknown as ModuleContext);
});

afterEach(async () => {
  await agent.dispose();
  await rm(dataDir, { recursive: true, force: true });
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks();
});

function turn(brain: BrainId, prompt: string, threadId: string | null = null): BrainTurn {
  return { brain, prompt, threadId, instructions: 'private brief', model: 'writer', images: [],
    mcp: { url: 'http://127.0.0.1:4381/mcp', token: 'private-token' }, signal: new AbortController().signal };
}

async function collect(input: BrainTurn) {
  const events: BrainEvent[] = [];
  for await (const e of agent.runner.run(input)) events.push(e);
  return events;
}

it('does not run a PATH copy or publish an invalid download; shares concurrent installs and detects tampering', async () => {
  expect(await agent.api.brainStatus()).toEqual(['chatgpt', 'claude'].map(id => ({ id, installed: false, signedIn: false })));
  download.mockResolvedValueOnce(new Response(zstdCompressSync(Buffer.from('wrong'))));
  await expect(agent.api.installBrain('chatgpt')).rejects.toThrow(/install/);
  expect(await readdir(path.join(dataDir, 'bin'))).toEqual([]);
  await Promise.all([agent.api.installBrain('chatgpt'), agent.api.installBrain('chatgpt')]);
  expect(download).toHaveBeenCalledTimes(3); // the bad one, then the CLI and its helper once each
  expect(events.at(-1)).toMatchObject({ type: 'install', target: 'chatgpt', progress: 1 });
  // An install from before the helper existed repairs itself instead of asking to set up again.
  await rm(path.join(dataDir, 'bin', 'helper.cjs'));
  expect((await agent.api.brainStatus())[0].installed).toBe(true);
  expect(await readdir(path.join(dataDir, 'bin'))).toContain('helper.cjs');
  await writeFile(path.join(dataDir, 'bin', 'chatgpt.cjs'), 'changed');
  expect((await agent.api.brainStatus())[0].installed).toBe(false);
});

it('cancels the active ChatGPT browser flow through app-server', async () => {
  await agent.api.installBrain('chatgpt');
  const dir = path.join(dataDir, 'codex', 'work');
  await writeFile(path.join(dir, 'wait'), '');
  const { promise, resolve } = Promise.withResolvers<void>();
  openExternal.mockImplementationOnce(async () => resolve());
  const login = expect(agent.api.signInBrain('chatgpt')).rejects.toThrow(/cancelled/);
  await promise;
  await agent.api.cancelSignIn('chatgpt');
  await login;
  expect(await readFile(path.join(dir, 'cancel'), 'utf8')).toBe('login');
});

describe.each(['chatgpt', 'claude'] as const)('%s', brain => {
  beforeEach(async () => { await agent.api.installBrain(brain); });

  it('uses the CLI for account state and model discovery', async () => {
    expect(await agent.api.signInBrain(brain)).toMatchObject({ signedIn: true, account: 'friend@example.org' });
    if (brain === 'chatgpt') expect(openExternal).toHaveBeenCalledWith('https://auth.openai.com/oauth/authorize');
    expect(await agent.api.brainModels(brain)).toEqual([brain === 'chatgpt'
      ? { brain, id: 'writer', label: 'Writer', isDefault: true, efforts: ['low', 'medium'], defaultEffort: 'medium' }
      : { brain, id: 'default', label: 'Writer', isDefault: true, efforts: ['low', 'max'] }]);
    expect(await agent.api.signOutBrain(brain)).toMatchObject({ signedIn: false });
  });

  it('passes the chosen thinking level', async () => {
    expect((await collect({ ...turn(brain, 'think'), effort: 'low' })).at(-1)).toEqual({ type: 'done' });
  });

  it('streams split UTF-8, activity, compaction and current usage once; resumes with an image', async () => {
    const reply = await collect(turn(brain, 'hello'));
    expect(reply).toEqual([
      { type: 'thread', threadId: 'new' },
      { type: 'activity', id: 'tool', status: 'running', label: 'Updating your story' },
      { type: 'activity', id: 'tool', status: 'done', label: 'Updating your story' },
      { type: 'delta', text: 'café' }, { type: 'compacted' },
      { type: 'usage', contextTokens: 20, contextWindow: 100 }, { type: 'done' },
    ]);
    const image = path.join(dataDir, 'art.png');
    await writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=', 'base64'));
    const again = await collect({ ...turn(brain, 'image', 'saved'), images: [image] });
    expect(again).toEqual([{ type: 'thread', threadId: 'saved' }, ...reply.slice(1)]);
    expect((await readdir(dataDir)).some(f => f.startsWith('instructions-'))).toBe(false);
  });

  it('distinguishes lost history, expired sign-in, quota and a mid-answer crash without leaking diagnostics', async () => {
    expect(await collect(turn(brain, 'hello', 'lost'))).toEqual([{ type: 'thread-lost' }]);
    for (const [prompt, kind] of [['expired', 'auth'], ['limit', 'limit'], ['crash', 'other']]) {
      const result = await collect(turn(brain, prompt));
      expect(result.at(-1)).toMatchObject({ type: 'error', kind });
      expect(result.slice(0, -1).every(e => !['thread-lost', 'done', 'error'].includes(e.type))).toBe(true);
      if (prompt === 'crash') expect(result.at(-2)).toEqual({ type: 'delta', text: 'café' });
      expect(JSON.stringify(result)).not.toContain('private-token');
    }
  });

  it('stops during a live stream and before launch with exactly one terminal event', async () => {
    const stop = new AbortController();
    const input = { ...turn(brain, 'stop'), signal: stop.signal };
    const result: BrainEvent[] = [];
    for await (const event of agent.runner.run(input)) {
      result.push(event);
      if (event.type === 'delta') stop.abort();
    }
    expect(result.slice(-2)).toEqual([{ type: 'delta', text: 'café' }, { type: 'done' }]);
    if (brain === 'chatgpt') expect(await readFile(path.join(dataDir, 'codex', 'work', 'interrupt'), 'utf8')).toBe('new');
    expect(await collect(input)).toEqual([{ type: 'done' }]);
  });
});
