import{execFileSync}from'node:child_process';import{mkdtempSync,writeFileSync}from'node:fs';import{tmpdir}from'node:os';import{join}from'node:path';import{describe,expect,it,vi}from'vitest';import type{ModServices}from'@kernlang/agon-mod-api';import{runDeliveryPipeline}from'./implementation.js';
function repo(){const cwd=mkdtempSync(join(tmpdir(),'agon-pipe-d-'));execFileSync('git',['init'],{cwd});execFileSync('git',['config','user.email','p@example.invalid'],{cwd});execFileSync('git',['config','user.name','P'],{cwd});writeFileSync(join(cwd,'a.ts'),'export const a=1;\n');execFileSync('git',['add','.'],{cwd});execFileSync('git',['commit','-m','base'],{cwd});return cwd;}
describe('physical delivery pipeline',()=>{it('closes the loop only after independent machine-readable review',async()=>{const cwd=repo();const dispatch=vi.fn(async(id:string,_prompt:string,context:any,options:any)=>{if(options.mode==='agent'){writeFileSync(join(context.cwd,'a.ts'),'export const a=2;\n');return{id,exitCode:0,stdout:'built',stderr:'',timedOut:false};}return{id,exitCode:0,stdout:'<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```',stderr:'',timedOut:false};});const services={identity:{id:'agon.pipeline-delivery',version:'1',contentHash:`sha256:${'a'.repeat(64)}`},source:'bundled',logger:{debug:vi.fn(),info:vi.fn(),warn:vi.fn()},receipts:{record:vi.fn(async()=>'pipe-r')},permissions:{check:vi.fn()},state:{read:vi.fn(),write:vi.fn()},engines:{listActive:vi.fn(async()=>['builder','reviewer']),dispatch}}as unknown as ModServices;const out=await runDeliveryPipeline({task:'change a',engine:'builder',reviewEngines:'reviewer'}, {invocationId:'d',cwd,platform:'darwin-arm64',signal:new AbortController().signal,config:{}},services);expect(out.exitCode).toBe(0);expect((out.result as any).status).toBe('completed');expect(dispatch.mock.calls.map(c=>c[3].mode)).toEqual(['agent','review']);});
  it.each([{}, { engine: ' ', engines: '', reviewEngines: '' }])('builds but never reviews when no engine is named (%j)', async input => {
    const cwd = repo();
    const dispatch = vi.fn(async (id: string, _prompt: string, context: { cwd: string }, options: { mode: string }) => {
      if (options.mode === 'agent') writeFileSync(join(context.cwd, 'a.ts'), 'export const a=2;\n');
      return { id, exitCode: 0, stdout: options.mode === 'agent' ? 'built' : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const services = { logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, receipts: { record: vi.fn(async () => 'r') },
      engines: { listActive: async () => ['builder', 'reviewer'], dispatch } } as unknown as ModServices;
    const out = await runDeliveryPipeline({ task: 'change a', ...input }, { invocationId: 'd', cwd, platform: 'darwin-arm64', signal: new AbortController().signal, config: {} }, services);
    expect(out.exitCode, out.stderr).toBe(0);
    expect(dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review').map(([id]) => id).sort()).toEqual(['builder', 'reviewer']);
  });
});
