import type { GatewayMessage } from '../../shared/types/index.js';
import type { GatewayUsage } from '../../shared/types/index.js';
import { contentToText } from '../../shared/utils/content.js';

export type LocalResponseKind = 'quota' | 'prefix' | 'title' | 'suggestion' | 'filepath';

export interface LocalResponse {
  kind: LocalResponseKind;
  text: string;
  usage: Pick<
    GatewayUsage,
    'promptTokens' | 'completionTokens' | 'totalTokens' | 'cachedPromptTokens' | 'reasoningTokens'
  >;
}

/** Commands where the second word names the operation, so both words form the prefix. */
const SUBCOMMAND_TAKING = new Set(['git', 'npm', 'docker', 'kubectl', 'cargo', 'go', 'pip', 'yarn']);

/** Commands whose non-flag arguments are all file paths. */
const FILE_READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'type']);

/** `grep` flags that consume the following word as their value rather than as a path. */
const GREP_VALUE_FLAGS = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '--regexp']);

/** `grep` flags that mean the pattern was supplied explicitly, so no path is displaced. */
const GREP_PATTERN_FLAGS = new Set(['-e', '-f', '--regexp']);

/** `NAME=value` in front of the command; not part of the command itself. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=[^\s]+$/;

/** Horizontal and vertical whitespace, as the shell splits on. */
const BLANK = /[ \t\n\r\f\v]/;

const EMPTY_FILEPATHS = '<filepaths>\n</filepaths>';

function splitCommandWords(value: string): string[] | null {
  if (!/[\\'"]/.test(value)) return value.match(/[^ \t\n\r\f\v]+/g) ?? [];
  const words: string[] = [];
  let token = '';
  let quote = '';
  let started = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const next = value[index + 1];
    if (quote !== '' && char === quote) {
      quote = '';
      continue;
    }
    if (quote === '' && BLANK.test(char)) {
      if (started) words.push(token);
      token = '';
      started = false;
      continue;
    }
    started = true;
    if (quote === '' && (char === "'" || char === '"')) {
      quote = char;
      continue;
    }
    const escapes =
      quote === '"'
        ? next !== undefined && '"\\$`'.includes(next)
        : quote === '' && next !== undefined && /[ \t\n\r\f\v'"]/.test(next);
    if (char === '\\' && escapes) {
      token += next;
      index += 1;
    } else {
      token += char;
    }
  }
  if (quote !== '') return null;
  if (started) words.push(token);
  return words;
}

function commandStart(words: string[]): number {
  let index = 0;
  while (index < words.length && ENV_ASSIGNMENT.test(words[index])) index += 1;
  return index;
}

function executableName(word: string): string {
  return word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1).toLowerCase();
}

/**
 * The command prefix shown by a permission prompt. Command substitution is reported rather
 * than evaluated; a malformed quote still yields its first word without inventing the rest.
 */
export function extractCommandPrefix(command: string): string {
  if (command.includes('`') || command.includes('$(')) return 'command_injection_detected';
  const parsed = splitCommandWords(command);
  const words = parsed ?? command.match(/\S+/g) ?? [];
  const start = commandStart(words);
  if (start === words.length) return 'none';
  const first = words[start];
  if (parsed === null) return first;
  const second = words[start + 1];
  if (SUBCOMMAND_TAKING.has(first) && second !== undefined) {
    return second.startsWith('-') ? first : `${first} ${second}`;
  }
  return words.slice(0, start + 1).join(' ');
}

/**
 * Paths read by file readers, or searched by `grep`. Unknown command families deliberately
 * return an empty block instead of guessing.
 */
export function extractFilepathsFromCommand(command: string): string {
  const words = splitCommandWords(command);
  if (words === null) return EMPTY_FILEPATHS;
  const start = commandStart(words);
  if (start === words.length) return EMPTY_FILEPATHS;
  const name = executableName(words[start]);
  const paths: string[] = [];
  if (FILE_READERS.has(name)) {
    for (let index = start + 1; index < words.length; index += 1) {
      if (!words[index].startsWith('-')) paths.push(words[index]);
    }
  } else if (name === 'grep') {
    let patternGiven = false;
    for (let index = start + 1; index < words.length; index += 1) {
      const word = words[index];
      if (!word.startsWith('-')) {
        paths.push(word);
        continue;
      }
      if (GREP_PATTERN_FLAGS.has(word) || word.startsWith('--regexp=')) patternGiven = true;
      if (GREP_VALUE_FLAGS.has(word)) index += 1;
    }
    if (!patternGiven) paths.shift();
  }
  return paths.length > 0 ? `<filepaths>\n${paths.join('\n')}\n</filepaths>` : EMPTY_FILEPATHS;
}

function asksForTitle(system: string): boolean {
  if (!system.includes('title')) return false;
  if (system.includes('sentence-case title')) return true;
  return (
    system.includes('return json') &&
    system.includes('field') &&
    (system.includes('coding session') || system.includes('this session'))
  );
}

function asksForFilepaths(turn: string, system: string): boolean {
  if (turn.toLowerCase().includes('filepaths')) return true;
  return system.includes('extract any file paths') || system.includes('file paths that this command');
}

interface LocalResponseFacts {
  onlyTurn: string | null;
  system: string;
  hasTools: boolean;
  suggestionMarked: boolean;
  maxTokens?: number | string;
}

function readFacts(
  messages: GatewayMessage[],
  maxTokens?: number | string,
  requestHasTools?: boolean
): LocalResponseFacts {
  const systemTexts: string[] = [];
  let conversationalCount = 0;
  let singleUserMessage: GatewayMessage | undefined;
  let suggestionMarked = false;
  for (const message of messages) {
    if (message.role === 'system') {
      const content = contentToText(message.content);
      if (content) systemTexts.push(content);
      continue;
    }
    conversationalCount += 1;
    if (message.role !== 'user') continue;
    singleUserMessage = message;
    suggestionMarked = contentToText(message.content).includes('[SUGGESTION MODE:');
  }
  return {
    onlyTurn:
      conversationalCount === 1 && singleUserMessage ? contentToText(singleUserMessage.content) : null,
    system: systemTexts.join('\n').toLowerCase(),
    hasTools:
      requestHasTools || messages.some((message) => message.role === 'tool' || message.toolCalls?.length),
    suggestionMarked,
    maxTokens,
  };
}

function usage(promptTokens: number, completionTokens: number) {
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

const DETECTORS: Array<{
  id: LocalResponseKind;
  match: (facts: LocalResponseFacts) => Omit<LocalResponse, 'kind'> | null;
}> = [
  {
    id: 'quota',
    match: (facts) => {
      if (facts.onlyTurn === null || (facts.maxTokens !== 1 && String(facts.maxTokens) !== '1')) {
        return null;
      }
      return facts.onlyTurn.toLowerCase().includes('quota')
        ? { text: 'Quota check passed.', usage: usage(10, 5) }
        : null;
    },
  },
  {
    id: 'prefix',
    match: (facts) => {
      if (
        facts.onlyTurn === null ||
        !facts.onlyTurn.includes('<policy_spec>') ||
        !facts.onlyTurn.includes('Command:')
      ) {
        return null;
      }
      const command = facts.onlyTurn.slice(facts.onlyTurn.lastIndexOf('Command:') + 8).trim();
      return { text: extractCommandPrefix(command), usage: usage(100, 5) };
    },
  },
  {
    id: 'title',
    match: (facts) => {
      if (facts.hasTools || !asksForTitle(facts.system)) return null;
      return { text: 'Conversation', usage: usage(100, 5) };
    },
  },
  {
    id: 'suggestion',
    match: (facts) => (facts.suggestionMarked ? { text: '', usage: usage(100, 1) } : null),
  },
  {
    id: 'filepath',
    match: (facts) => {
      const turn = facts.onlyTurn;
      if (
        turn === null ||
        facts.hasTools ||
        !turn.includes('Command:') ||
        !turn.includes('Output:')
      ) {
        return null;
      }
      if (!asksForFilepaths(turn, facts.system)) return null;
      const start = turn.indexOf('Command:') + 8;
      const end = turn.indexOf('Output:', start);
      if (end < 0) return null;
      return { text: extractFilepathsFromCommand(turn.slice(start, end).trim()), usage: usage(100, 10) };
    },
  },
];

/**
 * Recognises a narrow class of one-shot housekeeping prompts whose answers are already
 * encoded in the request. No match means the request is untouched and still goes upstream;
 * a wrong local answer costs more trust than the round trip saves.
 */
export function detectLocalResponse(
  messages: GatewayMessage[],
  options: { maxTokens?: number | string; hasTools?: boolean } = {}
): LocalResponse | null {
  const facts = readFacts(messages, options.maxTokens, options.hasTools);
  for (const detector of DETECTORS) {
    const answer = detector.match(facts);
    if (answer) return { kind: detector.id, ...answer };
  }
  return null;
}
