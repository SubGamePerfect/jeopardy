import { createHash, randomBytes } from 'crypto';
import { parseIngestionManifest, sourceManifestDigest } from './ingestion';
import { parseSearchQaRecord } from './searchqa';
import { QuestionValue, QUESTION_VALUES } from './selection';
import { formatFlags } from './format-screen';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function proposeSearchQaReviews(manifestValue: unknown, ingestionValue: unknown) {
  const manifest = parseIngestionManifest(manifestValue);
  if (!object(ingestionValue) || ingestionValue.version !== manifest.version ||
      ingestionValue.manifestDigest !== sourceManifestDigest(manifest) ||
      !Array.isArray(ingestionValue.records) || !Array.isArray(ingestionValue.rejected)) {
    throw new Error('Invalid ingestion result');
  }
  const sourceNames = new Set(manifest.files.filter(file => file.dataset === 'searchqa')
    .map(file => JSON.stringify([file.version, file.name])));
  type Entry = {
    dataset: 'searchqa'; version: string; recordId: string; fingerprint: string; recordDigest: string;
    value: number; clue: string; answer: string;
  };
  const groups = new Map<string, { name: string; round: string; entries: Entry[] }>();
  const seen = new Set<string>();
  for (const input of ingestionValue.records) {
    if (!object(input)) throw new Error('Invalid ingested record');
    if (input.dataset !== 'searchqa') continue;
    if (typeof input.version !== 'string' || typeof input.recordId !== 'string' ||
        typeof input.fingerprint !== 'string' || typeof input.recordDigest !== 'string' ||
        !sourceNames.has(JSON.stringify([input.version, input.recordId])) ||
        digest(input.record) !== input.recordDigest) throw new Error('Invalid ingested SearchQA record');
    const identity = JSON.stringify([input.version, input.recordId]);
    if (seen.has(identity)) throw new Error('Duplicate ingested source record');
    seen.add(identity);
    const parsed = parseSearchQaRecord(input.record, input.version, input.recordId);
    if (parsed.question.id !== input.fingerprint) throw new Error('Ingested SearchQA fingerprint changed');
    if (parsed.originalRound !== 'Jeopardy!' && parsed.originalRound !== 'Double Jeopardy!') continue;
    if (!/^\$(?:[1-9]\d{0,6}|[1-9]\d{0,2}(?:,\d{3})+)$/u.test(parsed.originalValue)) continue;
    const amount = Number(parsed.originalValue.slice(1).replace(/,/g, ''));
    const key = JSON.stringify([input.version, parsed.showNumber, parsed.airDate, parsed.originalRound, parsed.originalCategory]);
    const group = groups.get(key) ?? { name: parsed.originalCategory, round: parsed.originalRound, entries: [] };
    group.entries.push({ dataset: 'searchqa', version: input.version, recordId: input.recordId,
      fingerprint: input.fingerprint, recordDigest: input.recordDigest, value: amount,
      clue: parsed.question.clue, answer: parsed.question.answer });
    groups.set(key, group);
  }
  const categories: { id: string; name: string; slug: string }[] = [];
  const assignments: {
    dataset: 'searchqa'; version: string; recordId: string; fingerprint: string; recordDigest: string;
    categoryId: string; value: QuestionValue; reviewedBy: string; clue: string; answer: string;
  }[] = [];
  for (const [key, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (group.entries.length !== 5 || new Set(group.entries.map(item => item.fingerprint)).size !== 5) continue;
    const sorted = [...group.entries].sort((a, b) => a.value - b.value);
    const possibleSteps = group.round === 'Jeopardy!' ? [100, 200] : [200, 400];
    if (!possibleSteps.some(step => sorted.every((item, index) => item.value === (index + 1) * step))) continue;
    const id = `search-${digest(key).slice(0, 24)}`;
    categories.push({ id, name: group.name, slug: id });
    sorted.forEach((item, index) => {
      assignments.push({
        dataset: item.dataset, version: item.version, recordId: item.recordId,
        fingerprint: item.fingerprint, recordDigest: item.recordDigest,
        categoryId: id, value: QUESTION_VALUES[index], reviewedBy: '', clue: item.clue, answer: item.answer,
      });
    });
  }
  return { categories, assignments };
}

export function sampleSearchQaReviews(
  manifestValue: unknown, ingestionValue: unknown, count: number,
  seed: string = randomBytes(32).toString('hex'),
) {
  if (!Number.isSafeInteger(count) || count < 1 || !/^[a-f0-9]{64}$/.test(seed)) {
    throw new Error('Invalid SearchQA review sample settings');
  }

  const draft = proposeSearchQaReviews(manifestValue, ingestionValue);
  if (count > draft.categories.length) throw new Error('Review sample exceeds the available categories');
  const ranked = [...draft.categories].sort((a, b) => {
    const rank = digest([seed, a.id]).localeCompare(digest([seed, b.id]));
    return rank || a.id.localeCompare(b.id);
  });
  const categories = ranked.slice(0, count);
  const selectedIds = new Set(categories.map(category => category.id));
  const assignments = draft.assignments.filter(assignment => selectedIds.has(assignment.categoryId));
  return {
    sample: { seed, population: draft.categories.length, selected: count, proposalDigest: digest(draft) },
    categories, assignments,
  };
}

export function screenSearchQaProposals(manifest: unknown, ingestion: unknown) {
  const proposal = proposeSearchQaReviews(manifest, ingestion);
  const flags = proposal.assignments.flatMap(assignment => {
    const reasons = formatFlags(assignment.clue, assignment.answer);
    return reasons.length ? [{ recordId: assignment.recordId, categoryId: assignment.categoryId, reasons }] : [];
  });
  const excluded = new Set(flags.map(item => item.categoryId));
  const categories = proposal.categories.filter(category => !excluded.has(category.id));
  return {
    method: 'searchqa-format-screen-v8',
    proposalDigest: digest(proposal),
    totalCategories: proposal.categories.length,
    totalAssignments: proposal.assignments.length,
    flags,
    categories,
    assignments: proposal.assignments.filter(assignment => !excluded.has(assignment.categoryId)),
  };
}
