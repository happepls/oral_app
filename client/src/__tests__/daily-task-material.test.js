import { getLocalDateKey, toRecallSentences } from '../utils/dailyTaskMaterial';

test('keeps closing quotes and skips punctuation before applying the three-line limit', () => {
  expect(toRecallSentences(['」', '！？', null, '「承知しました。」次に進みます。', '『本当！？』'])).toEqual([
    '「承知しました。」', '次に進みます。', '『本当！？』',
  ]);
});

test('normalizes model paragraphs into at most three recall sentences', () => {
  expect(toRecallSentences(['First sentence. Second sentence. Third sentence. Fourth sentence.']))
    .toEqual(['First sentence.', 'Second sentence.', 'Third sentence.']);
});

test('removes model wrappers and deduplicates width and punctuation variants', () => {
  expect(toRecallSentences(['【—《<Budget looks good.>》】', 'Ｂｕｄｇｅｔ looks good!', 'We can move ahead.']))
    .toEqual(['Budget looks good.', 'We can move ahead.']);
});

test('uses a local calendar date key', () => {
  expect(getLocalDateKey(new Date(2026, 7, 2, 0, 5))).toBe('2026-08-02');
});
