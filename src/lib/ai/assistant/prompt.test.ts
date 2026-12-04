import { describe, expect, it } from 'vitest';
import { assistantPrompt } from './prompt';

describe('assistant chart instructions', () => {
  it('requests a visual check by default after creating and reading back a board', () => {
    const prompt = assistantPrompt(undefined, true, true);
    expect(prompt).toContain('after saving it and successfully reading back its data');
    expect(prompt).toContain('the user does not need to ask separately');
    expect(prompt).toContain('Skip the visual check if the user explicitly declines it');
  });
  it('advertises supported comparison metrics and explicit millisecond ranges', () => {
    const prompt = assistantPrompt();
    expect(prompt).toContain("metric:'visitors'|'pageviews'");
    expect(prompt).not.toContain("'visits'");
    expect(prompt).toContain('startAt,endAt');
    expect(prompt).toContain('Unix milliseconds');
    expect(prompt).toContain('global date selection');
    for (const instruction of [
      'analytics_schema',
      'find_people',
      'session data',
      'distinctId',
      'ask_user',
      'same query_series result',
      'Breakdown rows and totals are text-only in chat',
      'never pass those result IDs (or an Analyst executionId) to show_chart',
      'tracked clicks',
      'first/last activity',
      'truncated',
      'identified users',
      'ui.page_viewed',
      'api.*',
    ])
      expect(prompt).toContain(instruction);
  });
});
