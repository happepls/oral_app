export function getLocalDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function cleanPracticeText(text) {
  return text
    .replace(/\[(?:MAGIC_SENTENCE|TASK_[A-Z_]+|DAILY_QA_PASSED)[^\]\n]*\]/g, '')
    .replace(/^\s*(?:[-*•]+\s+|\d+[.)、]\s*)/u, '')
    .replace(/[【】《》〈〉<>＜＞]/gu, '')
    .replace(/—/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toRecallSentences(values, limit = 3) {
  if (!Array.isArray(values) || limit <= 0) return [];
  const sentences = [];
  const seen = new Set();

  for (const value of values) {
    const text = typeof value === 'string' ? cleanPracticeText(value) : '';
    if (!text) continue;
    // CJK and Latin question/exclamation marks can be adjacent to the next
    // sentence; English full stops require whitespace + an uppercase starter
    // so abbreviations such as "e.g." are not split into fragments.
    const parts = text.replace(
      /([。！？!?]+[」』”’）】〉》»"')]*|\.[」』”’）】〉》»"')]*(?=\s+[A-ZÀ-ÖØ-Þ]))\s*/gu,
      '$1\n'
    ).split('\n');
    for (const part of parts) {
      const sentence = cleanPracticeText(part);
      const key = sentence.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      sentences.push(sentence);
      if (sentences.length >= limit) return sentences;
    }
  }
  return sentences;
}
