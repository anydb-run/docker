// Generic host OS locale detection and reusable locale matchers.

import { CMD_CODE, CMD_OUT, cmdCapture } from './cmd.js'

export const BASE_LANG_MAP = new Map([
    ['cs', 'cs'],
    ['de', 'de'],
    ['en', 'en'],
    ['es', 'es'],
    ['fr', 'fr'],
    ['id', 'id'],
    ['it', 'it'],
    ['ja', 'ja'],
    ['ko', 'ko'],
    ['pl', 'pl'],
    ['pt', 'pt_BR'],
    ['ru', 'ru'],
    ['sv', 'sv']
  ])

const TRADITIONAL_ZH_SET = new Set(['zh-tw', 'zh-hk', 'zh-mo']),
  ENV_KEY_LI = ['LC_ALL', 'LC_MESSAGES', 'LANG', 'LANGUAGE']

export const hostLangLi = () => {
    const lang_li = []
    if (process.platform === 'darwin') {
      const res = cmdCapture(['defaults', 'read', '-g', 'AppleLanguages'])
      if (res[CMD_CODE] === 0) {
        for (const match of res[CMD_OUT].matchAll(/"([^"]+)"/g)) {
          lang_li.push(match[1])
        }
      }
    }
    for (const key of ENV_KEY_LI) {
      const val = process.env[key]
      if (!val) continue
      for (const part of val.split(':')) {
        const cleaned = part.split('.')[0].split('@')[0].trim()
        if (cleaned && cleaned !== 'C' && cleaned !== 'POSIX') {
          lang_li.push(cleaned)
        }
      }
    }
    return lang_li
  },
  localeMatch = (lang_li, zh_pair, base_map = BASE_LANG_MAP, fallback = 'en') => {
    for (const raw of lang_li) {
      const norm = raw.toLowerCase().replaceAll('_', '-')
      if (
        TRADITIONAL_ZH_SET.has(norm) ||
        norm === 'zh-hant' ||
        norm.startsWith('zh-hant-')
      ) {
        return zh_pair[1]
      }
      if (norm === 'zh' || norm.startsWith('zh-')) {
        return zh_pair[0]
      }
      const mapped = base_map.get(norm.split('-')[0])
      if (mapped) return mapped
    }
    return fallback
  },
  langResolveMapped = (override, zh_pair, base_map = BASE_LANG_MAP) => {
    const trimmed = override.trim()
    if (trimmed) {
      return localeMatch([trimmed], zh_pair, base_map, '') || trimmed
    }
    return localeMatch(hostLangLi(), zh_pair, base_map, 'en')
  },
  langResolveSet = (override, supported_set, fallback = 'en') => {
    const trimmed = override.trim(),
      candidate_li = trimmed ? [trimmed] : hostLangLi()
    for (const raw of candidate_li) {
      const base = raw.toLowerCase().replaceAll('_', '-').split('-')[0]
      if (supported_set.has(base)) return base
    }
    return fallback
  }
