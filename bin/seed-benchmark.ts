#!/usr/bin/env node
/**
 * Seed-mapping benchmark against a deployed bank: maps each seed name to five questions
 * and reports fill rate and latency. Usage:
 *   npx ts-node bin/seed-benchmark.ts --bucket <index bucket> --table <question bank table> [--seeds file] [--out file]
 */
import { readFileSync, writeFileSync } from 'fs';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { BedrockModelClient } from '../lambda/question-bank/bedrock';
import { SeedMapper } from '../lambda/question-bank/seed-mapper';
import { S3IndexStore, TopicBank } from '../lambda/question-bank/topic-bank';
import { QuestionValue } from '../lambda/question-bank/selection';

const DEFAULT_SEEDS = [
  'US Presidents', 'World Capitals', 'The Beatles', 'Shakespeare', 'Greek Mythology', 'Space Exploration', 'Dinosaurs',
  'Olympic Games', 'Famous Painters', 'Chemistry', 'The Human Body', 'World War II', 'Ancient Rome', 'Broadway Musicals',
  '80s Music', 'Harry Potter', 'Star Wars', 'Disney Movies', 'Classic Rock', 'Baseball', 'Soccer', 'Cooking', 'Wine',
  'Cheese', 'Birds', 'Ocean Life', 'Volcanoes', 'Rivers of the World', 'European Geography', 'African Countries',
  'British Royalty', 'Inventions', 'Computers', 'Famous Scientists', 'Nobel Prize', 'Opera', 'Poetry', 'Fairy Tales',
  'Cars', 'Aviation', 'Board Games', 'Video Games', 'Comic Books', 'The Bible', 'Languages', 'Elements', 'Fashion',
  'Taylor Swift', 'Ships and Boats', 'Rhymes With Cat',
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const bucket = arg('bucket');
  const table = arg('table');
  if (!bucket || !table) throw new Error('--bucket and --table are required');
  const seeds = arg('seeds') ? readFileSync(arg('seeds')!, 'utf8').split('\n').map(line => line.trim()).filter(Boolean) : DEFAULT_SEEDS;
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
  const bank = new TopicBank(db, table, new S3IndexStore(new S3Client({ region: 'us-east-1' }), bucket));
  const model = new BedrockModelClient(new BedrockRuntimeClient({ region: 'us-east-1' }),
    'us.amazon.nova-2-lite-v1:0', 'amazon.titan-embed-text-v2:0');
  const mapper = new SeedMapper(bank, model, db, table);
  const values: QuestionValue[] = [100, 200, 300, 400, 500];
  const loadStart = Date.now();
  await bank.active();
  console.error(`index warm-up ${Date.now() - loadStart}ms`);
  const results = [];
  for (const name of seeds) {
    const start = Date.now();
    try {
      const result = await mapper.map({ name, values, userIds: ['benchmark'], excludedIds: new Set(), orderByDifficulty: true });
      const row = {
        name, ms: Date.now() - start, filled: result.selected.length, kind: result.profile.kind,
        description: result.profile.description, topics: result.profile.topics, suggestions: result.suggestions,
        questions: result.selected.map(item => ({ value: item.value, clue: item.question.clue, answer: item.question.answer })),
      };
      results.push(row);
      console.error(`${name}: ${row.filled}/5 in ${row.ms}ms`);
    } catch (error) {
      results.push({ name, ms: Date.now() - start, filled: 0, error: error instanceof Error ? error.message : String(error) });
      console.error(`${name}: error ${error instanceof Error ? error.message : error}`);
    }
  }
  const latencies = results.map(row => row.ms).sort((a, b) => a - b);
  const summary = {
    seeds: results.length,
    full: results.filter(row => row.filled === 5).length,
    atLeast3: results.filter(row => row.filled >= 3).length,
    empty: results.filter(row => row.filled === 0).length,
    p50ms: latencies[Math.floor(latencies.length * 0.5)],
    p90ms: latencies[Math.floor(latencies.length * 0.9)],
  };
  console.log(JSON.stringify(summary, null, 2));
  if (arg('out')) writeFileSync(arg('out')!, JSON.stringify({ summary, results }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
