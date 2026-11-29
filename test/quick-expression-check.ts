import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';

export function expectExpiryExpressionsAliased(calls: readonly unknown[][]): void {
  for (const [command] of calls) {
    if (!(command instanceof TransactWriteCommand)) continue;
    for (const item of command.input.TransactItems ?? []) {
      const operation = item.ConditionCheck ?? item.Put ?? item.Update ?? item.Delete;
      const expression = operation?.ConditionExpression;
      if (!expression) continue;
      expect(expression).not.toMatch(/(?<![:#\w])ttl\b/u);
      if (expression.includes('#ttl')) expect(operation?.ExpressionAttributeNames?.['#ttl']).toBe('ttl');
    }
  }
}
