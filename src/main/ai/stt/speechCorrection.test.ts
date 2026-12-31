/** @vitest-environment node */
import { describe, expect, it } from 'vitest'
import { createSpeechCorrector } from './speechCorrection'
import { UNREAL_TERMS } from './unrealTerms'

const unreal = createSpeechCorrector(UNREAL_TERMS)

describe('预置的虚幻术语', () => {
  // 左边都是 SenseVoice 实际给出来的
  it.each([
    [
      '帮我给角色加一个niagra粒子特效，然后把tatic mesh的碰撞改成block all。',
      '帮我给角色加一个Niagara粒子特效，然后把Static Mesh的碰撞改成block all。'
    ],
    ['检查一下n night和lumen有没有开启。', '检查一下Nanite和Lumen有没有开启。'],
    ['把这个event begingin play改一下', '把这个Event BeginPlay改一下'],
    ['把这个even beginginplay改一下', '把这个Event BeginPlay改一下'],
    ['打开sequencecer', '打开sequencer'],
    ['把这个you objectject改一下', '把这个UObject改一下'],
    ['用C加加写', '用C++写'],
    ['用C plus plus写', '用C++写'],
    ['新建一个datatable', '新建一个Data Table'],
    ['把me humanman导进来', '把MetaHuman导进来'],
    ['把metter humanman导进来', '把MetaHuman导进来'],
    ['打开re tracing', '打开Ray Tracing'],
    ['热虫再之后蓝图没更新', '热重载之后蓝图没更新'],
    ['打开篮图，这个兰图没更新', '打开蓝图，这个蓝图没更新']
  ])('%s', (heard, expected) => {
    expect(unreal(heard)).toBe(expected)
  })

  it.each([
    '统计一下行为数据',
    'if you object to this, keep singing about bananas, retracing the first paragraph',
    'Widget 放左边，actor 放右边',
    '把这个文件夹清空',
    '找一张荷兰图书馆和芬兰图片',
    '换掉投篮图标',
    "We're tracing a line",
    'should it act or wait',
    'we stay three nights',
    'the lamp casts two shadows',
    ''
  ])('正常的话一个字不动：%s', (text) => {
    expect(unreal(text)).toBe(text)
  })

  it('改过的再改一遍不会变：中间结果和终稿走的是同一套', () => {
    for (const { term, heard } of UNREAL_TERMS) {
      for (const form of [term, ...heard]) expect(unreal(unreal(form))).toBe(unreal(form))
      expect(unreal(term)).toBe(term)
    }
  })
})

describe('createSpeechCorrector', () => {
  it('英文按整词，中文按字，长的优先', () => {
    const correct = createSpeechCorrector([
      { term: 'BP_Door', heard: ['门蓝图', '大门蓝图'] },
      { term: 'Rig', heard: [] }
    ])
    expect(correct('打开大门蓝图，再打开门蓝图')).toBe('打开BP_Door，再打开BP_Door')
    expect(correct('rig trigger rigid')).toBe('Rig trigger rigid')
  })

  it('换出来的字不会接着被别的词条换掉', () => {
    const correct = createSpeechCorrector([
      { term: '乙', heard: ['甲'] },
      { term: '丙', heard: ['乙'] }
    ])
    expect(correct('甲乙')).toBe('乙丙')
  })

  it('用户加的盖过预置的', () => {
    const correct = createSpeechCorrector([...UNREAL_TERMS, { term: 'AGRA', heard: ['agra'] }])
    expect(correct('agra')).toBe('AGRA')
  })

  it('空词表原样返回，特殊字符不当正则', () => {
    expect(createSpeechCorrector([])('随便说')).toBe('随便说')
    expect(createSpeechCorrector([{ term: '$&(.*)', heard: ['点星'] }])('说点星吧')).toBe(
      '说$&(.*)吧'
    )
  })
})
