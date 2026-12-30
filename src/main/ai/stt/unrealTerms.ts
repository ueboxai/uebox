import type { SpeechTerm } from '../../../shared/speechTerms'

/** 「兰」「篮」结尾的常用词，理由见下面 TERMS 的说明 */
const ORDINARY_WORDS =
  '荷兰 芬兰 波兰 米兰 乌兰 乌克兰 楼兰 苏格兰 英格兰 爱尔兰 新西兰 伊斯兰 花木兰 玉兰 罗兰 铃兰 君子兰 吊兰 投篮 灌篮 扣篮 花篮 菜篮 果篮 摇篮 吊篮 竹篮'.split(
    ' '
  )

/**
 * 预置的虚幻引擎术语，和语音识别会把它们听成什么。
 *
 * 听错的写法是拿 SenseVoice 实测出来的（三种嗓音念 60 个术语），不是猜的。收录的标准只有一条：
 * **平常说话不会出现**。Fab 会被听成 f、Pawn 会被听成 pom、「行为树」会被听成「行为数」，
 * 都没收 —— 收了会改坏正常的话（「行为数据」）。GAS 和 gas 同理。
 *
 * 「篮图」「兰图」是「蓝图」最常见的错法，不能不收，可「荷兰图书馆」「投篮图标」里也有这两个字。
 * 所以把「兰」「篮」结尾的常用词也列进来：它们先整个对上，后面的「图」就不会被拼过去。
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
  ['State Tree', 'sstate tree', 'stay tree'],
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
  ['Cast To', 'cast2'],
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
  ['热重载', '热虫载', '热虫再', '热虫在'],
  ...ORDINARY_WORDS.map((word): [string] => [word])
]

export const UNREAL_TERMS: readonly SpeechTerm[] = TERMS.map(([term, ...heard]) => ({
  term,
  heard
}))
