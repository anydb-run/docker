// Unified CLI option parser for up.js, dev.js, down.js, and test.js.

export const MODE_UP = 1,
  MODE_DEV = 2,
  MODE_DOWN = 3,
  MODE_TEST = 4,
  ARG_CTX = 0,
  ARG_PULL = 1,
  ARG_OPEN = 2,
  ARG_LANG = 3,
  ARG_CLEAN = 4,
  ARG_ONLY = 5

const helpText = (script, desc, mode) => {
  const opt_li = [
    '  --context <name>    Explicit Docker context name'
  ]
  if (mode === MODE_UP || mode === MODE_DEV) {
    opt_li.unshift('  --pull              Pull latest images before starting')
  }
  if (mode === MODE_DEV) {
    opt_li.push(
      '  --no-open           Do not open web consoles in host browser',
      '  --lang <code>       Override UI language (e.g. zh_Hans_CN, en, ja)'
    )
  }
  if (mode === MODE_DOWN) {
    opt_li.push('  --clean, -v         Remove persisted local ./data directory')
  }
  if (mode === MODE_TEST) {
    opt_li.push('  --only <panel>      Run probes for a single panel id only')
  }
  opt_li.push('  -h, --help          Show help')
  return (
    desc + '\n\nUsage: ./' + script + ' [options]\n\nOptions:\n' + opt_li.join('\n')
  )
}

export const argParse = (arg_li, script, desc, mode) => {
  let ctx = '',
    is_pull = false,
    is_open = true,
    lang = '',
    is_clean = false,
    only = ''

  for (let idx = 0; idx < arg_li.length; ++idx) {
    const arg = arg_li[idx],
      nextVal = () => {
        if (idx + 1 >= arg_li.length) {
          throw new Error('Missing value for option ' + arg)
        }
        return arg_li[++idx]
      }

    if (arg === '-h' || arg === '--help') {
      console.log(helpText(script, desc, mode))
      process.exit(0)
    } else if (arg === '--context') {
      ctx = nextVal()
    } else if (arg.startsWith('--context=')) {
      ctx = arg.slice(10)
    } else if ((mode === MODE_UP || mode === MODE_DEV) && arg === '--pull') {
      is_pull = true
    } else if (mode === MODE_DEV && arg === '--no-open') {
      is_open = false
    } else if (mode === MODE_DEV && arg === '--lang') {
      lang = nextVal()
    } else if (mode === MODE_DEV && arg.startsWith('--lang=')) {
      lang = arg.slice(7)
    } else if (mode === MODE_DOWN && (arg === '--clean' || arg === '-v')) {
      is_clean = true
    } else if (mode === MODE_TEST && arg === '--only') {
      only = nextVal()
    } else if (mode === MODE_TEST && arg.startsWith('--only=')) {
      only = arg.slice(7)
    } else {
      throw new Error('Unknown argument: ' + arg)
    }
  }

  return [ctx, is_pull, is_open, lang, is_clean, only]
}
