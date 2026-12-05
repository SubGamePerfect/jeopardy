#!/usr/bin/env node
/**
 * Downloads every question the Open Trivia DB API serves (its verified set) into one JSON file:
 * { fetchedAt, records: [{ dataset: 'opentdb', version, record }] }.
 * Questions are CC BY-SA 4.0 (https://opentdb.com); keep attribution with anything derived from them.
 * The API allows one request per 5 seconds per IP, 50 questions per request.
 */
import { writeFileSync } from 'fs';

const API = 'https://opentdb.com';
const DELAY_MS = 5500;

interface ApiResponse { response_code: number; results?: unknown[]; token?: string }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function get(path: string): Promise<ApiResponse> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API}${path}`, { headers: { 'User-Agent': 'JeopardyPartyGame/1.0 (question bank import)' } });
    const body = await response.json() as ApiResponse;
    // 5 = rate limited: wait and retry.
    if (body.response_code !== 5) return body;
    if (attempt >= 5) throw new Error('Open Trivia DB kept rate limiting');
    await sleep(DELAY_MS * 2);
  }
}

async function main(): Promise<number> {
  const output = process.argv[2];
  if (!output) {
    console.error('Usage: opentdb-fetch <out.json>');
    return 2;
  }
  const categories = (await (await fetch(`${API}/api_category.php`)).json() as { trivia_categories: { id: number }[] })
    .trivia_categories.map(category => category.id);
  const version = `opentdb-${new Date().toISOString().slice(0, 10)}`;
  const records: { dataset: string; version: string; record: unknown }[] = [];
  for (const category of categories) {
    await sleep(DELAY_MS);
    const { token } = await get('/api_token.php?command=request');
    if (!token) throw new Error('No session token');
    for (;;) {
      await sleep(DELAY_MS);
      // Codes: 0 ok, 1 fewer left than requested, 4 token exhausted (every question in the category returned).
      let page = await get(`/api.php?amount=50&category=${category}&encode=url3986&token=${token}`);
      for (let amount = 25; page.response_code === 1 && amount >= 1; amount = Math.floor(amount / 2)) {
        await sleep(DELAY_MS);
        page = await get(`/api.php?amount=${amount}&category=${category}&encode=url3986&token=${token}`);
      }
      if (page.response_code !== 0 || !page.results?.length) break;
      records.push(...page.results.map(record => ({ dataset: 'opentdb', version, record: { ...record as object, categoryId: category } })));
      console.log(`category ${category}: ${records.length} total`);
    }
  }
  writeFileSync(output, JSON.stringify({ fetchedAt: new Date().toISOString(), license: 'CC BY-SA 4.0', records }));
  console.log(`wrote ${records.length} records to ${output}`);
  return 0;
}

main().then(code => { process.exitCode = code; }, error => { console.error(error); process.exitCode = 1; });
