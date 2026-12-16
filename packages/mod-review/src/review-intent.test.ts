import { describe, expect, it } from 'vitest';
import { parseReviewIntent } from './review-intent.js';

describe('/review flag parsing', () => {
  it.each([
    ['/review --context --max-trees 2', /--context needs a value.*--context=/],
    ['/review --max-trees --all-worktrees', /--max-trees needs a value/],
    ['/review alpha,--split', /Unknown \/review flag --split/],
    ['/review alpha, beta,--nope', /Unknown \/review flag --nope/],
  ])('takes a flag as a path, a value or an engine name in %s', (text, error) => {
    expect((parseReviewIntent(text) as { parseError?: string }).parseError).toMatch(error);
  });

  it('loses a flag that follows a comma, or a path that holds a comma or starts with a dash', () => {
    expect(parseReviewIntent('/review alpha,--all-worktrees,beta --context "a,b.md" --context=-notes.md')).toEqual({
      engineId: 'alpha', engineIds: ['alpha', 'beta'], 'all-worktrees': true, context: ['a,b.md', '-notes.md'],
    });
  });

  it('takes the gap left by a stray comma as a flag value', () => {
    for (const text of ['/review --context, a.md,, --all-worktrees,', '/review --context , a.md --all-worktrees', '/review ,--context,,a.md , --all-worktrees']) {
      expect(parseReviewIntent(text), text).toMatchObject({ 'all-worktrees': true, context: [expect.stringMatching(/^a\.md/)] });
    }
  });
});
