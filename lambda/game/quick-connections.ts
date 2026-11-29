import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { capabilityDigest, verifyRoomCapability } from './room-capability';

const ROOM_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
const CAPABILITY = /^[A-Za-z0-9_-]{43}$/;

function validate(table: string, roomCode: string, connectionId: string, now: number): void {
  if (!table || !ROOM_CODE.test(roomCode) || typeof connectionId !== 'string' ||
      !connectionId || connectionId.length > 128 || /[\u0000-\u001f\u007f]/u.test(connectionId) ||
      !Number.isSafeInteger(now) || now < 0) throw new Error('Invalid quick connection');
}

export async function lookupQuickConnection(
  ddb: DynamoDBDocumentClient, table: string, connectionId: string, now: number,
): Promise<{ roomCode: string; role: 'player'; playerKey: string; ttl: number } |
  { roomCode: string; role: 'display'; ttl: number } | null> {
  if (!table || typeof connectionId !== 'string' || !connectionId || connectionId.length > 128 ||
      /[\u0000-\u001f\u007f]/u.test(connectionId) || !Number.isSafeInteger(now) || now < 0) {
    throw new Error('Invalid quick connection');
  }
  const result = await ddb.send(new GetCommand({
    TableName: table, Key: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META' }, ConsistentRead: true,
  }));
  if (!result.Item) return null;
  const { roomCode, playerKey, ttl, role } = result.Item;
  if (typeof roomCode !== 'string' || !ROOM_CODE.test(roomCode) ||
      (role !== 'player' && role !== 'display') ||
      (role === 'player' && (typeof playerKey !== 'string' || !/^PLAYER#[a-f0-9]{64}$/.test(playerKey))) ||
      !Number.isSafeInteger(ttl)) throw new Error('Invalid quick connection lookup');
  if (ttl <= Math.floor(now / 1000)) return null;
  return role === 'player' ? { roomCode, role, playerKey, ttl } : { roomCode, role, ttl };
}

export async function connectQuickDisplay(
  ddb: DynamoDBDocumentClient, table: string, roomCode: string, capability: string,
  connectionId: string, now: number,
): Promise<void> {
  validate(table, roomCode, connectionId, now);
  const pk = `ROOM#${roomCode}`;
  const result = await ddb.send(new GetCommand({ TableName: table, Key: { PK: pk, SK: 'META' }, ConsistentRead: true }));
  const room = result.Item;
  if (!room || room.mode !== 'quick' || !['lobby', 'active'].includes(room.status) ||
      !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000) ||
      !verifyRoomCapability(capability, room.displayCapabilityHash)) {
    throw new Error('Display authorization required');
  }
  await ddb.send(new TransactWriteCommand({ TransactItems: [
    { Update: {
      TableName: table, Key: { PK: pk, SK: 'META' },
      UpdateExpression: 'SET quickDisplayConnectionId = :conn',
      ConditionExpression: '#mode = :mode AND (#status = :lobby OR #status = :active) AND #ttl = :ttl AND #ttl > :now AND displayCapabilityHash = :hash',
      ExpressionAttributeNames: { '#ttl': 'ttl', '#mode': 'mode', '#status': 'status' },
      ExpressionAttributeValues: { ':conn': connectionId, ':mode': 'quick', ':lobby': 'lobby', ':active': 'active',
        ':ttl': room.ttl, ':now': Math.floor(now / 1000), ':hash': capabilityDigest(capability) },
    } },
    { Put: {
      TableName: table, Item: { PK: pk, SK: `QUICK_CONN#${connectionId}`, role: 'display', ttl: room.ttl },
      ConditionExpression: 'attribute_not_exists(PK)',
    } },
    { Put: {
      TableName: table, Item: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META', roomCode, role: 'display', ttl: room.ttl },
      ConditionExpression: 'attribute_not_exists(PK)',
    } },
  ] }));
}

export async function disconnectQuickDisplay(
  ddb: DynamoDBDocumentClient, table: string, roomCode: string, connectionId: string, now: number,
): Promise<void> {
  validate(table, roomCode, connectionId, now);
  const pk = `ROOM#${roomCode}`;
  const result = await ddb.send(new GetCommand({ TableName: table, Key: { PK: pk, SK: 'META' }, ConsistentRead: true }));
  const room = result.Item;
  if (!room || room.mode !== 'quick' || !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000)) {
    throw new Error('Quick room is unavailable');
  }
  const current = room.quickDisplayConnectionId === connectionId;
  await ddb.send(new TransactWriteCommand({ TransactItems: [
    current ? { Update: {
      TableName: table, Key: { PK: pk, SK: 'META' },
      UpdateExpression: 'REMOVE quickDisplayConnectionId',
      ConditionExpression: 'quickDisplayConnectionId = :conn AND #ttl = :ttl',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':conn': connectionId, ':ttl': room.ttl },
    } } : { ConditionCheck: {
      TableName: table, Key: { PK: pk, SK: 'META' },
      ConditionExpression: '#ttl = :ttl AND (attribute_not_exists(quickDisplayConnectionId) OR quickDisplayConnectionId <> :conn)',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':conn': connectionId, ':ttl': room.ttl },
    } },
    { Delete: {
      TableName: table, Key: { PK: pk, SK: `QUICK_CONN#${connectionId}` },
      ConditionExpression: '#role = :display AND #ttl = :ttl',
      ExpressionAttributeNames: { '#ttl': 'ttl', '#role': 'role' },
      ExpressionAttributeValues: { ':display': 'display', ':ttl': room.ttl },
    } },
    { Delete: {
      TableName: table, Key: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META' },
      ConditionExpression: '#role = :display AND roomCode = :room AND #ttl = :ttl',
      ExpressionAttributeNames: { '#ttl': 'ttl', '#role': 'role' },
      ExpressionAttributeValues: { ':display': 'display', ':room': roomCode, ':ttl': room.ttl },
    } },
  ] }));
}

export async function removeSupersededQuickConnection(
  ddb: DynamoDBDocumentClient, table: string, roomCode: string,
  connectionId: string, playerKey: string, ttl: number,
): Promise<void> {
  const pk = `ROOM#${roomCode}`;
  await ddb.send(new TransactWriteCommand({ TransactItems: [
    { ConditionCheck: {
      TableName: table, Key: { PK: pk, SK: playerKey },
      ConditionExpression: '#ttl = :ttl AND (attribute_not_exists(connectionId) OR connectionId <> :conn)',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':ttl': ttl, ':conn': connectionId },
    } },
    { Delete: {
      TableName: table, Key: { PK: pk, SK: `QUICK_CONN#${connectionId}` },
      ConditionExpression: 'playerKey = :playerKey AND #ttl = :ttl',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':playerKey': playerKey, ':ttl': ttl },
    } },
    { Delete: {
      TableName: table, Key: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META' },
      ConditionExpression: 'roomCode = :room AND playerKey = :playerKey AND #ttl = :ttl',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':room': roomCode, ':playerKey': playerKey, ':ttl': ttl },
    } },
  ] }));
}

export async function connectQuickLobbyPlayer(
  ddb: DynamoDBDocumentClient, table: string, roomCode: string, capability: string,
  connectionId: string, now: number,
): Promise<void> {
  validate(table, roomCode, connectionId, now);
  if (!CAPABILITY.test(capability)) throw new Error('Player authorization required');
  const pk = `ROOM#${roomCode}`;
  const playerKey = { PK: pk, SK: `PLAYER#${capabilityDigest(capability)}` };
  const player = await ddb.send(new GetCommand({ TableName: table, Key: playerKey, ConsistentRead: true }));
  if (!player.Item || typeof player.Item.playerId !== 'string' ||
      !Number.isSafeInteger(player.Item.ttl) || player.Item.ttl <= Math.floor(now / 1000)) {
    throw new Error('Player authorization required');
  }
  const prior = player.Item.connectionId;
  if (prior !== undefined && (typeof prior !== 'string' || !prior)) throw new Error('Invalid player connection');
  await ddb.send(new TransactWriteCommand({
    TransactItems: [
      { Update: {
        TableName: table, Key: { PK: pk, SK: 'META' },
        UpdateExpression: 'SET lobbyRevision = lobbyRevision + :one',
        ConditionExpression: '#mode = :mode AND #status = :lobby AND #ttl = :ttl AND #ttl > :now',
        ExpressionAttributeNames: { '#ttl': 'ttl', '#mode': 'mode', '#status': 'status' },
        ExpressionAttributeValues: {
          ':one': 1, ':mode': 'quick', ':lobby': 'lobby', ':ttl': player.Item.ttl, ':now': Math.floor(now / 1000),
        },
      } },
      { Update: {
        TableName: table, Key: playerKey,
        UpdateExpression: 'SET connectionId = :conn',
        ConditionExpression: `playerId = :player AND #ttl = :ttl AND ${prior === undefined ? 'attribute_not_exists(connectionId)' : 'connectionId = :prior'}`,
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':conn': connectionId, ':player': player.Item.playerId, ':ttl': player.Item.ttl,
          ...(prior === undefined ? {} : { ':prior': prior }),
        },
      } },
      { Put: {
        TableName: table,
        Item: { PK: pk, SK: `QUICK_CONN#${connectionId}`, connId: connectionId,
          roomCode, playerKey: playerKey.SK, ttl: player.Item.ttl },
        ConditionExpression: 'attribute_not_exists(PK)',
      } },
      { Put: {
        TableName: table,
        Item: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META', roomCode, role: 'player', playerKey: playerKey.SK, ttl: player.Item.ttl },
        ConditionExpression: 'attribute_not_exists(PK)',
      } },
    ],
  }));
}

export async function disconnectQuickLobbyPlayer(
  ddb: DynamoDBDocumentClient, table: string, roomCode: string, connectionId: string, now: number,
): Promise<void> {
  validate(table, roomCode, connectionId, now);
  const pk = `ROOM#${roomCode}`;
  const connectionKey = { PK: pk, SK: `QUICK_CONN#${connectionId}` };
  const connection = await ddb.send(new GetCommand({ TableName: table, Key: connectionKey, ConsistentRead: true }));
  if (!connection.Item) return;
  const { playerKey, ttl } = connection.Item;
  if (typeof playerKey !== 'string' || !/^PLAYER#[a-f0-9]{64}$/.test(playerKey) ||
      !Number.isSafeInteger(ttl)) throw new Error('Invalid quick connection record');
  const player = await ddb.send(new GetCommand({
    TableName: table, Key: { PK: pk, SK: playerKey }, ConsistentRead: true,
  }));
  if (!player.Item || player.Item.ttl !== ttl) throw new Error('Invalid quick player record');
  const deletion = { Delete: {
    TableName: table, Key: connectionKey,
    ConditionExpression: 'playerKey = :player AND #ttl = :ttl',
    ExpressionAttributeNames: { '#ttl': 'ttl' },
    ExpressionAttributeValues: { ':player': playerKey, ':ttl': ttl },
  } };
  if (player.Item.connectionId !== connectionId) {
    await removeSupersededQuickConnection(ddb, table, roomCode, connectionId, playerKey, ttl);
    return;
  }
  await ddb.send(new TransactWriteCommand({
    TransactItems: [
      { Update: {
        TableName: table, Key: { PK: pk, SK: 'META' },
        UpdateExpression: 'SET lobbyRevision = lobbyRevision + :one',
        ConditionExpression: '#mode = :mode AND #status = :lobby AND #ttl = :ttl AND #ttl > :now',
        ExpressionAttributeNames: { '#ttl': 'ttl', '#mode': 'mode', '#status': 'status' },
        ExpressionAttributeValues: {
          ':one': 1, ':mode': 'quick', ':lobby': 'lobby', ':ttl': ttl, ':now': Math.floor(now / 1000),
        },
      } },
      { Update: {
        TableName: table, Key: { PK: pk, SK: playerKey },
        UpdateExpression: 'REMOVE connectionId',
        ConditionExpression: 'connectionId = :conn AND #ttl = :ttl',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':conn': connectionId, ':ttl': ttl },
      } },
      deletion,
      { Delete: {
        TableName: table, Key: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META' },
        ConditionExpression: 'roomCode = :room AND playerKey = :playerKey AND #ttl = :ttl',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':room': roomCode, ':playerKey': playerKey, ':ttl': ttl },
      } },
    ],
  }));
}
