import { describe, expect, it } from 'vitest';
import {
  detectLocalResponse,
  extractCommandPrefix,
  extractFilepathsFromCommand,
} from '../../src/main/gateway/local-responses';
import type { GatewayMessage } from '../../src/shared/types/index';

function messages(content: string, role: 'user' | 'system' = 'user'): GatewayMessage[] {
  return [{ role, content }];
}

describe('local gateway responses', () => {
  it('answers the quota probe without forwarding it upstream', () => {
    expect(detectLocalResponse(messages('check quota'), { maxTokens: 1 })).toMatchObject({
      kind: 'quota',
      text: 'Quota check passed.',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
  });

  it('ignores a one-token request that is not a quota probe', () => {
    expect(detectLocalResponse(messages('say hi'), { maxTokens: 1 })).toBeNull();
  });

  it('extracts subcommand-aware command prefixes', () => {
    expect(extractCommandPrefix('FOO=1 git status --short')).toBe('git status');
    expect(extractCommandPrefix('npm run build')).toBe('npm run');
    expect(extractCommandPrefix('echo `pwd`')).toBe('command_injection_detected');
    expect(extractCommandPrefix("echo 'unterminated")).toBe('echo');
  });

  it('answers a policy-spec prefix request using the last command marker', () => {
    const content = '<policy_spec>\nCommand: git status\n</policy_spec>\nCommand: cargo build';
    expect(detectLocalResponse(messages(content))).toMatchObject({ kind: 'prefix', text: 'cargo build' });
  });

  it('answers title generation only for a tool-free title request', () => {
    const system = messages('Return JSON with field title for this session.', 'system');
    expect(detectLocalResponse(system)).toMatchObject({ kind: 'title', text: 'Conversation' });
    expect(detectLocalResponse(system, { hasTools: true })).toBeNull();
  });

  it('answers suggestion mode with an empty assistant message', () => {
    expect(detectLocalResponse(messages('[SUGGESTION MODE: on]'))).toMatchObject({
      kind: 'suggestion',
      text: '',
      usage: { completionTokens: 1 },
    });
  });

  it('extracts unambiguous read paths and refuses to guess other commands', () => {
    expect(extractFilepathsFromCommand('cat src/a.ts src/b.ts')).toBe(
      '<filepaths>\nsrc/a.ts\nsrc/b.ts\n</filepaths>'
    );
    expect(extractFilepathsFromCommand('grep -e TODO src/a.ts')).toBe('<filepaths>\nsrc/a.ts\n</filepaths>');
    expect(extractFilepathsFromCommand("cat 'broken")).toBe('<filepaths>\n</filepaths>');
    expect(extractFilepathsFromCommand('ls src')).toBe('<filepaths>\n</filepaths>');
  });

  it('answers a command/output filepath extraction request', () => {
    const detectorMessages: GatewayMessage[] = [
      { role: 'system', content: 'Extract any file paths that this command reads.' },
      { role: 'user', content: 'Command: cat src/main.ts\nOutput: ready' },
    ];
    expect(detectLocalResponse(detectorMessages)).toMatchObject({
      kind: 'filepath',
      text: '<filepaths>\nsrc/main.ts\n</filepaths>',
    });
  });

  it('does not answer a multi-turn conversation', () => {
    expect(
      detectLocalResponse(
        [{ role: 'user', content: 'hello' }, { role: 'user', content: 'check quota' }],
        { maxTokens: 1 }
      )
    ).toBeNull();
  });
});
