import { describe, it, expect } from 'vitest';
import {
  createMaskSession,
  maskText,
  restoreText,
  maskContent,
  maskedChars,
  StreamingRestorer,
} from '../../src/main/security/masking';

describe('masking', () => {
  describe('maskText / restoreText round-trip', () => {
    it('masks an OpenAI-style key and restores it exactly', () => {
      const s = createMaskSession();
      const input = 'use key sk-abcdefghijklmnopqrstuvwxyz1234 now';
      const masked = maskText(input, s);
      expect(masked).not.toContain('sk-abcdefghijklmnopqrstuvwxyz1234');
      expect(masked).toContain('{{SECRET_');
      expect(s.maskedCount()).toBe(1);
      expect(restoreText(masked, s)).toBe(input);
    });

    it('masks multiple distinct secrets and restores all', () => {
      const s = createMaskSession();
      const input =
        'openai sk-aaaaaaaaaaaaaaaaaaaa and aws AKIA1234567890ABCDEF plus github ghp_abcdefghijklmnopqrstuvwxyz123456';
      const masked = maskText(input, s);
      expect(s.maskedCount()).toBe(3);
      expect(restoreText(masked, s)).toBe(input);
    });

    it('reuses one placeholder for a repeated secret', () => {
      const s = createMaskSession();
      const secret = 'sk-abcdefghijklmnopqrstuvwxyz1234';
      const masked = maskText(`first ${secret} then again ${secret}`, s);
      expect(s.maskedCount()).toBe(1);
      const placeholder = [...s.values.keys()][0];
      expect(masked.split(placeholder).length - 1).toBe(2);
      expect(restoreText(masked, s)).toBe(`first ${secret} then again ${secret}`);
    });

    it('keeps the assignment label but masks the value', () => {
      const s = createMaskSession();
      const masked = maskText('api_key = "sk-supersecretvalue123456"', s);
      expect(masked).toContain('api_key =');
      expect(masked).not.toContain('sk-supersecretvalue123456');
      expect(restoreText(masked, s)).toBe('api_key = "sk-supersecretvalue123456"');
    });

    it('masks a private key block', () => {
      const s = createMaskSession();
      const pem =
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAxyz\n-----END RSA PRIVATE KEY-----';
      const masked = maskText(pem, s);
      expect(masked).not.toContain('MIIEowIBAAKCAQEAxyz');
      expect(restoreText(masked, s)).toBe(pem);
    });

    it('leaves clean text untouched', () => {
      const s = createMaskSession();
      const clean = 'hello world, nothing secret here at all';
      expect(maskText(clean, s)).toBe(clean);
      expect(s.maskedCount()).toBe(0);
    });

    it('returns input unchanged for a null session', () => {
      expect(maskText('sk-abcdefghijklmnopqrstuvwxyz1234', null)).toBe(
        'sk-abcdefghijklmnopqrstuvwxyz1234'
      );
      expect(restoreText('{{SECRET_X}}', null)).toBe('{{SECRET_X}}');
    });
  });

  describe('maskContent', () => {
    it('masks string content', () => {
      const s = createMaskSession();
      const out = maskContent('key sk-abcdefghijklmnopqrstuvwxyz1234', s);
      expect(typeof out).toBe('string');
      expect(out).not.toContain('sk-abcdefghijklmnopqrstuvwxyz1234');
    });

    it('masks only text parts and preserves images', () => {
      const s = createMaskSession();
      const parts = [
        { type: 'text' as const, text: 'secret sk-abcdefghijklmnopqrstuvwxyz1234' },
        { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAA' } },
      ];
      const out = maskContent(parts, s) as Array<Record<string, unknown>>;
      expect(out[1]).toEqual(parts[1]);
      expect(JSON.stringify(out[0])).not.toContain('sk-abcdefghijklmnopqrstuvwxyz1234');
    });

    it('returns the same array reference when nothing is masked', () => {
      const s = createMaskSession();
      const parts = [{ type: 'text' as const, text: 'all good' }];
      expect(maskContent(parts, s)).toBe(parts);
    });

    it('passes null content through', () => {
      expect(maskContent(null, createMaskSession())).toBeNull();
    });
  });

  describe('maskedChars', () => {
    it('sums the plaintext lengths', () => {
      const s = createMaskSession();
      const secret = 'sk-abcdefghijklmnopqrstuvwxyz1234';
      maskText(secret, s);
      expect(maskedChars(s)).toBe(secret.length);
      expect(maskedChars(null)).toBe(0);
    });
  });

  describe('StreamingRestorer', () => {
    it('restores a placeholder split across chunk boundaries', () => {
      const s = createMaskSession();
      const secret = 'sk-abcdefghijklmnopqrstuvwxyz1234';
      const masked = maskText(`here is the key: ${secret}`, s);
      const placeholder = [...s.values.keys()][0];
      // Split the placeholder in the middle: two chunks.
      const idx = masked.indexOf(placeholder) + 5;
      const a = masked.slice(0, idx);
      const b = masked.slice(idx);
      const r = new StreamingRestorer(s);
      const emitted = r.push(a) + r.push(b) + r.flush();
      expect(emitted).toBe(`here is the key: ${secret}`);
      expect(emitted).not.toContain('{{SECRET_');
    });

    it('never leaks a partial placeholder before it closes', () => {
      const s = createMaskSession();
      maskText('token sk-abcdefghijklmnopqrstuvwxyz1234', s);
      const r = new StreamingRestorer(s);
      const first = r.push('value is {{SECRET_');
      expect(first).not.toContain('{{SECRET_');
      const second = r.push('OPENAI_KEY_' + s.nonce + '_0}} done');
      expect(second).toContain('sk-abcdefghijklmnopqrstuvwxyz1234');
    });

    it('passes text straight through when nothing was masked', () => {
      const s = createMaskSession();
      const r = new StreamingRestorer(s);
      expect(r.push('plain ')).toBe('plain ');
      expect(r.push('text')).toBe('text');
      expect(r.flush()).toBe('');
    });

    it('handles a null session', () => {
      const r = new StreamingRestorer(null);
      expect(r.push('abc')).toBe('abc');
      expect(r.flush()).toBe('');
    });
  });
});
