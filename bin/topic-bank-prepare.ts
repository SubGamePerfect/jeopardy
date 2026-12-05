#!/usr/bin/env node
/**
 * Prepare TriviaQA / Quasar-T / Open Trivia DB ingest records for topic enrichment.
 * Parses source records, drops deterministic format defects, merges duplicates
 * and writes one JSON object per line: { id, clue, answer, aliases, sources }.
 */
import { createWriteStream, readFileSync } from 'fs';
import { formatFlags } from '../lambda/question-bank/format-screen';
import { openTdbRejection, parseOpenTdbRecord } from '../lambda/question-bank/opentdb';
import { parseQuasarTRecord } from '../lambda/question-bank/quasar';
import { createQuestionRecord, mergeQuestionRecords, QuestionRecord } from '../lambda/question-bank/records';
import { parseTriviaQaRecord } from '../lambda/question-bank/triviaqa';

const MAX_SOURCE_ALIASES = 12;

function normalized(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function cleanClue(clue: string): string {
  return clue
    .replace(/\s+([?.,!;:)])/gu, '$1')
    .replace(/\(\s+/gu, '(')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function prepareRecord(entry: { dataset: string; version: string; record: unknown }):
  { question?: QuestionRecord; reason?: string } {
  let question: QuestionRecord;
  try {
    if (entry.dataset === 'triviaqa') question = parseTriviaQaRecord(entry.record, entry.version);
    else if (entry.dataset === 'quasar-t') question = parseQuasarTRecord(entry.record, entry.version);
    else if (entry.dataset === 'opentdb') {
      const rejection = openTdbRejection(entry.record);
      if (rejection) return { reason: rejection };
      question = parseOpenTdbRecord(entry.record, entry.version);
    } else return { reason: 'excluded-source' };
  } catch {
    return { reason: 'parse' };
  }
  const clue = cleanClue(question.clue);
  if (clue !== question.clue) {
    question = createQuestionRecord({ source: question.sources[0], clue, answer: question.answer, aliases: question.aliases });
  }
  const flags = formatFlags(question.clue, question.answer);
  if (flags.length) return { reason: flags[0] };
  if (question.clue.length < 15 || question.clue.length > 300) return { reason: 'clue-length' };
  if (question.answer.length > 60) return { reason: 'answer-length' };
  const answerKey = normalized(question.answer);
  const seen = new Set([answerKey]);
  const aliases: string[] = [];
  for (const alias of [...question.aliases].sort((a, b) => a.length - b.length)) {
    const key = normalized(alias);
    if (!key || seen.has(key) || alias.length > 60) continue;
    seen.add(key);
    aliases.push(alias);
    if (aliases.length === MAX_SOURCE_ALIASES) break;
  }
  return { question: { ...question, aliases } };
}

function main(): number {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) {
    console.error('Usage: topic-bank-prepare <ingested.json> <prepared.jsonl>');
    return 2;
  }
  const source = JSON.parse(readFileSync(input, 'utf8')) as { records: { dataset: string; version: string; record: unknown }[] };
  const groups = new Map<string, QuestionRecord[]>();
  const reasons: Record<string, number> = {};
  for (const entry of source.records) {
    const { question, reason } = prepareRecord(entry);
    if (!question) {
      reasons[`${entry.dataset}:${reason}`] = (reasons[`${entry.dataset}:${reason}`] ?? 0) + 1;
      continue;
    }
    const group = groups.get(question.id) ?? [];
    group.push(question);
    groups.set(question.id, group);
  }
  const out = createWriteStream(output);
  const counts: Record<string, number> = {};
  for (const group of groups.values()) {
    const merged = mergeQuestionRecords(group.map(item => ({ ...item, aliases: [] })));
    const aliases = [...new Set(group.flatMap(item => item.aliases))].slice(0, MAX_SOURCE_ALIASES);
    const dataset = merged.sources[0].dataset;
    counts[dataset] = (counts[dataset] ?? 0) + 1;
    out.write(JSON.stringify({ id: merged.id, clue: merged.clue, answer: merged.answer, aliases, sources: merged.sources }) + '\n');
  }
  out.end();
  console.log(JSON.stringify({ kept: counts, dropped: reasons }, null, 2));
  return 0;
}

if (require.main === module) process.exitCode = main();
