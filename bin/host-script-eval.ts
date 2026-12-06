/**
 * Runs the per-game host script writer over saved boards with each candidate model and writes the
 * results side by side for a read-through. With TYPESAFE_API_KEY_PARAMETER set, puns the Jev gate would drop are struck out:
 *   npx ts-node --transpile-only bin/host-script-eval.ts [--boards 10] [--out host-script-eval.md]
 *     [--models us.amazon.nova-2-lite-v1:0,us.amazon.nova-micro-v1:0] [--table JeopardySets]
 */
import { writeFileSync } from 'fs';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { HOSTS } from '../lambda/host/hosts';
import { DEFAULT_SCRIPT_MODEL, ScriptClue, writeScript } from '../lambda/host/script';
import { decideGoodPuns } from '../lambda/question-bank/decisions';
import { jevFromEnvironment } from '../lambda/question-bank/jev';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

interface Board { set: string; categories: string[]; clues: ScriptClue[] }

async function savedBoards(table: string, limit: number): Promise<Board[]> {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const bySet = new Map<string, Board>();
  let start: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new ScanCommand({ TableName: table, ExclusiveStartKey: start }));
    for (const item of page.Items ?? []) {
      const category = item.category as { name?: string; questions?: { value: number; clue: string; answer: string }[] } | undefined;
      if (!String(item.SK).startsWith('CATEGORY#') || !category?.name) continue;
      const questions = (category.questions ?? []).filter(question => question.clue?.trim() && question.answer?.trim());
      if (questions.length === 0) continue;
      const board: Board = bySet.get(item.PK) ?? { set: item.PK, categories: [], clues: [] };
      board.categories.push(category.name);
      questions.forEach((question, index) => board.clues.push({
        id: `${board.categories.length}-${index}`, category: category.name!, value: Number(question.value),
        clue: question.clue, answer: question.answer,
      }));
      bySet.set(item.PK, board);
    }
    start = page.LastEvaluatedKey;
  } while (start);
  return [...bySet.values()].filter(board => board.categories.length >= 2).slice(0, limit);
}

async function main() {
  const models = arg('models', `${DEFAULT_SCRIPT_MODEL},us.amazon.nova-micro-v1:0`).split(',');
  const boards = await savedBoards(arg('table', 'JeopardySets'), Number(arg('boards', '10')));
  const bedrock = new BedrockRuntimeClient({});
  const persona = HOSTS.chris;
  const jev = jevFromEnvironment();
  const lines: string[] = [`# Host script eval (${boards.length} boards)\n`];
  const totals = new Map(models.map(model => [model, { ms: 0, valid: 0, puns: 0 }]));
  for (const board of boards) {
    lines.push(`## ${board.categories.join(' · ')}\n`);
    for (const model of models) {
      const started = Date.now();
      const script = await writeScript(bedrock, model, persona, board.categories, board.clues, 20_000).catch(error => {
        lines.push(`**${model}** failed: ${(error as Error).message}\n`);
        return undefined;
      });
      const total = totals.get(model)!;
      total.ms += Date.now() - started;
      if (!script) continue;
      total.valid += 1;
      total.puns += Object.keys(script.puns).length;
      lines.push(`**${model}** (${Date.now() - started} ms)\n`, `- Intro: ${script.intro}`);
      const clueFor = (id: string) => board.clues.find(candidate => candidate.id === id)!;
      const kept = jev ? await decideGoodPuns(jev, Object.fromEntries(Object.entries(script.puns)
        .map(([id, line]) => [id, { line, clue: clueFor(id).clue, answer: clueFor(id).answer }]))) : undefined;
      for (const [id, pun] of Object.entries(script.puns)) {
        const clue = clueFor(id);
        const text = !kept || kept.has(id) ? pun : `~~${pun}~~`;
        lines.push(`- Pun on _${clue.answer}_ ($${clue.value}, ${clue.category}): ${text}`);
      }
      lines.push('');
    }
  }
  lines.push('## Totals\n', '| Model | Valid | Avg ms | Puns |', '| --- | --- | --- | --- |');
  for (const [model, total] of totals) {
    lines.push(`| ${model} | ${total.valid}/${boards.length} | ${Math.round(total.ms / Math.max(1, boards.length))} | ${total.puns} |`);
  }
  writeFileSync(arg('out', 'host-script-eval.md'), lines.join('\n'));
  console.log(lines.slice(-models.length - 3).join('\n'));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
