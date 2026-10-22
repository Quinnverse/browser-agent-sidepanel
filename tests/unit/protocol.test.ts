import {describe,it,expect} from 'vitest';
import {PlanSchema,StepSchema,VerdictSchema} from '../../src/shared/types';
const target={kind:'link',name:'Array.prototype.map()',exact:true,href:null};
const step={id:'s1',type:'FIND_ELEMENT',label:'查找目标',target,value:null,expectation:'目标唯一'};
describe('结构化动作协议',()=>{
 it('接受白名单结构化动作',()=>expect(StepSchema.parse(step).type).toBe('FIND_ELEMENT'));
 it('拒绝任意JavaScript动作',()=>expect(()=>StepSchema.parse({...step,type:'EXECUTE_JS',value:'alert(1)'})).toThrow());
 it('拒绝额外选择器字段',()=>expect(()=>StepSchema.parse({...step,selector:'button'})).toThrow());
 it('拒绝超长填写内容',()=>expect(()=>StepSchema.parse({...step,type:'FILL_TEXT',value:'x'.repeat(2001)})).toThrow());
 it('拒绝缺少字段的计划',()=>expect(()=>PlanSchema.parse({steps:[step]})).toThrow());
 it('限制最大步骤数',()=>expect(()=>PlanSchema.parse({status:'ready',goal:'test',summary:'test',question:null,steps:Array(13).fill(step),successCriteria:[]})).toThrow());
 it('结果必须有显式真假和证据结构',()=>expect(()=>VerdictSchema.parse({summary:'完成'})).toThrow());
});
