export const terminalKeySequences = {
  escape: '\x1b',
  tab: '\t',
  backspace: '\x7f',
  left: '\x1b[D',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  'control-c': '\x03',
};

const altKeySequences = {
  left: '\x1b[1;3D',
  up: '\x1b[1;3A',
  down: '\x1b[1;3B',
  right: '\x1b[1;3C',
};

export function withAlt(data, key = null) {
  return altKeySequences[key] || `\x1b${data}`;
}
