export interface CategoryMatch {
  id: string;
  name: string;
  score: number;
}

const MIN_CATEGORY_SEED_SCORE = 2 / 3;
const COMMON_WORDS = new Set(['a', 'an', 'and', 'at', 'by', 'for', 'from', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);

function tokens(value: string): Set<string> {
  return new Set(value.normalize('NFKC').toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu) ?? []);
}

function significant(words: Set<string>): Set<string> {
  return new Set([...words].filter(word => !COMMON_WORDS.has(word)));
}

function categoryMatches(
  name: string, categories: readonly { id: string; name: string }[],
): CategoryMatch[] {
  const requested = tokens(name);
  if (!requested.size) throw new Error('Category name must contain a letter or number');
  if (!categories.length) throw new Error('No categories are available');
  const requestedTerms = significant(requested);
  return categories.map(category => {
    const categoryTokens = tokens(category.name);
    if (!category.id.trim() || !categoryTokens.size) throw new Error('Invalid category catalog entry');
    const sameWords = requested.size === categoryTokens.size && [...requested].every(word => categoryTokens.has(word));
    const categoryTerms = significant(categoryTokens);
    let common = 0;
    for (const token of requestedTerms) if (categoryTerms.has(token)) common++;
    const denominator = requestedTerms.size + categoryTerms.size;
    const score = sameWords ? 1 : denominator ? (2 * common) / denominator : 0;
    return { ...category, score };
  });
}

function rankMatches(matches: CategoryMatch[]): CategoryMatch[] {
  return matches.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function closestCategory(
  name: string, categories: readonly { id: string; name: string }[],
): CategoryMatch {
  return rankMatches(categoryMatches(name, categories))[0];
}

export function closestCategoryForSeed(
  name: string, categories: readonly { id: string; name: string }[],
): CategoryMatch | undefined {
  const requestedTokens = tokens(name);
  if (!requestedTokens.size) throw new Error('Category name must contain a letter or number');
  const requestedTerms = significant(requestedTokens);
  if (!requestedTerms.size) return undefined;
  const eligible = categoryMatches(name, categories).filter(match => {
    const categoryTerms = significant(tokens(match.name));
    return match.score >= MIN_CATEGORY_SEED_SCORE &&
      [...requestedTerms].every(term => categoryTerms.has(term));
  });
  return rankMatches(eligible)[0];
}
