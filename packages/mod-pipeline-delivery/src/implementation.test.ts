import{execFileSync}from'node:child_process';import{mkdtempSync,writeFileSync}from'node:fs';import{tmpdir}from'node:os';import{join}from'node:path';import{describe,expect,it,vi}from'vitest';import type{Json,ModServices}from'@kernlang/agon-mod-api';import{runDeliveryPipeline}from'./implementation.js';
function repo(){const cwd=mkdtempSync(join(tmpdir(),'agon-pipe-d-'));execFileSync('git',['init'],{cwd});execFileSync('git',['config','user.email','p@example.invalid'],{cwd});execFileSync('git',['config','user.name','P'],{cwd});writeFileSync(join(cwd,'a.ts'),'export const a=1;\n');execFileSync('git',['add','.'],{cwd});execFileSync('git',['commit','-m','base'],{cwd});return cwd;}
describe('physical delivery pipeline',()=>{it('closes the loop only after independent machine-readable review',async()=>{const cwd=repo();const dispatch=vi.fn(async(id:string,_prompt:string,context:any,options:any)=>{if(options.mode==='agent'){writeFileSync(join(context.cwd,'a.ts'),'export const a=2;\n');return{id,exitCode:0,stdout:'built',stderr:'',timedOut:false};}return{id,exitCode:0,stdout:'<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```',stderr:'',timedOut:false};});const services={identity:{id:'agon.pipeline-delivery',version:'1',contentHash:`sha256:${'a'.repeat(64)}`},source:'bundled',logger:{debug:vi.fn(),info:vi.fn(),warn:vi.fn()},receipts:{record:vi.fn(async()=>'pipe-r')},permissions:{check:vi.fn()},state:{read:vi.fn(),write:vi.fn()},engines:{listActive:vi.fn(async()=>['builder','reviewer']),dispatch}}as unknown as ModServices;const out=await runDeliveryPipeline({task:'change a',engine:'builder',reviewEngines:'reviewer'}, {invocationId:'d',cwd,platform:'darwin-arm64',signal:new AbortController().signal,config:{}},services);expect(out.exitCode).toBe(0);expect((out.result as any).status).toBe('completed');expect(dispatch.mock.calls.map(c=>c[3].mode)).toEqual(['agent','review']);});
  const run = async (active: string[], input: Record<string, Json>, spec?: string) => {
    const cwd = repo();
    if (spec) writeFileSync(join(cwd, '.spec'), spec);
    const asked: string[] = [];
    const dispatch = vi.fn(async (id: string, _prompt: string, context: { cwd: string }, options: { mode: string }) => {
      asked.push(`${options.mode}:${id}`);
      if (options.mode === 'agent') writeFileSync(join(context.cwd, 'a.ts'), 'export const a=2;\n');
      return { id, exitCode: 0, stdout: options.mode === 'agent' ? 'built' : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const services = { logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, receipts: { record: vi.fn(async () => 'r') },
      engines: { listActive: async () => active, describe: async (ids: string[]) => ids.map(id => ({ id, binary: id === 'twin' ? 'builder' : id, backend: 'cli' })), dispatch } } as unknown as ModServices;
    const out = await runDeliveryPipeline({ task: 'change a', ...input }, { invocationId: 'd', cwd, platform: 'darwin-arm64', signal: new AbortController().signal, config: {} }, services);
    return { exitCode: out.exitCode, failure: out.failure, asked: asked.sort() };
  };

  it.each<[Record<string, Json>, string[], number, string[]]>([
    [{}, ['builder', 'reviewer'], 0, ['agent:builder', 'review:builder', 'review:reviewer']],
    [{ engine: ' ', engines: '', reviewEngines: '' }, ['builder', 'reviewer'], 0, ['agent:builder', 'review:builder', 'review:reviewer']],
    [{ engines: ['reviewer'] }, ['builder', 'other', 'reviewer'], 0, ['agent:builder', 'review:reviewer']],
    [{ maxIterations: '1' }, ['builder'], 1, ['agent:builder']],
  ])('builds but never reviews, or only the builder reviews its own work (%j, %j)', async (input, active, exitCode, asked) => {
    expect(await run(active, input)).toMatchObject({ exitCode, asked });
  });

  it.each<[string, Record<string, Json>]>([
    ['agon: off', {}], ['agon: restricted\nagon_engines: builder', {}], ['agon: restricted\nagon_engines: builder, reviewer', { reviewEngines: ['closed'] }],
    ['agon: restricted\nagon_engines: builder, reviewer', { engine: 'closed' }],
    ['agon: restricted\nagon_engines: builder, twin', {}],
  ])('builds, or asks to be retried, although the repository refuses the run: %j %j', async (spec, input) => {
    expect(await run(['closed', 'builder', 'twin', 'reviewer'], input, spec)).toEqual({ exitCode: 1, asked: [], failure: expect.objectContaining({ retryable: false }) });
    expect((await run(['closed', 'builder', 'reviewer'], {}, 'agon: restricted\nagon_engines: builder, reviewer')).asked).toEqual(['agent:builder', 'review:builder', 'review:reviewer']);
  });
});
