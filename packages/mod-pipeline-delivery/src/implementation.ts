export const PIPELINE_DELIVERY_WORKFLOW = Object.freeze({
  id: 'agon.workflow.pipeline-delivery.v1',
  compatibilityAliases: Object.freeze(['tui:/pipeline', 'cesar:pipeline']),
  stages: Object.freeze(['build', 'review', 'fix']),
});

import type{AgonModFactory,CommandResult,Dispose,InvocationContext,Json,ModServices,Registrar}from'@kernlang/agon-mod-api';import{runAgentTask}from'@kernlang/agon-mod-agent';import{independentReviewRefusal,runReview}from'@kernlang/agon-mod-review';
import { describeLimits, guardEngines, refusedBy, repositoryEngineLimits, type EngineLimit } from '@kernlang/agon-support-verification';
const schema=Object.freeze({type:'object',additionalProperties:true,properties:{task:{type:'string'},engine:{type:'string'},engines:{type:'string'},reviewEngines:{type:'string'},timeout:{type:'string'},maxIterations:{type:'string',default:'2'},_:{type:'array',items:{type:'string'}}}})as Readonly<Record<string,Json>>;const text=(v:Json|undefined)=>typeof v==='string'?v.trim():'';
const cesarSchema=Object.freeze({type:'object',additionalProperties:false,required:['task'],properties:{task:{type:'string',minLength:1},fitnessCmd:{type:'string'},engines:{type:'array',items:{type:'string',minLength:1}}}})as Readonly<Record<string,Json>>;
const workflowMetadata=Object.freeze({workflow:{id:'agon.build-review-fix',version:'v1',alias:'agon.build-review-fix@v1',phases:['build','review','fix'],conformance:'core-workflow-registry'}}) as Json;
const FITNESS_PATTERN=/\b(?:test with|test:|--test|fitness:)\s+(.+)/i;
export function parseDeliveryPipelineIntent(value:string):Record<string,Json>|undefined{const match=value.match(/^\/(?:pipeline|pipe)(?:\s+([\s\S]*))?$/i);if(!match)return undefined;const rest=(match[1]??'').trim();const fitness=FITNESS_PATTERN.exec(rest);const fitnessCmd=fitness?fitness[1].trim():null;return{task:fitness?rest.replace(FITNESS_PATTERN,'').trim():rest,fitnessCmd};}
const names = (value: Json | undefined): string => Array.isArray(value) ? value.map(text).filter(Boolean).join(',') : text(value);

interface Roster { readonly builder: string; readonly reviewers: string }

/** Says why the repository does not let this run send its code, or nothing when it does. */
async function policyRefusal(roster: Roster, limits: readonly EngineLimit[], context: InvocationContext, services: ModServices): Promise<string> {
  const resolved = async (ids: string): Promise<readonly string[]> => ids ? await services.engines.resolveRequested?.(ids.split(','), context) ?? ids.split(',') : [];
  const named = [...await resolved(roster.builder), ...await resolved(roster.reviewers)].filter((id) => refusedBy(limits, id));
  if (named.length > 0) return `${named.join(', ')} may not see this code, because ${describeLimits(limits)}`;
  const allowed = (await services.engines.listActive?.(context) ?? []).filter((id) => !refusedBy(limits, id));
  const [builder = allowed[0]] = await resolved(roster.builder);
  if (roster.reviewers) return '';
  if (!builder || !allowed.some((id) => id !== builder)) return `no engine is left to review the work of ${builder ?? 'the builder'}, because ${describeLimits(limits)}`;
  return await independentReviewRefusal(builder, context, services, limits) ?? '';
}

/** The builder also reads the code, so one that nobody named is taken from the engines that the repository allows. */
async function admit(roster: Roster, context: InvocationContext, services: ModServices): Promise<ModServices | string> {
  try {
    const limits = repositoryEngineLimits(context.cwd);
    if (limits.length === 0) return services;
    const refusal = await policyRefusal(roster, limits, context, services);
    if (refusal) return refusal;
    const engines = guardEngines(services.engines, limits);
    return { ...services, engines: { ...engines, listActive: async (invocation) => (await services.engines.listActive?.(invocation) ?? []).filter((id) => !refusedBy(limits, id)) } };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function runDeliveryPipeline(raw: Json, context: InvocationContext, services: ModServices): Promise<CommandResult> {
  const input = raw as Record<string, Json>;
  const task = text(input.task) || (Array.isArray(input._) ? input._.map(String).join(' ').trim() : '');
  if (!task) return { exitCode: 1, stderr: 'Delivery pipeline requires a task.\n' };
  const max = Math.max(1, Math.min(10, Number.parseInt(text(input.maxIterations) || '2', 10) || 2));
  const roster = { builder: text(input.engine), reviewers: names(input.reviewEngines) || names(input.engines) };
  const iterations: any[] = [];
  const refused = (reason: string): CommandResult => ({
    exitCode: 1, stderr: `Delivery pipeline refused by the repository settings: ${reason}\n`,
    ...(iterations.length > 0 ? { result: { task, status: 'refused', iterations } as unknown as Json } : {}),
    failure: { code: 'PIPELINE_REFUSED', message: 'The repository settings do not allow this run', retryable: false },
  });
  for (let iteration = 1; iteration <= max; iteration++) {
    const admitted = await admit(roster, context, services);
    if (typeof admitted === 'string') return refused(admitted);
    const prior = iterations.at(-1)?.review?.result;
    const feedback = prior ? `\n\nPRIOR REVIEW:\n${JSON.stringify(prior)}` : '';
    const built = await runAgentTask({ task: `${task}${feedback}`, engine: roster.builder, timeout: input.timeout ?? '600' }, context, admitted, 'agent');
    const [run] = (built.result as { runs?: { engineId?: string }[] } | undefined)?.runs ?? [];
    const author = roster.builder || run?.engineId;
    const review = await runReview({
      target: 'uncommitted', ...(roster.reviewers ? { engines: roster.reviewers } : {}), risk: 'high', timeout: input.timeout ?? '420',
      ...(author ? { 'primary-engine': author } : {}),
    }, context, services);
    iterations.push({ iteration, build: { exitCode: built.exitCode, result: built.result ?? null }, review: { exitCode: review.exitCode, result: review.result ?? null } });
    if (built.exitCode !== 0) break;
    if (review.exitCode === 0) {
      const result = { task, status: 'completed', iterations };
      const receiptId = await services.receipts.record('pipeline-delivery', result as unknown as Json);
      return { exitCode: 0, stdout: `${JSON.stringify({ ...result, receiptId }, null, 2)}\n`, result: { ...result, receiptId } as unknown as Json };
    }
  }
  const after = await admit(roster, context, services);
  if (typeof after === 'string') return refused(after);
  const result = { task, status: 'exhausted', iterations };
  const receiptId = await services.receipts.record('pipeline-delivery', result as unknown as Json);
  return {
    exitCode: 1, stderr: `Delivery pipeline exhausted ${max} iteration(s). Receipt: ${receiptId}\n`, result: { ...result, receiptId } as unknown as Json,
    failure: { code: 'PIPELINE_EXHAUSTED', message: 'Independent review did not pass before the iteration limit', retryable: true },
  };
}

export const createMod:AgonModFactory=services=>Object.freeze({apiVersion:'1'as const,async activate(registrar:Registrar):Promise<Dispose>{const d:Dispose[]=[];const command={description:'Closed-loop agent build → independent review → repair',inputSchema:schema,run:(input:Json,context:InvocationContext)=>runDeliveryPipeline(input,context,services)};d.push(registrar.intent({id:'intentVariants:0045',description:'Parse pipeline intent',inputSchema:schema,parse:parseDeliveryPipelineIntent,run:command.run}));for(const id of['builtinCommandMetadata:0034','tuiSlashCommands:0050'])d.push(registrar.command('tui',{id,...command}));for(const id of['cesarRoutes:0036','cesarRoutes:0037'])d.push(registrar.planStep({id,inputSchema:schema,resultSchema:schema,risk:'workspace-write',run:(input,context)=>runDeliveryPipeline(input,context,services)}));d.push(registrar.tool('cesar',{id:'cesarTools:0016',description:'Hand this task to the build-review-fix Pipeline',inputSchema:cesarSchema,effect:'process',metadata:workflowMetadata,run:async()=> 'Delegation accepted — end your turn now so the run can start.'}));return async()=>{for(const x of[...d].reverse())await x();};}});export default createMod;
