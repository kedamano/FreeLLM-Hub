// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TokenBreakdownChart } from '../../src/renderer/src/components/charts';

describe('TokenBreakdownChart', () => {
  it('renders the non-overlapping breakdown rows', () => {
    render(
      <TokenBreakdownChart
        data={[
          {
            promptTokens: 1000,
            cachedPromptTokens: 200,
            reasoningTokens: 150,
            completionTokens: 600,
          },
        ]}
      />
    );

    expect(screen.getByText('纯输入')).toBeInTheDocument();
    expect(screen.getByText('缓存命中输入')).toBeInTheDocument();
    expect(screen.getByText('推理 / 思考')).toBeInTheDocument();
    expect(screen.getByText('输出')).toBeInTheDocument();
    // 纯输入 = 1000 - 200 缓存子集 = 800；输出 = 600 - 150 推理子集 = 450，避免重复计数。
    expect(screen.getByText('800')).toBeInTheDocument();
    expect(screen.getByText('200')).toBeInTheDocument();
    expect(screen.getByText('150')).toBeInTheDocument();
    expect(screen.getByText('450')).toBeInTheDocument();
  });

  it('renders the empty state when there is no usage', () => {
    render(<TokenBreakdownChart data={[{ promptTokens: 0, cachedPromptTokens: 0, reasoningTokens: 0, completionTokens: 0 }]} />);
    expect(screen.getByText('窗口内还没有 token 消耗')).toBeInTheDocument();
  });
});
