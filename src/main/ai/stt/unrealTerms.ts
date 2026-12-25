import type { SpeechTerm } from '../../../shared/speechTerms'

/**
 * 预置的虚幻引擎术语，和语音识别会把它们听成什么。
 *
 * 听错的写法是拿 SenseVoice 实测出来的（三种嗓音念 60 个术语），不是猜的。收录的标准只有一条：
 * **平常说话不会出现**。Fab 会被听成 f、Pawn 会被听成 pom、「行为树」会被听成「行为数」，
 * 都没收 —— 收了会改坏正常的话（「行为数据」）。GAS 和 gas 同理。
 *
 * 全小写的（`widget`）是普通英文单词：只改听错的，不动大小写。
 */
const TERMS: ReadonlyArray<[term: string, ...heard: string[]]> = [
  ['Niagara', 'niagra', 'nagara', 'agara', 'agra'],
  ['Nanite', 'n night', 'nano night', 'nonite'],
  ['Lumen', 'lummen', 'luman'],
  ['MetaHuman', 'medga human', 'med human', 'metter human', 'metter humanman', 'me humanman'],
  ['MetaSound', 'med sound', 'medund', 'meazund', 'meund'],
  ['Blueprint', 'fluueprint', 'flueprint', 'blprint'],
  ['Static Mesh', 'static match', 'static matchsh', 'tatic mesh', 'atic mesh', 'tatic measure'],
  ['Skeletal Mesh'],
  ['Event Tick', 'even tick', 'even vantic', 'evenvantic'],
  ['Event BeginPlay', 'even begin play', 'even begingin play', 'even beginginplay'],
  ['BeginPlay'],
  ['GameMode'],
  ['GameInstance', 'ga instance'],
  ['PlayerController', 'player controllert'],
  ['Control Rig', 'control rick', 'conttrol rig', 'conttrol rick', 'controrl rig'],
  ['IK Rig', 'ik rick'],
  ['Behavior Tree', 'behavi tree'],
  ['State Tree', 'sstate tree', 'stay tree', 'stay three'],
  ['Quixel', 'quick seal', 'quickce', 'quickse'],
  ['Megascans', 'mega scans', 'mag scans', 'megakins'],
  ['World Partition'],
  ['Data Layer', 'da layer'],
  ['Data Table', 'dtable'],
  ['Data Asset', 'da asset'],
  ['Level Streaming'],
  ['Material Instance', 'material intance', 'materialinance'],
  ['Anim Montage', 'an montage'],
  ['Blend Space', 'bld space'],
  ['Enhanced Input', 'enhancedin', 'inhancedin'],
  ['Gameplay Ability System', 'gaplay ability system', 'gainplayability system'],
  ['Gameplay Tag', 'gaplay tag', 'gplay tag'],
  ['Cast To', 'casts two', 'cast2'],
  ['Line Trace'],
  ['Live Coding'],
  ['Content Browser'],
  ['Virtual Shadow Map', 'virtual shadowd map'],
  ['Ray Tracing', 're tracing', 'rerecing'],
  ['Path Tracer', 'peth tracer'],
  ['Root Motion', 'rood motion'],
  ['Render Target'],
  ['UObject', 'you objectject'],
  ['UE5', 'ue five'],
  ['Unreal Engine'],
  ['C++', 'c plus plus', 'c加加'],
  ['widget', 'wiget', 'wiidget'],
  ['actor', 'actctor'],
  ['blackboard', 'flackboard', 'blboard'],
  ['collision', 'colion', 'colition', 'colliion'],
  ['sequencer', 'sencer'],
  ['蓝图', '篮图', '兰图'],
  ['材质实例', '材质实力'],
  ['法线贴图', '发线贴图'],
  ['逆向运动学', '逆向运动血'],
  ['热重载', '热虫载', '热虫再', '热虫在']
]

export const UNREAL_TERMS: readonly SpeechTerm[] = TERMS.map(([term, ...heard]) => ({
  term,
  heard
}))
